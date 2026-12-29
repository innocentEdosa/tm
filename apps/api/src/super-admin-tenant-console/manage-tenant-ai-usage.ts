import type { Pool } from "pg";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { tenants } from "../db/schema/tenants";
import { tenantAiConfigs, aiUsagePeriods, aiTokenReservations, aiQuotaAdjustments } from "../db/schema/ai-usage";
import { resolveCurrentUsagePeriod, currentUtcMonthBounds } from "../ai/usage/usage-period";
import { videoGenerationJobs } from "../db/schema/video-generation";
import { isKnownVideoModel } from "../ai/video/video-settings";
import { getVideoBudgetStatus } from "../ai/video/video-budget";
import { TenantNotFoundError, AiConfigValidationError } from "./errors";

/**
 * AI Usage Foundation Phase 3 — the platform-admin counterpart of Phase 2's tenant-facing
 * `ai/usage/tenant-usage-routes.ts`. Every handler here takes BOTH `pool` (to lazily resolve/create
 * the target tenant's `tenant_ai_configs`/`ai_usage_periods` rows via `resolveCurrentUsagePeriod` —
 * a platform admin may be the very first person to ever look at a tenant that hasn't made an AI call
 * yet) and `db` (`request.superAdminDb`, for the actual reads/writes, exercising the
 * `super_admin_full_access` RLS policies from migration 0213 with an explicit `tenantId` filter on
 * every query — this module's own convention, matching every other file in this directory).
 *
 * IMPORTANT: `resolveCurrentUsagePeriod` opens its OWN connection/transaction (via
 * `withTenantConnection`), separate from `db`'s (the request's own, held open until the whole
 * request finishes). Calling it a SECOND time after `db` has already written to the same
 * `ai_usage_periods` row within this same request self-deadlocks: `db`'s uncommitted write holds a
 * row lock `resolveCurrentUsagePeriod`'s own connection then blocks on, while `db`'s transaction
 * can't commit until the handler (awaiting that second call) returns — confirmed live during
 * testing. Each exported function here therefore calls `resolveCurrentUsagePeriod` AT MOST ONCE,
 * reusing its own `periodId` for every subsequent read via `buildAiUsageSnapshot` below.
 */

export interface EditTenantAiConfigInput {
  enabled?: boolean;
  enforcementMode?: "tracking_only" | "enforced";
  unlimited?: boolean;
  tokenAllowance?: number | null;
  /** `undefined` leaves it unchanged; `null` explicitly clears it (no monetary cap). */
  monetarySpendLimitUsd?: number | null;
  /** Pins this tenant's video lessons to one fal model (a key from `ai/video/fal-models.ts`);
   * `null` clears the pin so the platform default applies. `undefined` leaves it unchanged. */
  videoModel?: string | null;
  /** Monthly video budget in USD; `null` removes the cap, `undefined` leaves it unchanged. */
  videoBudgetUsd?: number | null;
  reason?: string;
}

export interface GrantTemporaryIncreaseInput {
  tokens: number;
  expiresInHours: number;
  reason?: string;
}

async function assertTenantExists(db: Db, tenantId: string): Promise<void> {
  const [row] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId));
  if (!row) throw new TenantNotFoundError(`No tenant ${tenantId}`);
}

/** Everything `getTenantAiUsage`/`editTenantAiConfig` return, built purely from `db` reads against
 * an ALREADY-RESOLVED `periodId` — never calls `resolveCurrentUsagePeriod` itself (see this
 * module's own top comment on why calling it twice in one request self-deadlocks). */
async function buildAiUsageSnapshot(db: Db, tenantId: string, periodId: string) {
  const [config] = await db.select().from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));
  const [period] = await db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, periodId));

  const breakdown = await db
    .select({
      feature: aiTokenReservations.feature,
      tokens: sql<number>`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`.mapWith(Number),
    })
    .from(aiTokenReservations)
    .where(and(eq(aiTokenReservations.usagePeriodId, periodId), eq(aiTokenReservations.status, "reconciled")))
    .groupBy(aiTokenReservations.feature)
    .orderBy(desc(sql`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`));

  // AI Usage Foundation Phase 5 — estimated cost, platform-admin-only (never surfaced to the
  // tenant-facing Settings → AI Usage page). `null` rows (no pricing configured for that
  // provider/model yet) contribute nothing to the sum rather than being treated as $0.
  const [costRow] = await db
    .select({ totalCostUsd: sql<number | null>`sum(${aiTokenReservations.costUsd})`.mapWith((v) => (v === null ? null : Number(v))) })
    .from(aiTokenReservations)
    .where(and(eq(aiTokenReservations.usagePeriodId, periodId), eq(aiTokenReservations.status, "reconciled")));

  // Video lessons are billed per render by the video provider, not in tokens, so their (list-price
  // estimate) cost is reported separately — platform-admin-only, same posture as `totalCostUsd`.
  const [videoRow] = await db
    .select({
      costUsd: sql<number>`coalesce(sum(${videoGenerationJobs.estimatedCostUsd}), 0)`.mapWith(Number),
      jobs: sql<number>`count(*)`.mapWith(Number),
    })
    .from(videoGenerationJobs)
    .where(and(eq(videoGenerationJobs.tenantId, tenantId), gte(videoGenerationJobs.createdAt, new Date(`${period.periodStart}T00:00:00Z`))));

  const videoBudget = await getVideoBudgetStatus(db, tenantId);

  const breakdownByUser = await db
    .select({
      userId: aiTokenReservations.userId,
      tokens: sql<number>`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`.mapWith(Number),
    })
    .from(aiTokenReservations)
    .where(and(eq(aiTokenReservations.usagePeriodId, periodId), eq(aiTokenReservations.status, "reconciled")))
    .groupBy(aiTokenReservations.userId)
    .orderBy(desc(sql`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`));

  const adjustments = await db.select().from(aiQuotaAdjustments).where(eq(aiQuotaAdjustments.tenantId, tenantId)).orderBy(desc(aiQuotaAdjustments.createdAt)).limit(20);

  const history = await db
    .select({
      periodStart: aiUsagePeriods.periodStart,
      periodEnd: aiUsagePeriods.periodEnd,
      tokensConsumed: aiUsagePeriods.tokensConsumed,
      tokenAllowance: aiUsagePeriods.tokenAllowance,
      unlimited: aiUsagePeriods.unlimited,
    })
    .from(aiUsagePeriods)
    .where(eq(aiUsagePeriods.tenantId, tenantId))
    .orderBy(desc(aiUsagePeriods.periodStart))
    .limit(12);

  return {
    enabled: config.enabled,
    enforcementMode: config.enforcementMode as "tracking_only" | "enforced",
    unlimited: period.unlimited,
    tokenAllowance: period.tokenAllowance,
    tokensConsumed: period.tokensConsumed,
    tokensReserved: period.tokensReserved,
    totalCostUsd: costRow?.totalCostUsd ?? null,
    videoModel: config.videoModel,
    videoBudgetUsd: videoBudget.budgetUsd,
    /** This month's video spend plus in-flight jobs at their projected cost. */
    videoCommittedUsd: videoBudget.committedUsd,
    videoCostUsd: videoRow?.costUsd ?? 0,
    videoJobs: videoRow?.jobs ?? 0,
    // AI Usage Foundation (monetary spending limits) — platform-admin-only, same visibility
    // posture as `totalCostUsd` above.
    monetarySpendLimitUsd: period.monetarySpendLimitUsd,
    costConsumedUsd: period.costConsumedUsd,
    costReservedUsd: period.costReservedUsd,
    temporaryIncreaseTokens: period.temporaryIncreaseTokens,
    temporaryIncreaseExpiresAt: period.temporaryIncreaseExpiresAt,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    breakdownByFeature: breakdown,
    breakdownByUser,
    history,
    adjustments,
  };
}

export async function getTenantAiUsage(pool: Pool, db: Db, tenantId: string): Promise<Awaited<ReturnType<typeof buildAiUsageSnapshot>>> {
  await assertTenantExists(db, tenantId);
  const resolved = await resolveCurrentUsagePeriod(pool, tenantId);
  return buildAiUsageSnapshot(db, tenantId, resolved.periodId);
}

/**
 * Writes `tenant_ai_configs` AND, if this tenant's current-month `ai_usage_periods` row already
 * exists, its `unlimited`/`tokenAllowance` snapshot too — so the change takes effect for the usage
 * already in flight THIS period, not only starting next month's rollover. `tokensConsumed`/
 * `tokensReserved` are never touched by this — reducing an allowance below already-consumed usage
 * prevents further consumption (the next reserve's conditional `UPDATE` simply stops succeeding
 * under `enforced` mode) without discarding or rewriting anything already recorded (spec: "preserve
 * the existing usage records and prevent additional consumption as appropriate").
 */
export async function editTenantAiConfig(
  pool: Pool,
  db: Db,
  params: { tenantId: string; superAdminId: string; input: EditTenantAiConfigInput },
): Promise<Awaited<ReturnType<typeof buildAiUsageSnapshot>>> {
  const { tenantId, superAdminId, input } = params;
  await assertTenantExists(db, tenantId);
  // Guarantees `tenant_ai_configs` (and this month's `ai_usage_periods`) exist even for a tenant a
  // platform admin is editing before it has ever made an AI call. Its `periodId` is reused below
  // for the final snapshot read — `resolveCurrentUsagePeriod` is never called a second time in this
  // function (see this module's own top comment on why that would self-deadlock).
  const resolved = await resolveCurrentUsagePeriod(pool, tenantId);

  const [existing] = await db.select().from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));

  const nextUnlimited = input.unlimited ?? existing.unlimited;
  const nextAllowance = input.tokenAllowance !== undefined ? input.tokenAllowance : existing.tokenAllowance;
  const nextMode = input.enforcementMode ?? existing.enforcementMode;

  if (!nextUnlimited && (nextAllowance === null || nextAllowance <= 0)) {
    throw new AiConfigValidationError("A positive token allowance is required unless usage is unlimited.");
  }
  if (nextMode !== "tracking_only" && nextMode !== "enforced") {
    throw new AiConfigValidationError('enforcementMode must be "tracking_only" or "enforced".');
  }

  if (input.videoModel !== undefined && input.videoModel !== null && !isKnownVideoModel(input.videoModel)) {
    throw new AiConfigValidationError(`Unknown video model "${input.videoModel}".`);
  }

  if (input.videoBudgetUsd !== undefined && input.videoBudgetUsd !== null && !(input.videoBudgetUsd > 0)) {
    throw new AiConfigValidationError("The video budget must be positive, or left unset for no cap.");
  }

  const resolvedAllowance = nextUnlimited ? null : nextAllowance;
  const nextMonetaryLimit = input.monetarySpendLimitUsd !== undefined ? input.monetarySpendLimitUsd : existing.monetarySpendLimitUsd;
  if (nextMonetaryLimit !== null && nextMonetaryLimit <= 0) {
    throw new AiConfigValidationError("The monetary spending limit must be positive, or left unset for no cap.");
  }

  const [updated] = await db
    .update(tenantAiConfigs)
    .set({
      enabled: input.enabled ?? existing.enabled,
      enforcementMode: nextMode,
      unlimited: nextUnlimited,
      tokenAllowance: resolvedAllowance,
      monetarySpendLimitUsd: nextMonetaryLimit,
      videoModel: input.videoModel !== undefined ? input.videoModel : existing.videoModel,
      videoBudgetUsd: input.videoBudgetUsd !== undefined ? input.videoBudgetUsd : existing.videoBudgetUsd,
      updatedAt: new Date(),
    })
    .where(eq(tenantAiConfigs.tenantId, tenantId))
    .returning();

  const { periodStart } = currentUtcMonthBounds();
  await db
    .update(aiUsagePeriods)
    .set({ unlimited: updated.unlimited, tokenAllowance: updated.tokenAllowance, monetarySpendLimitUsd: updated.monetarySpendLimitUsd, updatedAt: new Date() })
    .where(and(eq(aiUsagePeriods.tenantId, tenantId), eq(aiUsagePeriods.periodStart, periodStart)));

  await db.insert(aiQuotaAdjustments).values({
    tenantId,
    adjustedBySuperAdminId: superAdminId,
    previousAllowance: existing.tokenAllowance,
    newAllowance: updated.tokenAllowance,
    previousUnlimited: existing.unlimited,
    newUnlimited: updated.unlimited,
    previousMonetarySpendLimitUsd: existing.monetarySpendLimitUsd,
    newMonetarySpendLimitUsd: updated.monetarySpendLimitUsd,
    reason: input.reason?.trim() || null,
  });

  return buildAiUsageSnapshot(db, tenantId, resolved.periodId);
}

/**
 * AI Usage Foundation (temporary quota increases, spec section 5/9) — adds `input.tokens` to the
 * CURRENT period's `tokenAllowance` (never touches `tenant_ai_configs`'s own permanent allowance,
 * so the increase disappears on its own once the period rolls over even if the lazy reversion in
 * `resolveCurrentUsagePeriod` somehow never ran for it) and records when it stops applying. A
 * second grant while one is already active stacks the token amount and resets the expiry to the
 * new grant's own — simplest correct behavior, not attempting to track multiple overlapping grants
 * separately. Meaningless (and rejected) for an `unlimited` tenant — there's no allowance to add to.
 */
export async function grantTemporaryIncrease(
  pool: Pool,
  db: Db,
  params: { tenantId: string; superAdminId: string; input: GrantTemporaryIncreaseInput },
): Promise<Awaited<ReturnType<typeof buildAiUsageSnapshot>>> {
  const { tenantId, superAdminId, input } = params;
  await assertTenantExists(db, tenantId);
  const resolved = await resolveCurrentUsagePeriod(pool, tenantId);

  if (!Number.isFinite(input.tokens) || input.tokens <= 0) {
    throw new AiConfigValidationError("tokens must be a positive number.");
  }
  if (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0) {
    throw new AiConfigValidationError("expiresInHours must be a positive number.");
  }

  const [period] = await db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId));
  if (period.unlimited) {
    throw new AiConfigValidationError("This tenant already has unlimited AI usage — a temporary increase has nothing to add to.");
  }

  const expiresAt = new Date(Date.now() + input.expiresInHours * 60 * 60 * 1000);
  await db
    .update(aiUsagePeriods)
    .set({
      tokenAllowance: sql`${aiUsagePeriods.tokenAllowance} + ${input.tokens}`,
      temporaryIncreaseTokens: sql`${aiUsagePeriods.temporaryIncreaseTokens} + ${input.tokens}`,
      temporaryIncreaseExpiresAt: expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(aiUsagePeriods.id, resolved.periodId));

  await db.insert(aiQuotaAdjustments).values({
    tenantId,
    adjustedBySuperAdminId: superAdminId,
    previousAllowance: period.tokenAllowance,
    newAllowance: (period.tokenAllowance ?? 0) + input.tokens,
    previousUnlimited: false,
    newUnlimited: false,
    temporaryIncreaseTokens: input.tokens,
    temporaryIncreaseExpiresAt: expiresAt,
    reason: input.reason?.trim() || null,
  });

  return buildAiUsageSnapshot(db, tenantId, resolved.periodId);
}
