import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { tenantAiConfigs } from "../../db/schema/ai-usage";
import { videoGenerationJobs } from "../../db/schema/video-generation";
import { currentUtcMonthBounds } from "../usage/usage-period";

/**
 * Per-tenant monthly video budget. Video is billed per render by the provider, not in tokens, so the
 * token allowance can't cap it; this is its own USD cap, set by a platform admin
 * (`tenant_ai_configs.video_budget_usd`, `NULL` = no cap).
 *
 * "Spent" counts what jobs this month have actually cost, but a job still in flight counts at its
 * projected total (the estimate it was queued with) — otherwise ten lessons queued at once would each
 * look free until they started spending, and the cap would be bypassed by queuing them together.
 */
export interface VideoBudgetStatus {
  budgetUsd: number | null;
  /** This month's spend plus in-flight jobs at their projected cost. */
  committedUsd: number;
  remainingUsd: number | null;
  periodStart: string;
}

export class VideoBudgetExceededError extends Error {
  constructor(
    readonly status: VideoBudgetStatus,
    readonly estimateUsd: number,
  ) {
    super(
      `This course's video is estimated at ${formatUsd(estimateUsd)}, but only ${formatUsd(Math.max(0, status.remainingUsd ?? 0))} is left of this month's ${formatUsd(status.budgetUsd ?? 0)} video budget. Ask a platform admin to raise the budget, or make fewer or shorter video lessons.`,
    );
    this.name = "VideoBudgetExceededError";
  }
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

export async function getVideoBudgetStatus(db: Db, tenantId: string): Promise<VideoBudgetStatus> {
  const { periodStart } = currentUtcMonthBounds();
  const [config] = await db.select({ budget: tenantAiConfigs.videoBudgetUsd }).from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));
  const [row] = await db
    .select({
      committed: sql<number>`coalesce(sum(case when ${videoGenerationJobs.status} = 'pending' then greatest(${videoGenerationJobs.estimatedCostUsd}, ${videoGenerationJobs.estimatedTotalUsd}) else ${videoGenerationJobs.estimatedCostUsd} end), 0)`.mapWith(Number),
    })
    .from(videoGenerationJobs)
    .where(and(eq(videoGenerationJobs.tenantId, tenantId), gte(videoGenerationJobs.createdAt, new Date(`${periodStart}T00:00:00Z`))));
  const budgetUsd = config?.budget ?? null;
  const committedUsd = row?.committed ?? 0;
  return { budgetUsd, committedUsd, remainingUsd: budgetUsd === null ? null : budgetUsd - committedUsd, periodStart };
}

/** Throws `VideoBudgetExceededError` if queuing `estimateUsd` more would pass the tenant's budget. */
export async function assertWithinVideoBudget(db: Db, tenantId: string, estimateUsd: number): Promise<VideoBudgetStatus> {
  const status = await getVideoBudgetStatus(db, tenantId);
  if (status.budgetUsd !== null && status.committedUsd + estimateUsd > status.budgetUsd) throw new VideoBudgetExceededError(status, estimateUsd);
  return status;
}
