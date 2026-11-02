-- Same "resolve tenant first, standard tenant_isolation policy, no narrow allowance" shape as
-- password_reset_tokens/user_sessions (0020_rls_tenant_auth.sql) — tenant_id is always
-- independently resolved from the subdomain before this table is touched.
ALTER TABLE "login_handoff_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "login_handoff_tokens" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "login_handoff_tokens"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
