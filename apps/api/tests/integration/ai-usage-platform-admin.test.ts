import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedSuperAdminSession } from "../helpers/fixtures";
import { closeTestPool, getTestPool, withTenantDb } from "../helpers/pg";
import { reserveTokens, reconcileUsage } from "../../src/ai/usage/reservation";
import { aiQuotaAdjustments } from "../../src/db/schema/ai-usage";

/**
 * AI Usage Foundation Phase 3 — HTTP-level tests for the platform-admin routes
 * (`super-admin-tenant-console/manage-tenant-ai-usage.ts`, `ai/usage/platform-usage-routes.ts`).
 */

describe("AI Usage Foundation — platform admin routes", () => {
  afterAll(closeTestPool);

  it("GET /tenants/:id/ai-usage requires a Super Admin session", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: `/tenants/${tenantId}/ai-usage` });
      expect(res.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("GET /tenants/:id/ai-usage lazily initializes and returns a fresh tenant's usage as unlimited/tracking_only", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const { cookieHeader } = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: `/tenants/${tenantId}/ai-usage`, headers: { cookie: cookieHeader } });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.enabled).toBe(true);
      expect(data.enforcementMode).toBe("tracking_only");
      expect(data.unlimited).toBe(true);
      expect(data.totalCostUsd).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("PATCH /tenants/:id/ai-config updates config, writes an audit row, and takes effect immediately in the current period", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const { cookieHeader, superAdminId } = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      const patchRes = await server.inject({
        method: "PATCH",
        url: `/tenants/${tenantId}/ai-config`,
        headers: { cookie: cookieHeader },
        payload: { enforcementMode: "enforced", unlimited: false, tokenAllowance: 100, reason: "test allowance" },
      });
      expect(patchRes.statusCode).toBe(200);
      const data = patchRes.json().data;
      expect(data.enforcementMode).toBe("enforced");
      expect(data.unlimited).toBe(false);
      expect(data.tokenAllowance).toBe(100);

      const adjustments = await withTenantDb(tenantId, (db) => db.select().from(aiQuotaAdjustments).where(eq(aiQuotaAdjustments.tenantId, tenantId)));
      expect(adjustments).toHaveLength(1);
      expect(adjustments[0].adjustedBySuperAdminId).toBe(superAdminId);
      expect(adjustments[0].newAllowance).toBe(100);
      expect(adjustments[0].reason).toBe("test allowance");

      // Takes effect immediately: a reserve for 90 tokens succeeds (fits under 100), then a
      // second for 50 is rejected (90 + 50 > 100) — proving the just-lowered allowance applies to
      // THIS period's reservations right away, not only starting next month.
      await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 90, provider: "anthropic", model: "m" });
      await expect(
        reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 50, provider: "anthropic", model: "m" }),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it("PATCH /tenants/:id/ai-config rejects a non-unlimited config with no positive allowance", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const { cookieHeader } = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "PATCH",
        url: `/tenants/${tenantId}/ai-config`,
        headers: { cookie: cookieHeader },
        payload: { unlimited: false, tokenAllowance: null },
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("GET /ai-usage/aggregate surfaces every tenant with current-period activity, ordered by consumption", async () => {
    const tenantHigh = randomUUID();
    const tenantLow = randomUUID();
    await seedTenant(tenantHigh, "High Usage Co");
    await seedTenant(tenantLow, "Low Usage Co");

    // Deliberately huge, well above anything any other test in this suite reserves/consumes this
    // same calendar month — this dev/test database accumulates many unrelated tenants over time
    // (other test files, other sessions), so these two must dominate the ranking regardless of
    // what else already has current-month activity, for the ordering assertion below to be
    // meaningful rather than flaky.
    const { reservationId: highRes } = await reserveTokens({ pool: getTestPool(), tenantId: tenantHigh, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 50_000_000, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantHigh, highRes, { inputTokens: 30_000_000, outputTokens: 20_000_000 });
    const { reservationId: lowRes } = await reserveTokens({ pool: getTestPool(), tenantId: tenantLow, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1_000_000, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantLow, lowRes, { inputTokens: 500_000, outputTokens: 500_000 });

    const { cookieHeader } = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: "/ai-usage/aggregate", headers: { cookie: cookieHeader } });
      expect(res.statusCode).toBe(200);
      const rows = res.json().data.tenants as Array<{ tenantId: string; tokensConsumed: number }>;
      const highIdx = rows.findIndex((r) => r.tenantId === tenantHigh);
      const lowIdx = rows.findIndex((r) => r.tenantId === tenantLow);
      expect(highIdx).toBeGreaterThanOrEqual(0);
      expect(lowIdx).toBeGreaterThanOrEqual(0);
      expect(highIdx).toBeLessThan(lowIdx); // higher reserved tokens sorts first
    } finally {
      await server.close();
    }
  });
});
