import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { and, eq, inArray, sql, sum } from "drizzle-orm";
import { withTenantConnection } from "../../db/with-tenant-connection";
import { aiUsagePeriods, aiTokenReservations } from "../../db/schema/ai-usage";
import { resolveCurrentUsagePeriod } from "./usage-period";
import { AiUsageDisabledError, AiQuotaExceededError, AiMonetaryLimitExceededError, AiWorkflowBudgetExceededError } from "./errors";
import { checkAndNotifyUsageThreshold } from "./threshold-notifier";
import { getActivePriceForReservation, computeCostUsd } from "./model-pricing";

export interface ReserveArgs {
  pool: Pool;
  tenantId: string;
  feature: string;
  operationId: string;
  workflowId?: string;
  userId?: string;
  estimatedInputTokens: number;
  reservedTokens: number;
  provider: string;
  model: string;
}

/** A single multi-call workflow's own token ceiling within one period — independent of, and always
 * tighter than, a tenant's overall quota. A documented safety net against a runaway/looping agent
 * (spec: "prevent uncontrolled consumption"), not derived from any specific workflow's real needs —
 * the largest legitimate workflow today (an AI course draft: one outline + roughly a dozen lessons)
 * uses a small fraction of this. */
const MAX_TOKENS_PER_WORKFLOW = 2_000_000;

/**
 * The atomic admission step every `invokeAi`/`invokeAiStream` call makes before ever reaching the
 * provider (`ai/provider/invoke-ai.ts`). Runs in its own short `withTenantConnection` transaction —
 * never nested in the caller's own (possibly long-lived) transaction, so the row lock this
 * `UPDATE` briefly takes is held only for the microseconds the statement itself takes, not for
 * however long the subsequent provider call runs.
 *
 * The single conditional `UPDATE ... WHERE ... RETURNING` is concurrency-safe on its own — Postgres
 * serializes concurrent `UPDATE`s on the same row at the storage layer even under READ COMMITTED,
 * so a second concurrent reserve re-evaluates its own `WHERE` against the already-updated row rather
 * than racing it. No separate `SELECT ... FOR UPDATE` is needed (mirrors the same conditional-update
 * idiom `course-draft/jobs.ts` already uses elsewhere in this codebase for "update only if still in
 * the expected state"). The token cap AND the optional monetary cap are checked in that SAME
 * statement, so both are evaluated against a consistent, serialized view of the row — never two
 * separate round trips that could race each other.
 *
 * Under `enforcement_mode: 'tracking_only'` both guards are skipped entirely — the row is still
 * updated (so usage is visible) but a reservation always succeeds regardless of allowance. Under
 * `'enforced'`, zero rows updated means the token cap, the monetary cap, or both would have been
 * exceeded; a follow-up read (only taken in this rare failure path) distinguishes which, so the
 * right error/user message is thrown. `enabled: false` short-circuits even earlier, before any
 * reservation is attempted at all. The workflow budget (`MAX_TOKENS_PER_WORKFLOW`) is a separate,
 * independent check — it applies even in `tracking_only` mode, since it's a runaway-agent safety
 * net, not a quota the spec says tracking-only should never enforce.
 */
export async function reserveTokens(args: ReserveArgs): Promise<{ reservationId: string }> {
  const resolved = await resolveCurrentUsagePeriod(args.pool, args.tenantId);
  if (!resolved.enabled) {
    throw new AiUsageDisabledError();
  }

  return withTenantConnection(args.pool, args.tenantId, async (tenantDb) => {
    if (args.workflowId) {
      const [workflowUsage] = await tenantDb
        .select({ total: sum(aiTokenReservations.reservedTokens).mapWith(Number) })
        .from(aiTokenReservations)
        .where(and(eq(aiTokenReservations.workflowId, args.workflowId), inArray(aiTokenReservations.status, ["reserved", "reconciled"])));
      if ((workflowUsage?.total ?? 0) + args.reservedTokens > MAX_TOKENS_PER_WORKFLOW) {
        throw new AiWorkflowBudgetExceededError();
      }
    }

    // Priced as of NOW (the reservation doesn't exist yet) — an estimate for the monetary-cap
    // check only; reconciliation re-prices using the provider's real usage once known. `null` when
    // no price is configured for this provider/model, meaning the monetary cap (if any) can't be
    // checked for this call — it is never treated as "free."
    const price = await getActivePriceForReservation(tenantDb, args.provider, args.model, new Date());
    const estimatedCostUsd = price ? computeCostUsd(price, args.estimatedInputTokens, args.reservedTokens) : null;

    const enforced = resolved.enforcementMode === "enforced";
    const [updated] = await tenantDb
      .update(aiUsagePeriods)
      .set({
        tokensReserved: sql`${aiUsagePeriods.tokensReserved} + ${args.reservedTokens}`,
        costReservedUsd: sql`${aiUsagePeriods.costReservedUsd} + ${estimatedCostUsd ?? 0}`,
        updatedAt: new Date(),
      })
      .where(
        enforced
          ? and(
              eq(aiUsagePeriods.id, resolved.periodId),
              sql`(${aiUsagePeriods.unlimited} OR ${aiUsagePeriods.tokensConsumed} + ${aiUsagePeriods.tokensReserved} + ${args.reservedTokens} <= ${aiUsagePeriods.tokenAllowance})`,
              // `::numeric` casts are required here — a bare NULL bind parameter next to `IS NULL`
              // gives Postgres nothing to infer its type from ("could not determine data type of
              // parameter"), confirmed live when `estimatedCostUsd` is null (no pricing configured).
              sql`(${aiUsagePeriods.monetarySpendLimitUsd} IS NULL OR ${estimatedCostUsd}::numeric IS NULL OR ${aiUsagePeriods.costConsumedUsd} + ${aiUsagePeriods.costReservedUsd} + ${estimatedCostUsd ?? 0} <= ${aiUsagePeriods.monetarySpendLimitUsd})`,
            )
          : eq(aiUsagePeriods.id, resolved.periodId),
      )
      .returning({ id: aiUsagePeriods.id });

    if (!updated) {
      // Zero rows updated under `enforced` mode — re-read to tell which cap actually failed (the
      // single combined `UPDATE` above doesn't say which of its two conditions was false).
      const [period] = await tenantDb.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId));
      const tokenCapOk = period.unlimited || period.tokensConsumed + period.tokensReserved + args.reservedTokens <= (period.tokenAllowance ?? 0);
      if (!tokenCapOk) throw new AiQuotaExceededError();
      throw new AiMonetaryLimitExceededError();
    }

    const [reservation] = await tenantDb
      .insert(aiTokenReservations)
      .values({
        tenantId: args.tenantId,
        usagePeriodId: resolved.periodId,
        feature: args.feature,
        operationId: args.operationId,
        workflowId: args.workflowId ?? null,
        userId: args.userId ?? null,
        estimatedInputTokens: args.estimatedInputTokens,
        reservedTokens: args.reservedTokens,
        estimatedCostUsd,
        status: "reserved",
        provider: args.provider,
        model: args.model,
      })
      .returning({ id: aiTokenReservations.id });

    return { reservationId: reservation.id };
  });
}

/** Reconciles a reservation against the provider's real reported usage — the authoritative final
 * record. Idempotent: a reservation not still `'reserved'` (already reconciled/released/expired by
 * an earlier or concurrent call) is left untouched, so processing the same completion event twice
 * never double-counts (spec: "idempotent accounting"). */
export async function reconcileUsage(pool: Pool, tenantId: string, reservationId: string, actual: { inputTokens: number; outputTokens: number }): Promise<void> {
  const totalActual = actual.inputTokens + actual.outputTokens;
  await withTenantConnection(pool, tenantId, async (tenantDb) => {
    const [reservation] = await tenantDb.select().from(aiTokenReservations).where(and(eq(aiTokenReservations.id, reservationId), eq(aiTokenReservations.status, "reserved")));
    if (!reservation) return;

    // AI Usage Foundation Phase 5 — priced as of WHEN THE CALL WAS MADE (`reservation.createdAt`),
    // never "now," so a later price change never retroactively recalculates this reservation's
    // cost. `null` (no pricing row for this provider/model yet) is recorded as unknown, not 0.
    const price = await getActivePriceForReservation(tenantDb, reservation.provider, reservation.model, reservation.createdAt);
    const costUsd = price ? computeCostUsd(price, actual.inputTokens, actual.outputTokens) : null;

    const [period] = await tenantDb
      .update(aiUsagePeriods)
      .set({
        tokensReserved: sql`${aiUsagePeriods.tokensReserved} - ${reservation.reservedTokens}`,
        tokensConsumed: sql`${aiUsagePeriods.tokensConsumed} + ${totalActual}`,
        costReservedUsd: sql`${aiUsagePeriods.costReservedUsd} - ${reservation.estimatedCostUsd ?? 0}`,
        costConsumedUsd: sql`${aiUsagePeriods.costConsumedUsd} + ${costUsd ?? 0}`,
        updatedAt: new Date(),
      })
      .where(eq(aiUsagePeriods.id, reservation.usagePeriodId))
      .returning();

    await tenantDb
      .update(aiTokenReservations)
      .set({ status: "reconciled", actualInputTokens: actual.inputTokens, actualOutputTokens: actual.outputTokens, costUsd, resolvedAt: new Date() })
      .where(and(eq(aiTokenReservations.id, reservationId), eq(aiTokenReservations.status, "reserved")));

    // AI Usage Foundation Phase 4 — 75/90/100% warning notifications, deduped per period/threshold.
    await checkAndNotifyUsageThreshold(tenantDb, tenantId, period);
  });
}

/** Releases a reservation whose provider call failed before any generation happened (e.g. an
 * unconfigured provider, a connection error, a timeout the caller is certain never reached the
 * provider) — the opposite of `reconcileUsage`: no tokens were actually consumed, so only the
 * reserved amount is given back. Never called for an interrupted stream or an ambiguous failure
 * where the provider may still have generated something server-side — those are left `'reserved'`
 * for the stale-reservation sweep (`ai/usage/usage-period.ts`) to resolve later, since we genuinely
 * don't know actual consumption at that point. Idempotent for the same reason `reconcileUsage` is. */
export async function releaseReservation(pool: Pool, tenantId: string, reservationId: string): Promise<void> {
  await withTenantConnection(pool, tenantId, async (tenantDb) => {
    const [reservation] = await tenantDb.select().from(aiTokenReservations).where(and(eq(aiTokenReservations.id, reservationId), eq(aiTokenReservations.status, "reserved")));
    if (!reservation) return;

    await tenantDb
      .update(aiUsagePeriods)
      .set({
        tokensReserved: sql`${aiUsagePeriods.tokensReserved} - ${reservation.reservedTokens}`,
        costReservedUsd: sql`${aiUsagePeriods.costReservedUsd} - ${reservation.estimatedCostUsd ?? 0}`,
        updatedAt: new Date(),
      })
      .where(eq(aiUsagePeriods.id, reservation.usagePeriodId));

    await tenantDb
      .update(aiTokenReservations)
      .set({ status: "released", resolvedAt: new Date() })
      .where(and(eq(aiTokenReservations.id, reservationId), eq(aiTokenReservations.status, "reserved")));
  });
}

export function newOperationId(): string {
  return randomUUID();
}
