import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedTenant } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import { reserveTokens, reconcileUsage, releaseReservation } from "../../src/ai/usage/reservation";
import { resolveCurrentUsagePeriod } from "../../src/ai/usage/usage-period";
import { AiUsageDisabledError, AiQuotaExceededError } from "../../src/ai/usage/errors";
import { tenantAiConfigs, aiUsagePeriods, aiTokenReservations } from "../../src/db/schema/ai-usage";

/**
 * AI Usage Foundation — direct tests of the reservation/reconciliation engine every `invokeAi`/
 * `invokeAiStream` call now goes through (`ai/provider/invoke-ai.ts`), exercised against the real
 * Postgres test database rather than mocked, since the whole point is proving the atomic `UPDATE`
 * is actually concurrency-safe and RLS actually isolates tenants — neither is provable with a mock.
 */

async function freshTenant(): Promise<string> {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  return tenantId;
}

/** Inserts the tenant's `tenant_ai_configs` row directly with the given values BEFORE this tenant's
 * usage period is ever resolved — `ai_usage_periods.tokenAllowance`/`.unlimited` are snapshotted
 * from the config at period-creation time (by design: a later config change doesn't retroactively
 * rewrite an already-open period's cap), so a test that wants a non-default allowance/enforcement
 * mode in effect for the period itself must set the config up front, not patch it in afterward. */
async function setConfig(tenantId: string, overrides: { enabled?: boolean; enforcementMode?: "tracking_only" | "enforced"; unlimited?: boolean; tokenAllowance?: number | null }) {
  await withTenantDb(tenantId, (db) =>
    db
      .insert(tenantAiConfigs)
      .values({ tenantId, enabled: true, enforcementMode: "tracking_only", unlimited: true, tokenAllowance: null, ...overrides })
      .onConflictDoUpdate({ target: tenantAiConfigs.tenantId, set: overrides }),
  );
}

describe("AI Usage Foundation — reservation engine", () => {
  afterAll(closeTestPool);

  it("lazily creates a tenant_ai_configs row and this month's ai_usage_periods row on first resolve", async () => {
    const tenantId = await freshTenant();
    const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    expect(resolved.enabled).toBe(true);
    expect(resolved.enforcementMode).toBe("tracking_only");
    expect(resolved.periodUnlimited).toBe(true);

    const [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tenantId).toBe(tenantId);
    expect(period.tokensConsumed).toBe(0);
    expect(period.tokensReserved).toBe(0);

    // Resolving again returns the SAME period row, not a duplicate.
    const resolvedAgain = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    expect(resolvedAgain.periodId).toBe(resolved.periodId);
  });

  it("an unlimited tenant's reserve always succeeds regardless of consumption", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: true, tokenAllowance: 10 });

    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 1_000_000,
      reservedTokens: 1_000_000,
      provider: "anthropic",
      model: "test-model",
    });
    expect(reservationId).toBeTruthy();
  });

  it("enforced mode rejects a reserve that would exceed the allowance, before consuming anything", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 100 });

    await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 80, provider: "anthropic", model: "m" });
    await expect(
      reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 30, provider: "anthropic", model: "m" }),
    ).rejects.toThrow(AiQuotaExceededError);
  });

  it("tracking_only mode never rejects, even when the reserve would exceed the allowance", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enforcementMode: "tracking_only", unlimited: false, tokenAllowance: 10 });

    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 10,
      reservedTokens: 1000,
      provider: "anthropic",
      model: "m",
    });
    expect(reservationId).toBeTruthy();
  });

  it("a disabled tenant's reserve is rejected before any reservation row exists", async () => {
    const tenantId = await freshTenant();
    await setConfig(tenantId, { enabled: false });

    await expect(
      reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 10, provider: "anthropic", model: "m" }),
    ).rejects.toThrow(AiUsageDisabledError);
  });

  it("reconcileUsage moves tokens from reserved to consumed using the real actual usage, and is idempotent", async () => {
    const tenantId = await freshTenant();
    const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 50,
      reservedTokens: 100,
      provider: "anthropic",
      model: "m",
    });

    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 40, outputTokens: 20 });
    let [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tokensConsumed).toBe(60);
    expect(period.tokensReserved).toBe(0);

    // Reconciling the same (already-reconciled) reservation again must not double-count.
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 999, outputTokens: 999 });
    [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tokensConsumed).toBe(60);

    const [reservation] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    expect(reservation.status).toBe("reconciled");
    expect(reservation.actualInputTokens).toBe(40);
    expect(reservation.actualOutputTokens).toBe(20);
  });

  it("releaseReservation gives back the reserved amount without touching tokensConsumed, and is idempotent", async () => {
    const tenantId = await freshTenant();
    const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    const { reservationId } = await reserveTokens({
      pool: getTestPool(),
      tenantId,
      feature: "assistant_chat",
      operationId: randomUUID(),
      estimatedInputTokens: 50,
      reservedTokens: 100,
      provider: "anthropic",
      model: "m",
    });

    await releaseReservation(getTestPool(), tenantId, reservationId);
    let [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tokensReserved).toBe(0);
    expect(period.tokensConsumed).toBe(0);

    await releaseReservation(getTestPool(), tenantId, reservationId);
    [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tokensReserved).toBe(0);

    const [reservation] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    expect(reservation.status).toBe("released");
  });

  it("concurrent reserves against a tight enforced allowance never let tokensReserved exceed the allowance", async () => {
    const tenantId = await freshTenant();
    // Allowance fits exactly 3 reservations of 10 each; 10 are attempted concurrently.
    await setConfig(tenantId, { enforcementMode: "enforced", unlimited: false, tokenAllowance: 30 });

    const attempts = Array.from({ length: 10 }, () =>
      reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 5, reservedTokens: 10, provider: "anthropic", model: "m" }).then(
        () => "granted" as const,
        () => "rejected" as const,
      ),
    );
    const results = await Promise.all(attempts);
    const granted = results.filter((r) => r === "granted").length;
    expect(granted).toBe(3);
    expect(results.filter((r) => r === "rejected").length).toBe(7);

    const resolved = await resolveCurrentUsagePeriod(getTestPool(), tenantId);
    const [period] = await withTenantDb(tenantId, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.id, resolved.periodId)));
    expect(period.tokensReserved).toBe(30);
  });

  it("RLS: one tenant's connection sees zero rows of another tenant's usage periods and reservations", async () => {
    const tenantA = await freshTenant();
    const tenantB = await freshTenant();
    await resolveCurrentUsagePeriod(getTestPool(), tenantA);
    await resolveCurrentUsagePeriod(getTestPool(), tenantB);
    await reserveTokens({ pool: getTestPool(), tenantId: tenantB, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 1, reservedTokens: 1, provider: "anthropic", model: "m" });

    const periodsSeenByA = await withTenantDb(tenantA, (db) => db.select().from(aiUsagePeriods).where(eq(aiUsagePeriods.tenantId, tenantB)));
    expect(periodsSeenByA).toHaveLength(0);
    const reservationsSeenByA = await withTenantDb(tenantA, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.tenantId, tenantB)));
    expect(reservationsSeenByA).toHaveLength(0);
  });
});
