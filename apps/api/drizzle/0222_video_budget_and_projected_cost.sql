-- Monthly video budget per tenant (USD), enforced before new video jobs are queued. NULL = no cap.
ALTER TABLE "tenant_ai_configs" ADD COLUMN "video_budget_usd" numeric(12, 2);--> statement-breakpoint
-- The up-front estimate for a job, kept so in-flight jobs count against the budget at their projected
-- cost (not just what they've spent so far) and so a bill can be compared with what was promised.
ALTER TABLE "video_generation_jobs" ADD COLUMN "estimated_total_usd" numeric(12, 6) DEFAULT 0 NOT NULL;
