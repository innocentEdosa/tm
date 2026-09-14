CREATE TABLE "video_generation_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"content_item_id" uuid NOT NULL,
	"provider_job_id" text,
	"script" text NOT NULL,
	"avatar_id" text NOT NULL,
	"voice_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "video_generation_jobs_status_check" CHECK ("video_generation_jobs"."status" IN ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD CONSTRAINT "video_generation_jobs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD CONSTRAINT "video_generation_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_generation_jobs" ADD CONSTRAINT "video_generation_jobs_content_item_id_content_items_id_fk" FOREIGN KEY ("content_item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "video_generation_jobs_tenant_id_status_idx" ON "video_generation_jobs" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "video_generation_jobs_content_item_id_idx" ON "video_generation_jobs" USING btree ("content_item_id");