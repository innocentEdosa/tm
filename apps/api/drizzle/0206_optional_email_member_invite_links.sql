-- Members may sign in with a phone number only (low-level staff without an email): email becomes optional,
-- but every member must keep at least one way to be reached.
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_or_phone_check" CHECK ("users"."email" IS NOT NULL OR "users"."phone" IS NOT NULL);--> statement-breakpoint

-- One row per SMS invitation link ("verify your number and set your password"). Only a SHA-256 of the short
-- code is stored; the code itself lives only in the SMS. Looked up by hash after the tenant is resolved from
-- the subdomain, so RLS scopes every read/write like login_codes.
CREATE TABLE "member_invite_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_invite_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "member_invite_links" ADD CONSTRAINT "member_invite_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_invite_links" ADD CONSTRAINT "member_invite_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_invite_links_tenant_user_idx" ON "member_invite_links" USING btree ("tenant_id","user_id");--> statement-breakpoint

ALTER TABLE "member_invite_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "member_invite_links" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "member_invite_links"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON member_invite_links TO tm_app;
