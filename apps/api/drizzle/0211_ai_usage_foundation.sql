CREATE TABLE "tenant_ai_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"enforcement_mode" text DEFAULT 'tracking_only' NOT NULL,
	"token_allowance" integer,
	"unlimited" boolean DEFAULT true NOT NULL,
	"plan_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_ai_configs_tenant_id_unique" UNIQUE("tenant_id"),
	CONSTRAINT "tenant_ai_configs_enforcement_mode_check" CHECK ("tenant_ai_configs"."enforcement_mode" IN ('tracking_only', 'enforced'))
);
--> statement-breakpoint
CREATE TABLE "ai_usage_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"tokens_consumed" integer DEFAULT 0 NOT NULL,
	"tokens_reserved" integer DEFAULT 0 NOT NULL,
	"token_allowance" integer,
	"unlimited" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_usage_periods_tenant_id_period_start_unique" UNIQUE("tenant_id","period_start")
);
--> statement-breakpoint
CREATE TABLE "ai_token_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"usage_period_id" uuid NOT NULL,
	"feature" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"workflow_id" uuid,
	"user_id" uuid,
	"estimated_input_tokens" integer NOT NULL,
	"reserved_tokens" integer NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"actual_input_tokens" integer,
	"actual_output_tokens" integer,
	"cost_usd" numeric(12, 6),
	"provider" text,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "ai_token_reservations_status_check" CHECK ("ai_token_reservations"."status" IN ('reserved', 'reconciled', 'released', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "ai_model_pricing" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_price_per_million" numeric(12, 6) NOT NULL,
	"output_price_per_million" numeric(12, 6) NOT NULL,
	"effective_from" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_model_pricing_provider_model_effective_from_unique" UNIQUE("provider","model","effective_from")
);
--> statement-breakpoint
CREATE TABLE "ai_quota_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"adjusted_by_super_admin_id" uuid,
	"previous_allowance" integer,
	"new_allowance" integer,
	"previous_unlimited" boolean,
	"new_unlimited" boolean,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tenant_ai_configs" ADD CONSTRAINT "tenant_ai_configs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage_periods" ADD CONSTRAINT "ai_usage_periods_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_token_reservations" ADD CONSTRAINT "ai_token_reservations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_token_reservations" ADD CONSTRAINT "ai_token_reservations_usage_period_id_ai_usage_periods_id_fk" FOREIGN KEY ("usage_period_id") REFERENCES "public"."ai_usage_periods"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_token_reservations" ADD CONSTRAINT "ai_token_reservations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_quota_adjustments" ADD CONSTRAINT "ai_quota_adjustments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_quota_adjustments" ADD CONSTRAINT "ai_quota_adjustments_adjusted_by_super_admin_id_super_admins_id_fk" FOREIGN KEY ("adjusted_by_super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_usage_periods_tenant_id_idx" ON "ai_usage_periods" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ai_token_reservations_tenant_id_status_idx" ON "ai_token_reservations" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "ai_token_reservations_usage_period_id_idx" ON "ai_token_reservations" USING btree ("usage_period_id");--> statement-breakpoint
CREATE INDEX "ai_token_reservations_workflow_id_idx" ON "ai_token_reservations" USING btree ("workflow_id");--> statement-breakpoint
CREATE INDEX "ai_token_reservations_tenant_id_feature_created_at_idx" ON "ai_token_reservations" USING btree ("tenant_id","feature","created_at");
