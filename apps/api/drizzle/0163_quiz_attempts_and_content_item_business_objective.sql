CREATE TABLE "quiz_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"content_item_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"time_limit_seconds" integer,
	"passing_score_percent" numeric(5, 2),
	"questions_snapshot" jsonb NOT NULL,
	"responses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"total_points" numeric(10, 2),
	"earned_points" numeric(10, 2),
	"percent_score" numeric(5, 2),
	"passed" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quiz_attempts_status_check" CHECK ("quiz_attempts"."status" in ('in_progress', 'submitted'))
);
--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "business_objective_id" uuid;--> statement-breakpoint
ALTER TABLE "quiz_attempts" ADD CONSTRAINT "quiz_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quiz_attempts" ADD CONSTRAINT "quiz_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quiz_attempts_tenant_id_content_item_id_idx" ON "quiz_attempts" USING btree ("tenant_id","content_item_id");--> statement-breakpoint
CREATE INDEX "quiz_attempts_tenant_id_user_id_content_item_id_idx" ON "quiz_attempts" USING btree ("tenant_id","user_id","content_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "quiz_attempts_one_in_progress_per_user_quiz" ON "quiz_attempts" USING btree ("tenant_id","user_id","content_item_id") WHERE "quiz_attempts"."status" = 'in_progress';--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_business_objective_id_business_objectives_id_fk" FOREIGN KEY ("business_objective_id") REFERENCES "public"."business_objectives"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_items_business_objective_id_idx" ON "content_items" USING btree ("business_objective_id");