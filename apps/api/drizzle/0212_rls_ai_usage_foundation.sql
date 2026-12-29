-- RLS for the AI Usage Foundation's 5 tenant-scoped tables (ai_model_pricing is platform-global,
-- no tenant_id, no RLS — same posture as `tenants` itself). Kept as its own migration, separate
-- from schema-creation 0211, matching this codebase's established convention for brand-new tables
-- (e.g. 0121_rls_ai_foundation.sql). Every row in all 5 always belongs to exactly one tenant, so a
-- single tenant_isolation policy per table is sufficient, using the hardened
-- `NULLIF(current_setting('app.tenant_id', true), '')::uuid` cast (0032's fix).
ALTER TABLE "tenant_ai_configs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_ai_configs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tenant_ai_configs"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "ai_usage_periods" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_usage_periods" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "ai_usage_periods"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "ai_token_reservations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_token_reservations" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "ai_token_reservations"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "ai_quota_adjustments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_quota_adjustments" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "ai_quota_adjustments"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
