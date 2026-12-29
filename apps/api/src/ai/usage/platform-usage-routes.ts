import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { requireSuperAdminSession } from "../../platform-auth/require-super-admin-session";
import { tenants } from "../../db/schema/tenants";
import { tenantAiConfigs, aiUsagePeriods, aiTokenReservations, aiModelPricing } from "../../db/schema/ai-usage";
import { currentUtcMonthBounds } from "./usage-period";
import { getPlatformDefaultAllowance, setPlatformDefaultAllowance } from "./platform-default-allowance";

/** Same reasoning as `usage-period.ts`'s own `STALE_RESERVATION_TTL` — a reservation still
 * `'reserved'` well past this almost certainly lost its caller. Used here only to COUNT how many
 * are sitting un-swept right now (diagnostic), never to sweep them itself — sweeping only ever
 * happens lazily inside `resolveCurrentUsagePeriod`, for a specific tenant, on that tenant's own
 * next real usage call. */
const STALE_RESERVATION_MINUTES = 15;

const MAX_AGGREGATE_ROWS = 200;

/**
 * AI Usage Foundation Phase 3/5 — the platform-wide counterpart of
 * `super-admin-tenant-console/manage-tenant-ai-usage.ts`'s single-tenant view, plus (Phase 5) the
 * platform-global model pricing catalog. One cross-tenant query via `request.superAdminDb!` (the
 * `super_admin_full_access` RLS policy from migration 0213 already permits this — never a
 * per-tenant loop through `withTenantConnection`, per the implementation plan's own confirmed
 * answer). Ordered by consumption descending, so the tenants most worth an admin's attention
 * (highest usage, closest to or past their allowance) surface first — not a general-purpose
 * paginated tenant browser (that's `GET /tenants`, in `tenant-management-routes.ts`).
 */
const platformUsageRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/ai-usage/aggregate", { preHandler: [requireSuperAdminSession] }, async (request) => {
    const { periodStart, periodEnd } = currentUtcMonthBounds();

    // Only tenants with a current-month usage period row (i.e. at least one AI call attempted this
    // month) appear here — a tenant with zero activity has nothing to show in an "overview of
    // consumption," and INNER JOIN keeps the query simple rather than needing to synthesize a
    // zero-row for every quiet tenant.
    const rows = await request
      .superAdminDb!.select({
        tenantId: tenants.id,
        tenantName: tenants.name,
        subdomain: tenants.subdomain,
        enabled: tenantAiConfigs.enabled,
        enforcementMode: tenantAiConfigs.enforcementMode,
        tokensConsumed: aiUsagePeriods.tokensConsumed,
        tokensReserved: aiUsagePeriods.tokensReserved,
        tokenAllowance: aiUsagePeriods.tokenAllowance,
        unlimited: aiUsagePeriods.unlimited,
        periodId: aiUsagePeriods.id,
      })
      .from(aiUsagePeriods)
      .innerJoin(tenants, eq(tenants.id, aiUsagePeriods.tenantId))
      .innerJoin(tenantAiConfigs, eq(tenantAiConfigs.tenantId, aiUsagePeriods.tenantId))
      .where(eq(aiUsagePeriods.periodStart, periodStart))
      .orderBy(desc(aiUsagePeriods.tokensConsumed))
      .limit(MAX_AGGREGATE_ROWS);

    // AI Usage Foundation Phase 5 — estimated cost per tenant, platform-admin-only. A second,
    // grouped query (not a join on the first) since costs are summed per `usagePeriodId`, not
    // carried on the period row itself.
    const periodIds = rows.map((r) => r.periodId);
    const costRows =
      periodIds.length > 0
        ? await request
            .superAdminDb!.select({
              usagePeriodId: aiTokenReservations.usagePeriodId,
              totalCostUsd: sql<number | null>`sum(${aiTokenReservations.costUsd})`.mapWith((v) => (v === null ? null : Number(v))),
            })
            .from(aiTokenReservations)
            .where(inArray(aiTokenReservations.usagePeriodId, periodIds))
            .groupBy(aiTokenReservations.usagePeriodId)
        : [];
    const costByPeriodId = new Map(costRows.map((r) => [r.usagePeriodId, r.totalCostUsd]));

    return {
      success: true,
      data: {
        periodStart,
        periodEnd,
        tenants: rows.map(({ periodId, ...row }) => ({ ...row, totalCostUsd: costByPeriodId.get(periodId) ?? null })),
      },
    };
  });

  // GET/POST /ai-model-pricing — AI Usage Foundation Phase 5's platform-global, versioned pricing
  // catalog (no tenant scope, no RLS — same posture as `tenants` itself). A price change is always
  // a new row (never an in-place edit of an existing one), so a reservation already reconciled
  // under an older price is never retroactively recalculated.
  fastify.get("/ai-model-pricing", { preHandler: [requireSuperAdminSession] }, async (request) => {
    const rows = await request.superAdminDb!.select().from(aiModelPricing).orderBy(desc(aiModelPricing.effectiveFrom));
    return { success: true, data: rows };
  });

  fastify.post<{
    Body: { provider?: string; model?: string; inputPricePerMillion?: number; outputPricePerMillion?: number; effectiveFrom?: string };
  }>("/ai-model-pricing", { preHandler: [requireSuperAdminSession] }, async (request, reply) => {
    const body = request.body ?? {};
    if (!body.provider?.trim() || !body.model?.trim() || body.inputPricePerMillion === undefined || body.outputPricePerMillion === undefined) {
      return reply.code(400).send({ success: false, message: "provider, model, inputPricePerMillion, and outputPricePerMillion are required." });
    }
    if (body.inputPricePerMillion < 0 || body.outputPricePerMillion < 0) {
      return reply.code(422).send({ success: false, message: "Prices must be zero or positive." });
    }
    const [created] = await request
      .superAdminDb!.insert(aiModelPricing)
      .values({
        provider: body.provider.trim(),
        model: body.model.trim(),
        inputPricePerMillion: body.inputPricePerMillion,
        outputPricePerMillion: body.outputPricePerMillion,
        ...(body.effectiveFrom ? { effectiveFrom: new Date(body.effectiveFrom) } : {}),
      })
      .returning();
    return reply.code(201).send({ success: true, data: created });
  });

  // GET/PATCH /ai-usage/default-allowance — the platform-wide default a BRAND-NEW tenant's
  // lazily-created config starts from (never retroactively applied to an already-provisioned
  // tenant — see `platform-default-allowance.ts`'s own doc comment). Reuses `platform_settings`
  // via `fastify.db`, exactly like `platform-settings/theme-routes.ts`'s `active_theme` key.
  fastify.get("/ai-usage/default-allowance", { preHandler: [requireSuperAdminSession] }, async (request) => {
    const value = await getPlatformDefaultAllowance(request.server.db);
    return { success: true, data: value };
  });

  fastify.patch<{ Body: { unlimited?: boolean; tokenAllowance?: number | null } }>(
    "/ai-usage/default-allowance",
    { preHandler: [requireSuperAdminSession] },
    async (request, reply) => {
      const body = request.body ?? {};
      const unlimited = body.unlimited ?? false;
      if (!unlimited && (body.tokenAllowance === undefined || body.tokenAllowance === null || body.tokenAllowance <= 0)) {
        return reply.code(422).send({ success: false, message: "A positive tokenAllowance is required unless unlimited is true." });
      }
      await setPlatformDefaultAllowance(request.server.db, request.superAdmin!.id, { unlimited, tokenAllowance: unlimited ? null : (body.tokenAllowance ?? null) });
      return { success: true, data: { unlimited, tokenAllowance: unlimited ? null : (body.tokenAllowance ?? null) } };
    },
  );

  // GET /ai-usage/diagnostics — reconciliation/anomaly signals across every tenant (spec section
  // 17: stale reservations, unknown model pricing, untracked invocations, inconsistent counters).
  // Read-only; never sweeps or fixes anything itself — sweeping stays lazy, per-tenant, inside
  // `resolveCurrentUsagePeriod`. A platform admin uses this to spot where that lazy mechanism
  // hasn't run recently enough, or where pricing needs to be added.
  fastify.get("/ai-usage/diagnostics", { preHandler: [requireSuperAdminSession] }, async (request) => {
    const staleCutoff = new Date(Date.now() - STALE_RESERVATION_MINUTES * 60 * 1000);

    const [staleRow] = await request
      .superAdminDb!.select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(aiTokenReservations)
      .where(and(eq(aiTokenReservations.status, "reserved"), lt(aiTokenReservations.createdAt, staleCutoff)));

    const [activeRow] = await request.superAdminDb!.select({ count: sql<number>`count(*)`.mapWith(Number) }).from(aiTokenReservations).where(eq(aiTokenReservations.status, "reserved"));

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [expiredRow] = await request
      .superAdminDb!.select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(aiTokenReservations)
      .where(and(eq(aiTokenReservations.status, "expired"), sql`${aiTokenReservations.resolvedAt} >= ${sevenDaysAgo}`));

    // Reconciled usage with no cost figure at all — either no pricing row exists yet for that
    // provider/model, or it was never configured. Grouped so an admin can see exactly which
    // provider/model pairs need a price added (`POST /ai-model-pricing`).
    const unknownPricing = await request
      .superAdminDb!.select({
        provider: aiTokenReservations.provider,
        model: aiTokenReservations.model,
        count: sql<number>`count(*)`.mapWith(Number),
        totalTokens: sql<number>`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`.mapWith(Number),
      })
      .from(aiTokenReservations)
      .where(and(eq(aiTokenReservations.status, "reconciled"), isNull(aiTokenReservations.costUsd)))
      .groupBy(aiTokenReservations.provider, aiTokenReservations.model)
      .orderBy(desc(sql`count(*)`));

    // Integrity check: a config that claims a finite allowance but has none recorded — should be
    // structurally impossible given `editTenantAiConfig`'s own validation, but a real reconciliation
    // report checks for "should never happen" too, not just the expected cases.
    const inconsistentConfigs = await request
      .superAdminDb!.select({ tenantId: tenantAiConfigs.tenantId, enforcementMode: tenantAiConfigs.enforcementMode })
      .from(tenantAiConfigs)
      .where(and(eq(tenantAiConfigs.unlimited, false), isNull(tenantAiConfigs.tokenAllowance)));

    return {
      success: true,
      data: {
        activeReservations: activeRow.count,
        staleReservations: staleRow.count,
        staleThresholdMinutes: STALE_RESERVATION_MINUTES,
        expiredReservationsLast7Days: expiredRow.count,
        unknownPricing,
        inconsistentConfigs,
      },
    };
  });
};

export default platformUsageRoutes;
