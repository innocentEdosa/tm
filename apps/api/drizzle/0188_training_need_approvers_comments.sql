CREATE TABLE "training_need_approvers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"training_need_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_by_user_id" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "training_need_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"training_need_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"parent_comment_id" uuid,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "training_need_approvers" ADD CONSTRAINT "training_need_approvers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_approvers" ADD CONSTRAINT "training_need_approvers_training_need_id_training_needs_id_fk" FOREIGN KEY ("training_need_id") REFERENCES "public"."training_needs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_approvers" ADD CONSTRAINT "training_need_approvers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_approvers" ADD CONSTRAINT "training_need_approvers_assigned_by_user_id_users_id_fk" FOREIGN KEY ("assigned_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_comments" ADD CONSTRAINT "training_need_comments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_comments" ADD CONSTRAINT "training_need_comments_training_need_id_training_needs_id_fk" FOREIGN KEY ("training_need_id") REFERENCES "public"."training_needs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_comments" ADD CONSTRAINT "training_need_comments_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_need_comments" ADD CONSTRAINT "training_need_comments_parent_comment_id_training_need_comments_id_fk" FOREIGN KEY ("parent_comment_id") REFERENCES "public"."training_need_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "training_need_approvers_tenant_id_training_need_id_idx" ON "training_need_approvers" USING btree ("tenant_id","training_need_id");--> statement-breakpoint
CREATE UNIQUE INDEX "training_need_approvers_training_need_id_user_id_unique" ON "training_need_approvers" USING btree ("training_need_id","user_id");--> statement-breakpoint
CREATE INDEX "training_need_comments_tenant_id_training_need_id_idx" ON "training_need_comments" USING btree ("tenant_id","training_need_id");