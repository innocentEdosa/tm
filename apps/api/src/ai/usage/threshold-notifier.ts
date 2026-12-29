import { and, eq, lt } from "drizzle-orm";
import type { Db } from "../../db/client";
import { aiUsagePeriods } from "../../db/schema/ai-usage";
import { listUsersWithPermission } from "../../permissions/require-permission";
import { createNotifications } from "../../notifications/notification-service";

/** Descending — a single reconcile that jumps straight from, say, 60% to 95% consumption should
 * fire only the highest threshold it actually crossed (95), never both 75 and 90 in the same call. */
const THRESHOLDS = [100, 90, 75];

export interface PeriodSnapshot {
  id: string;
  tokensConsumed: number;
  tokenAllowance: number | null;
  unlimited: boolean;
  highestNotifiedThresholdPct: number;
}

/**
 * AI Usage Foundation Phase 4 — called by `ai/usage/reservation.ts`'s `reconcileUsage` right after
 * it updates a period's `tokensConsumed`, using the SAME `tenantDb` (that reconcile's own short
 * `withTenantConnection` transaction) so the notification commits atomically with the consumption
 * update that triggered it — if the reconcile rolls back, so does the notification.
 *
 * Deduplication is an atomic conditional `UPDATE ... WHERE highest_notified_threshold_pct < $crossed
 * RETURNING id` (same concurrency-safe idiom `reserveTokens` already uses) — only the call that
 * actually claims the threshold sends the notification, so two reconciles landing above the same
 * threshold around the same time can never both notify.
 */
export async function checkAndNotifyUsageThreshold(tenantDb: Db, tenantId: string, period: PeriodSnapshot): Promise<void> {
  if (period.unlimited || !period.tokenAllowance || period.tokenAllowance <= 0) return;

  const pct = Math.floor((period.tokensConsumed / period.tokenAllowance) * 100);
  const crossed = THRESHOLDS.find((t) => pct >= t && period.highestNotifiedThresholdPct < t);
  if (crossed === undefined) return;

  const [claimed] = await tenantDb
    .update(aiUsagePeriods)
    .set({ highestNotifiedThresholdPct: crossed })
    .where(and(eq(aiUsagePeriods.id, period.id), lt(aiUsagePeriods.highestNotifiedThresholdPct, crossed)))
    .returning({ id: aiUsagePeriods.id });
  if (!claimed) return;

  const recipients = await listUsersWithPermission(tenantDb, "ai_usage.view");
  if (recipients.length === 0) return;

  const exhausted = crossed >= 100;
  await createNotifications(tenantDb, {
    tenantId,
    recipientIds: recipients.map((r) => r.id),
    type: exhausted ? "ai_usage_exhausted" : "ai_usage_threshold_warning",
    title: exhausted ? "AI usage limit reached" : `AI usage at ${crossed}%`,
    message: exhausted
      ? "Your organization has used its full monthly AI token allowance. Please contact an administrator or wait for your allowance to renew."
      : `Your organization has used ${crossed}% of its monthly AI token allowance.`,
    metadata: { thresholdPct: crossed, tokensConsumed: period.tokensConsumed, tokenAllowance: period.tokenAllowance },
    actionUrl: "/settings/ai-usage",
  });
}
