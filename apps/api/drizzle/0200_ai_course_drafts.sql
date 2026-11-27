CREATE TABLE "ai_course_draft_lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"lesson_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"content" jsonb,
	"error_message" text,
	"script_approved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_course_draft_lessons_draft_key_unique" UNIQUE("draft_id","lesson_key"),
	CONSTRAINT "ai_course_draft_lessons_status_check" CHECK ("ai_course_draft_lessons"."status" IN ('pending', 'generating', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "ai_course_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'outline_generating' NOT NULL,
	"failed_stage" text,
	"error_message" text,
	"brief" jsonb NOT NULL,
	"source_text" text,
	"source_truncated" boolean DEFAULT false NOT NULL,
	"outline" jsonb,
	"video_avatar_id" text,
	"video_voice_id" text,
	"course_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_course_drafts_status_check" CHECK ("ai_course_drafts"."status" IN ('outline_generating', 'outline_ready', 'content_generating', 'content_ready', 'creating', 'completed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "ai_course_draft_lessons" ADD CONSTRAINT "ai_course_draft_lessons_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_course_draft_lessons" ADD CONSTRAINT "ai_course_draft_lessons_draft_id_ai_course_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."ai_course_drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_course_drafts" ADD CONSTRAINT "ai_course_drafts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_course_drafts" ADD CONSTRAINT "ai_course_drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_course_draft_lessons_draft_id_idx" ON "ai_course_draft_lessons" USING btree ("draft_id");--> statement-breakpoint
CREATE INDEX "ai_course_drafts_tenant_user_status_idx" ON "ai_course_drafts" USING btree ("tenant_id","user_id","status");