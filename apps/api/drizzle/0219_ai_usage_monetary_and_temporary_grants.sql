-- AI Usage Foundation — monetary spending limits, workflow-budget support (no schema needed for
-- that one; it's computed from existing `ai_token_reservations.workflow_id`), and temporary quota
-- increases with expiry. Every new column defaults to "no limit"/zero so no existing tenant's
-- behavior changes until a platform admin explicitly sets one.
ALTER TABLE "tenant_ai_configs" ADD COLUMN "monetary_spend_limit_usd" numeric(12, 6);
ALTER TABLE "ai_usage_periods" ADD COLUMN "monetary_spend_limit_usd" numeric(12, 6);
ALTER TABLE "ai_usage_periods" ADD COLUMN "cost_consumed_usd" numeric(12, 6) DEFAULT 0 NOT NULL;
ALTER TABLE "ai_usage_periods" ADD COLUMN "cost_reserved_usd" numeric(12, 6) DEFAULT 0 NOT NULL;
ALTER TABLE "ai_usage_periods" ADD COLUMN "temporary_increase_tokens" integer DEFAULT 0 NOT NULL;
ALTER TABLE "ai_usage_periods" ADD COLUMN "temporary_increase_expires_at" timestamp with time zone;
ALTER TABLE "ai_quota_adjustments" ADD COLUMN "previous_monetary_spend_limit_usd" numeric(12, 6);
ALTER TABLE "ai_quota_adjustments" ADD COLUMN "new_monetary_spend_limit_usd" numeric(12, 6);
ALTER TABLE "ai_quota_adjustments" ADD COLUMN "temporary_increase_tokens" integer;
ALTER TABLE "ai_quota_adjustments" ADD COLUMN "temporary_increase_expires_at" timestamp with time zone;
