import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../../tenant-auth/require-tenant-user-session";
import { requirePermission } from "../../permissions/require-permission";
import { aiUsagePeriods, aiTokenReservations } from "../../db/schema/ai-usage";
import { resolveCurrentUsagePeriod } from "./usage-period";

const MAX_HISTORY_MONTHS = 24;
const DEFAULT_HISTORY_MONTHS = 6;

/**
 * Phase 2 of the AI Usage Foundation (Phase 1 built the reservation/reconciliation engine every
 * `invokeAi`/`invokeAiStream` call now goes through) — the read-only tenant-facing view over that
 * same ledger. Gated by `ai_usage.view` rather than any `.manage` variant: a tenant admin can see
 * their organization's consumption but, per the feature brief, cannot change their own allowance
 * (no entitlement system exists yet to delegate that to them — only a future platform-admin phase
 * will be able to).
 */
const tenantUsageRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get("/tenant/ai/usage/current", { preHandler: [requireTenantUserSession(), requirePermission("ai_usage.view")] }, async (request) => {
    const tenantId = request.user!.tenantId;
    // Resolves (lazily creating if necessary) the tenant's config + this UTC month's period row,
    // and opportunistically sweeps any stale reservation — the same lazy-init codepath every
    // `invokeAi` call already uses, so this view is accurate even for a tenant that hasn't made an
    // AI call yet this month.
    const resolved = await resolveCurrentUsagePeriod(request.server.pg.pool, tenantId);

    const [period] = await request.tenantDb.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId));

    const breakdown = await request.tenantDb
      .select({
        feature: aiTokenReservations.feature,
        tokens: sql<number>`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`.mapWith(Number),
      })
      .from(aiTokenReservations)
      .where(and(eq(aiTokenReservations.usagePeriodId, resolved.periodId), eq(aiTokenReservations.status, "reconciled")))
      .groupBy(aiTokenReservations.feature)
      .orderBy(desc(sql`coalesce(sum(${aiTokenReservations.actualInputTokens} + ${aiTokenReservations.actualOutputTokens}), 0)`));

    return {
      success: true,
      data: {
        enabled: resolved.enabled,
        enforcementMode: resolved.enforcementMode,
        unlimited: period.unlimited,
        tokenAllowance: period.tokenAllowance,
        tokensConsumed: period.tokensConsumed,
        tokensReserved: period.tokensReserved,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        breakdownByFeature: breakdown,
      },
    };
  });

  fastify.get<{ Querystring: { months?: string } }>(
    "/tenant/ai/usage/history",
    { preHandler: [requireTenantUserSession(), requirePermission("ai_usage.view")] },
    async (request) => {
      const tenantId = request.user!.tenantId;
      const parsedMonths = Number(request.query.months);
      const months = Number.isFinite(parsedMonths) && parsedMonths > 0 ? Math.min(Math.trunc(parsedMonths), MAX_HISTORY_MONTHS) : DEFAULT_HISTORY_MONTHS;

      const periods = await request.tenantDb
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
        .limit(months);

      return { success: true, data: periods };
    },
  );
};

export default tenantUsageRoutes;
