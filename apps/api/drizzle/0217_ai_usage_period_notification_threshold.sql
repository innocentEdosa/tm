-- AI Usage Foundation Phase 4 (usage threshold notifications) — tracks the highest consumption
-- percentage already warned about for each tenant's current period, so the 75/90/100% notifier
-- (ai/usage/reservation.ts's reconcileUsage) never sends a duplicate for the same threshold within
-- the same period. Defaults to 0 for every existing period row (none of them have been notified
-- about yet) and every new one (a fresh period never carries over a prior period's threshold state).
ALTER TABLE "ai_usage_periods" ADD COLUMN "highest_notified_threshold_pct" integer DEFAULT 0 NOT NULL;
