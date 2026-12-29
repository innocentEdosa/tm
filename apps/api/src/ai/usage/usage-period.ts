import type { Pool } from "pg";
import { and, eq, lt, sql } from "drizzle-orm";
import { withTenantConnection } from "../../db/with-tenant-connection";
import { tenantAiConfigs, aiUsagePeriods } from "../../db/schema/ai-usage";
import { getPlatformDefaultAllowance } from "./platform-default-allowance";

/** 3x the longest observed single `invokeAi`/`invokeAiStream` call timeout in this codebase
 * (`course-draft/generate.ts`'s `AI_CALL_TIMEOUT_MS = 90_000`) — a reservation still `'reserved'`
 * well past this has almost certainly lost its caller (client disconnect mid-stream, a crashed
 * worker, an application restart), not a provider that's merely slow. Reasoned default, not
 * derived from any requirement — see the implementation plan's own open-questions note. */
const STALE_RESERVATION_TTL = "15 minutes";

export interface ResolvedUsageContext {
  configId: string;
  periodId: string;
  enabled: boolean;
  enforcementMode: "tracking_only" | "enforced";
  periodUnlimited: boolean;
  periodTokenAllowance: number | null;
  periodMonetarySpendLimitUsd: number | null;
}

/** Exported for `super-admin-tenant-console/manage-tenant-ai-usage.ts`, which needs this same UTC
 * month boundary to target the CURRENT period row when a platform admin's allowance edit should
 * take effect immediately rather than waiting for next month's rollover. */
export function currentUtcMonthBounds(): { periodStart: string; periodEnd: string } {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1));
  const end = new Date(Date.UTC(year, month + 1, 1));
  const toDateString = (d: Date) => d.toISOString().slice(0, 10);
  return { periodStart: toDateString(start), periodEnd: toDateString(end) };
}

/**
 * Lazily resolves (creating if necessary) a tenant's `tenant_ai_configs` row and this UTC calendar
 * month's `ai_usage_periods` row — never a scheduled reset job (per the brief's own instruction,
 * and because no cron/scheduled-job infrastructure exists anywhere in this codebase). Called at the
 * top of every reserve step (`ai/usage/reservation.ts`), so period rollover and stale-reservation
 * cleanup both happen on the natural request path rather than needing a separate sweep process.
 *
 * Runs inside its own short `withTenantConnection` transaction (never nested in a request's
 * long-lived `request.tenantDb` transaction) — see `course-draft/jobs.ts`'s own doc comment for why
 * holding a transaction open across a slow step is avoided in this codebase.
 *
 * IMPORTANT: do not call this a second time within a request that has already written to
 * `tenant_ai_configs`/`ai_usage_periods` via a different, still-open connection (e.g.
 * `request.superAdminDb`) — see `manage-tenant-ai-usage.ts`'s own top-comment on the cross-connection
 * self-deadlock this caused in testing.
 */
export async function resolveCurrentUsagePeriod(pool: Pool, tenantId: string): Promise<ResolvedUsageContext> {
  return withTenantConnection(pool, tenantId, async (tenantDb) => {
    const [existingConfig] = await tenantDb.select({ id: tenantAiConfigs.id }).from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));
    if (!existingConfig) {
      // Brand-new tenant — starts from the platform-wide default allowance (spec section 15's
      // weakest-precedence tier), not a hardcoded "unlimited," so a platform admin can set a
      // sane default for every tenant provisioned from here on without editing each one by hand.
      // An already-existing config row (the common case) is never touched by this branch.
      const platformDefault = await getPlatformDefaultAllowance(tenantDb);
      await tenantDb
        .insert(tenantAiConfigs)
        .values({ tenantId, enabled: true, enforcementMode: "tracking_only", unlimited: platformDefault.unlimited, tokenAllowance: platformDefault.tokenAllowance })
        .onConflictDoNothing({ target: tenantAiConfigs.tenantId });
    }
    const [config] = await tenantDb.select().from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));

    const { periodStart, periodEnd } = currentUtcMonthBounds();
    await tenantDb
      .insert(aiUsagePeriods)
      .values({
        tenantId,
        periodStart,
        periodEnd,
        unlimited: config.unlimited,
        tokenAllowance: config.tokenAllowance,
        monetarySpendLimitUsd: config.monetarySpendLimitUsd,
      })
      .onConflictDoNothing({ target: [aiUsagePeriods.tenantId, aiUsagePeriods.periodStart] });
    let [period] = await tenantDb.select().from(aiUsagePeriods).where(and(eq(aiUsagePeriods.tenantId, tenantId), eq(aiUsagePeriods.periodStart, periodStart)));

    // Temporary-increase reversion (lazy, same posture as everything else here): once a grant's
    // expiry has passed, the amount it added is subtracted back out of this period's own
    // `tokenAllowance` and the grant's own tracking columns are cleared — a one-time, idempotent
    // reversion (repeating it is a no-op once `temporaryIncreaseTokens` is already 0).
    if (period.temporaryIncreaseTokens > 0 && period.temporaryIncreaseExpiresAt && period.temporaryIncreaseExpiresAt.getTime() < Date.now()) {
      const [reverted] = await tenantDb
        .update(aiUsagePeriods)
        .set({
          tokenAllowance: period.unlimited ? period.tokenAllowance : sql`${aiUsagePeriods.tokenAllowance} - ${period.temporaryIncreaseTokens}`,
          temporaryIncreaseTokens: 0,
          temporaryIncreaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(aiUsagePeriods.id, period.id), eq(aiUsagePeriods.temporaryIncreaseTokens, period.temporaryIncreaseTokens)))
        .returning();
      if (reverted) period = reverted;
    }

    // Stale-reservation sweep (see this module's own `STALE_RESERVATION_TTL` comment) — opportunistic,
    // not a separate process: every call that resolves a usage period also reconciles away anything
    // left behind by an interrupted stream, a crashed worker, or a lost client. Reverses both the
    // token and (Phase 5) cost reservation together, same row, same sweep.
    await tenantDb.execute(sql`
      WITH swept AS (
        UPDATE ai_token_reservations
        SET status = 'expired', resolved_at = now()
        WHERE tenant_id = ${tenantId} AND status = 'reserved' AND created_at < now() - interval '${sql.raw(STALE_RESERVATION_TTL)}'
        RETURNING usage_period_id, reserved_tokens, estimated_cost_usd
      ), by_period AS (
        SELECT usage_period_id, sum(reserved_tokens) AS total_tokens, sum(coalesce(estimated_cost_usd, 0)) AS total_cost FROM swept GROUP BY usage_period_id
      )
      UPDATE ai_usage_periods p
      SET tokens_reserved = p.tokens_reserved - by_period.total_tokens, cost_reserved_usd = p.cost_reserved_usd - by_period.total_cost, updated_at = now()
      FROM by_period
      WHERE p.id = by_period.usage_period_id
    `);

    return {
      configId: config.id,
      periodId: period.id,
      enabled: config.enabled,
      enforcementMode: config.enforcementMode as "tracking_only" | "enforced",
      periodUnlimited: period.unlimited,
      periodTokenAllowance: period.tokenAllowance,
      periodMonetarySpendLimitUsd: period.monetarySpendLimitUsd,
    };
  });
}
