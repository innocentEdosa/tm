import { and, desc, eq, lte } from "drizzle-orm";
import type { Db } from "../../db/client";
import { aiModelPricing } from "../../db/schema/ai-usage";

export interface ModelPriceRow {
  inputPricePerMillion: number;
  outputPricePerMillion: number;
}

/**
 * AI Usage Foundation Phase 5 — the price in effect for `(provider, model)` AT `asOf` (the
 * reservation's own `createdAt`, i.e. when the call was actually made), never "whatever the latest
 * price is now." A later price change never retroactively recalculates an already-reconciled
 * reservation's cost (spec: "do not retroactively recalculate historical costs when model prices
 * change") because reconciliation only ever looks this up once, at reconcile time, using the
 * reservation's own creation timestamp — not `now()`.
 *
 * Returns `null` when no pricing row covers this `(provider, model)` yet — the caller must record
 * cost as unknown (`costUsd: null`), never silently `0` (spec: "where pricing information is
 * unavailable, record the cost as unknown rather than zero").
 */
export async function getActivePriceForReservation(db: Db, provider: string | null, model: string | null, asOf: Date): Promise<ModelPriceRow | null> {
  if (!provider || !model) return null;
  const [row] = await db
    .select({ inputPricePerMillion: aiModelPricing.inputPricePerMillion, outputPricePerMillion: aiModelPricing.outputPricePerMillion })
    .from(aiModelPricing)
    .where(and(eq(aiModelPricing.provider, provider), eq(aiModelPricing.model, model), lte(aiModelPricing.effectiveFrom, asOf)))
    .orderBy(desc(aiModelPricing.effectiveFrom))
    .limit(1);
  return row ?? null;
}

/** Plain arithmetic on real `numeric` columns (never floats) — `price.*PerMillion` is USD per 1M
 * tokens, so `tokens / 1_000_000 * pricePerMillion`. */
export function computeCostUsd(price: ModelPriceRow, inputTokens: number, outputTokens: number): number {
  return (inputTokens / 1_000_000) * price.inputPricePerMillion + (outputTokens / 1_000_000) * price.outputPricePerMillion;
}
