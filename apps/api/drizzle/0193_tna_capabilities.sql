CREATE TABLE "tna_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"tna_exercise_id" uuid NOT NULL,
	"tna_assignment_id" uuid,
	"tna_response_id" uuid,
	"actor_user_id" uuid,
	"action" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tna_reminders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"tna_exercise_id" uuid NOT NULL,
	"tna_assignment_id" uuid,
	"kind" text NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tna_reminders_kind_check" CHECK ("tna_reminders"."kind" in ('due_soon', 'due_today', 'overdue', 'escalation'))
);
--> statement-breakpoint
ALTER TABLE "tna_exercises" ADD COLUMN "include_subdepartments" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD COLUMN "revision_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD COLUMN "revision_requested_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD COLUMN "revision_note" text;--> statement-breakpoint
ALTER TABLE "tna_audit_events" ADD CONSTRAINT "tna_audit_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_audit_events" ADD CONSTRAINT "tna_audit_events_tna_exercise_id_tna_exercises_id_fk" FOREIGN KEY ("tna_exercise_id") REFERENCES "public"."tna_exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_audit_events" ADD CONSTRAINT "tna_audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_reminders" ADD CONSTRAINT "tna_reminders_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_reminders" ADD CONSTRAINT "tna_reminders_tna_exercise_id_tna_exercises_id_fk" FOREIGN KEY ("tna_exercise_id") REFERENCES "public"."tna_exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_reminders" ADD CONSTRAINT "tna_reminders_tna_assignment_id_tna_assignments_id_fk" FOREIGN KEY ("tna_assignment_id") REFERENCES "public"."tna_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tna_audit_events_tenant_id_exercise_id_created_at_idx" ON "tna_audit_events" USING btree ("tenant_id","tna_exercise_id","created_at");--> statement-breakpoint
CREATE INDEX "tna_reminders_tenant_id_exercise_id_idx" ON "tna_reminders" USING btree ("tenant_id","tna_exercise_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tna_reminders_assignment_kind_unique" ON "tna_reminders" USING btree ("tna_assignment_id","kind") WHERE "tna_reminders"."tna_assignment_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "tna_reminders_exercise_kind_unique" ON "tna_reminders" USING btree ("tna_exercise_id","kind") WHERE "tna_reminders"."tna_assignment_id" is null;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD CONSTRAINT "tna_responses_revision_requested_by_user_id_users_id_fk" FOREIGN KEY ("revision_requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;