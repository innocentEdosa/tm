-- Durable, resumable video generation (fal.ai multi-model pipeline).
-- A render used to live inside one in-process promise, so a deploy or restart lost it and a retry
-- always paid for a brand-new render. Jobs now carry their own pipeline state and are advanced by a
-- worker that can pick them up again from the database.
ALTER TABLE "video_generation_jobs" ADD COLUMN "provider" text DEFAULT 'heygen' NOT NULL;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "state" jsonb;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "next_check_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "estimated_cost_usd" numeric(12, 6) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "video_generation_jobs_status_next_check_idx" ON "video_generation_jobs" USING btree ("status","next_check_at");--> statement-breakpoint

-- A tenant can be pinned to a specific video model by a platform admin; NULL = platform default.
ALTER TABLE "tenant_ai_configs" ADD COLUMN "video_model" text;--> statement-breakpoint

-- The worker runs outside any request, so it finds tenants with due jobs through a super-admin read
-- (same approach as the TNA scheduler's tenant sweep). Read-only: everything it writes goes through
-- an ordinary tenant-scoped connection.
CREATE POLICY "super_admin_read" ON "video_generation_jobs" FOR SELECT
  USING (current_setting('app.is_super_admin', true) = 'true');
