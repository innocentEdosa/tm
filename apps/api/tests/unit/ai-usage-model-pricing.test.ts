import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedTenant } from "../helpers/fixtures";
import { withTenantDb, getTestPool, closeTestPool } from "../helpers/pg";
import { reserveTokens, reconcileUsage } from "../../src/ai/usage/reservation";
import { aiModelPricing, aiTokenReservations } from "../../src/db/schema/ai-usage";

/**
 * AI Usage Foundation Phase 5 — `ai/usage/model-pricing.ts`'s pricing lookup, exercised through
 * `reconcileUsage`'s real cost computation (not called directly), proving: unknown pricing records
 * `null` rather than `0`, a real price computes the correct cost, and a LATER price change never
 * retroactively recalculates an already-reconciled reservation's cost.
 */

async function insertPrice(provider: string, model: string, inputPricePerMillion: number, outputPricePerMillion: number, effectiveFrom: Date) {
  await withTenantDb(randomUUID(), (db) => db.insert(aiModelPricing).values({ provider, model, inputPricePerMillion, outputPricePerMillion, effectiveFrom }));
}

describe("AI Usage Foundation — model pricing / cost tracking", () => {
  afterAll(closeTestPool);

  it("records cost as null when no pricing row covers this provider/model", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const model = `unpriced-model-${randomUUID()}`;
    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 100, provider: "anthropic", model });
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 1000, outputTokens: 500 });

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    expect(row.costUsd).toBeNull();
  });

  it("computes the correct cost from an active pricing row", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const model = `priced-model-${randomUUID()}`;
    await insertPrice("anthropic", model, 3, 15, new Date(Date.now() - 60_000));

    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1_000_000, provider: "anthropic", model });
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 1_000_000, outputTokens: 1_000_000 });

    const [row] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    // 1M input tokens @ $3/1M + 1M output tokens @ $15/1M = $18.
    expect(row.costUsd).toBeCloseTo(18, 6);
  });

  it("a later price change never retroactively recalculates an already-reconciled reservation's cost", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const model = `versioned-model-${randomUUID()}`;
    await insertPrice("anthropic", model, 1, 1, new Date(Date.now() - 60_000));

    const { reservationId } = await reserveTokens({ pool: getTestPool(), tenantId, feature: "assistant_chat", operationId: randomUUID(), estimatedInputTokens: 10, reservedTokens: 1_000_000, provider: "anthropic", model });
    await reconcileUsage(getTestPool(), tenantId, reservationId, { inputTokens: 1_000_000, outputTokens: 0 });

    const [beforePriceChange] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    expect(beforePriceChange.costUsd).toBeCloseTo(1, 6); // 1M tokens @ $1/1M

    // A much higher price takes effect going forward — the already-reconciled row above must be untouched.
    await insertPrice("anthropic", model, 100, 100, new Date());

    const [afterPriceChange] = await withTenantDb(tenantId, (db) => db.select().from(aiTokenReservations).where(eq(aiTokenReservations.id, reservationId)));
    expect(afterPriceChange.costUsd).toBeCloseTo(1, 6);
  });
});
