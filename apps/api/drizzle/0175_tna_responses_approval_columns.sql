ALTER TABLE "tna_responses" ADD COLUMN "approval_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD COLUMN "reopened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD COLUMN "reopened_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "tna_responses" ADD CONSTRAINT "tna_responses_reopened_by_user_id_users_id_fk" FOREIGN KEY ("reopened_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tna_responses_tenant_id_approval_status_idx" ON "tna_responses" USING btree ("tenant_id","approval_status");--> statement-breakpoint
ALTER TABLE "tna_responses" ADD CONSTRAINT "tna_responses_approval_status_check" CHECK ("tna_responses"."approval_status" in ('pending', 'under_review', 'approved'));