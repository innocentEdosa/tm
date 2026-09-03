CREATE TABLE "tna_response_approvers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"response_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_by_user_id" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tna_response_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"response_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"parent_comment_id" uuid,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tna_response_approvers" ADD CONSTRAINT "tna_response_approvers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_approvers" ADD CONSTRAINT "tna_response_approvers_response_id_tna_responses_id_fk" FOREIGN KEY ("response_id") REFERENCES "public"."tna_responses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_approvers" ADD CONSTRAINT "tna_response_approvers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_approvers" ADD CONSTRAINT "tna_response_approvers_assigned_by_user_id_users_id_fk" FOREIGN KEY ("assigned_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_comments" ADD CONSTRAINT "tna_response_comments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_comments" ADD CONSTRAINT "tna_response_comments_response_id_tna_responses_id_fk" FOREIGN KEY ("response_id") REFERENCES "public"."tna_responses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_comments" ADD CONSTRAINT "tna_response_comments_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tna_response_comments" ADD CONSTRAINT "tna_response_comments_parent_comment_id_tna_response_comments_id_fk" FOREIGN KEY ("parent_comment_id") REFERENCES "public"."tna_response_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tna_response_approvers_tenant_id_response_id_idx" ON "tna_response_approvers" USING btree ("tenant_id","response_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tna_response_approvers_response_id_user_id_unique" ON "tna_response_approvers" USING btree ("response_id","user_id");--> statement-breakpoint
CREATE INDEX "tna_response_comments_tenant_id_response_id_idx" ON "tna_response_comments" USING btree ("tenant_id","response_id");