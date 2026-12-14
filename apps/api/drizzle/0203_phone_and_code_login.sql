CREATE TABLE "auth_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid,
	"event" text NOT NULL,
	"method" text,
	"channel" text,
	"identifier_masked" text,
	"ip" text,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "login_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"channel" text NOT NULL,
	"identifier_hash" text NOT NULL,
	"target" text,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "login_codes_purpose_check" CHECK ("login_codes"."purpose" IN ('login', 'phone_verify', 'phone_change', 'password_reset')),
	CONSTRAINT "login_codes_channel_check" CHECK ("login_codes"."channel" IN ('email', 'sms', 'whatsapp'))
);
--> statement-breakpoint
ALTER TABLE "tenant_auth_methods" DROP CONSTRAINT "tenant_auth_methods_method_check";--> statement-breakpoint
ALTER TABLE "tenant_auth_methods" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_verified_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "login_codes" ADD CONSTRAINT "login_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "login_codes" ADD CONSTRAINT "login_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_events_tenant_created_idx" ON "auth_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "login_codes_tenant_user_purpose_idx" ON "login_codes" USING btree ("tenant_id","user_id","purpose");--> statement-breakpoint
CREATE UNIQUE INDEX "users_tenant_id_phone_verified_unique" ON "users" USING btree ("tenant_id","phone") WHERE "users"."phone_verified_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_auth_methods" ADD CONSTRAINT "tenant_auth_methods_channel_check" CHECK ("tenant_auth_methods"."channel" IS NULL OR "tenant_auth_methods"."channel" IN ('sms', 'whatsapp'));--> statement-breakpoint
ALTER TABLE "tenant_auth_methods" ADD CONSTRAINT "tenant_auth_methods_phone_code_channel_check" CHECK ("tenant_auth_methods"."method" <> 'phone_code' OR "tenant_auth_methods"."channel" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "tenant_auth_methods" ADD CONSTRAINT "tenant_auth_methods_method_check" CHECK ("tenant_auth_methods"."method" IN ('email_password', 'email_code', 'phone_password', 'phone_code', 'microsoft', 'google_workspace', 'zoho'));