-- Same "resolve tenant first, standard tenant_isolation policy, no narrow allowance" shape as
-- login_handoff_tokens (0186) — tenant_id is always independently resolved from the subdomain before
-- either table is touched.
ALTER TABLE "login_codes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "login_codes" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "login_codes"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "auth_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "auth_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "auth_events"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
