import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import { reserveTokens, reconcileUsage } from "../../src/ai/usage/reservation";
import { tenantAiConfigs } from "../../src/db/schema/ai-usage";
import { notifications } from "../../src/db/schema/notifications";

/**
 * AI Usage Foundation Phase 4 — `ai/usage/threshold-notifier.ts`'s 75/90/100% warnings, exercised
 * through the real `reserveTokens`/`reconcileUsage` path (not called directly), since the whole
 * point is proving it fires from the actual reconcile flow and dedupes correctly across repeated
 * calls in the same period.
 */

async function tenantWithViewerAndAllowance(tokenAllowance: number): Promise<{ tenantId: string; viewerId: string }> {
  const tenantId = randomUUID();
  const viewerId = randomUUID();
  await seedTenant(tenantId);
  await seedUser(tenantId, viewerId);
  await seedUserWithRole(tenantId, viewerId, ["ai_usage.view"]);
  await withTenantDb(tenantId, (db) =>
    db
      .insert(tenantAiConfigs)
      .values({ tenantId, enabled: true, enforcementMode: "tracking_only", unlimited: false, tokenAllowance })
      .onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: { unlimited: false, tokenAllowance } }),
  );
  return { tenantId, viewerId };
}

async function notificationTypesFor(tenantId: string, recipientId: string): Promise<string[]> {
  const rows = await withTenantDb(tenantId, (db) => db.select({ type: notifications.type }).from(notifications).where(eq(notifications.recipientId, recipientId)));
  return rows.map((r) => r.type);
}

describe("AI Usage Foundation — usage threshold notifications", () => {
  afterAll(closeTestPool);

  it("fires a 75% warning once consumption crosses it, and never again for the same period below 90%", async () => {
    const { tenantId, viewerId } = await tenantWithViewerAndAllowance(100);

    const { reservationId: r1 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 80, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r1, { inputTokens: 50, outputTokens: 30 }); // 80% consumed
    expect(await notificationTypesFor(tenantId, viewerId)).toEqual(["ai_usage_threshold_warning"]);

    // A second reconcile that keeps consumption in the same 75-89% band must not notify again.
    const { reservationId: r2 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 5, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r2, { inputTokens: 3, outputTokens: 2 }); // 85% consumed
    expect(await notificationTypesFor(tenantId, viewerId)).toEqual(["ai_usage_threshold_warning"]);
  });

  it("fires 90% and then 100% (ai_usage_exhausted) as separate notifications as consumption climbs further", async () => {
    const { tenantId, viewerId } = await tenantWithViewerAndAllowance(100);

    const { reservationId: r1 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 92, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r1, { inputTokens: 60, outputTokens: 32 }); // 92% consumed
    expect(await notificationTypesFor(tenantId, viewerId)).toEqual(["ai_usage_threshold_warning"]);

    const { reservationId: r2 } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 20, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, r2, { inputTokens: 10, outputTokens: 10 }); // 112% consumed, clamps conceptually at 100 for the check
    const types = await notificationTypesFor(tenantId, viewerId);
    expect(types).toEqual(["ai_usage_threshold_warning", "ai_usage_exhausted"]);
  });

  it("jumping straight from under 75% to over 100% in one reconcile fires only the 100% notification", async () => {
    const { tenantId, viewerId } = await tenantWithViewerAndAllowance(100);
    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 150, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 100, outputTokens: 50 }); // 150% consumed in one jump
    expect(await notificationTypesFor(tenantId, viewerId)).toEqual(["ai_usage_exhausted"]);
  });

  it("an unlimited tenant never gets a threshold notification", async () => {
    const tenantId = randomUUID();
    const viewerId = randomUUID();
    await seedTenant(tenantId);
    await seedUser(tenantId, viewerId);
    await seedUserWithRole(tenantId, viewerId, ["ai_usage.view"]);

    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1_000_000, provider: "anthropic", model: "m" });
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 900_000, outputTokens: 100_000 });
    expect(await notificationTypesFor(tenantId, viewerId)).toEqual([]);
  });
});
