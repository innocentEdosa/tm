import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, getTestPool } from "../helpers/pg";
import { reserveTokens, reconcileUsage } from "../../src/ai/usage/reservation";

/**
 * AI Usage Foundation Phase 2 — HTTP-level tests for the tenant-facing read-only usage routes
 * (`ai/usage/tenant-usage-routes.ts`): permission gating, and that the view reflects real
 * reservation/reconciliation activity recorded by Phase 1's engine.
 */

async function seedTenantUser(permissions: string[] = []) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await seedTenant(tenantId);
  await seedUser(tenantId, userId);
  if (permissions.length > 0) await seedUserWithRole(tenantId, userId, permissions);
  return { tenantId, userId, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

describe("AI Usage Foundation — GET /tenant/ai/usage/current and /history", () => {
  afterAll(closeTestPool);

  it("rejects a user without ai_usage.view with 403", async () => {
    const { headers } = await seedTenantUser([]);
    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: "/tenant/ai/usage/current", headers });
      expect(res.statusCode).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("a user with ai_usage.view sees a fresh tenant's usage as empty/unlimited/tracking_only", async () => {
    const { headers } = await seedTenantUser(["ai_usage.view"]);
    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: "/tenant/ai/usage/current", headers });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.enabled).toBe(true);
      expect(data.enforcementMode).toBe("tracking_only");
      expect(data.unlimited).toBe(true);
      expect(data.tokensConsumed).toBe(0);
      expect(data.breakdownByFeature).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("reflects real reconciled consumption, broken down by feature", async () => {
    const { tenantId, headers } = await seedTenantUser(["ai_usage.view"]);

    const { reservationId: r1 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 100, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r1, { inputTokens: 30, outputTokens: 20 });
    const { reservationId: r2 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "field_assist", operationId: randomUUID(), estimatedInputTokens: 5, reservedTokens: 50, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r2, { inputTokens: 10, outputTokens: 5 });

    const server = await buildTestServer();
    try {
      const res = await server.inject({ method: "GET", url: "/tenant/ai/usage/current", headers });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.tokensConsumed).toBe(65);
      const breakdown = Object.fromEntries(data.breakdownByFeature.map((r: { feature: string; tokens: number }) => [r.feature, r.tokens]));
      expect(breakdown.assistant_chat).toBe(50);
      expect(breakdown.field_assist).toBe(15);

      const historyRes = await server.inject({ method: "GET", url: "/tenant/ai/usage/history", headers });
      expect(historyRes.statusCode).toBe(200);
      expect(historyRes.json().data[0].tokensConsumed).toBe(65);
    } finally {
      await server.close();
    }
  });
});
