-- Super Admin cross-tenant read for the AI Usage Foundation's tenant-scoped tables — additive
-- permissive policy, identical shape to the existing super_admin_full_access policies (e.g.
-- 0192_super_admin_full_access_team_import_jobs.sql). The tenant_isolation policy from 0212 is left
-- completely unedited, so no ordinary tenant-scoped connection gains any new access; only a
-- verified Super Admin session (app.is_super_admin set by platform-auth/super-admin-context.ts)
-- does. This is how the future platform-wide AI usage aggregate view reads cross-tenant via
-- request.superAdminDb, each route supplying its own tenant filter (or none, for a true aggregate)
-- rather than looping withTenantConnection per tenant.
CREATE POLICY "super_admin_full_access" ON "tenant_ai_configs"
  USING (current_setting('app.is_super_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_super_admin', true) = 'true');

CREATE POLICY "super_admin_full_access" ON "ai_usage_periods"
  USING (current_setting('app.is_super_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_super_admin', true) = 'true');

CREATE POLICY "super_admin_full_access" ON "ai_token_reservations"
  USING (current_setting('app.is_super_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_super_admin', true) = 'true');

CREATE POLICY "super_admin_full_access" ON "ai_quota_adjustments"
  USING (current_setting('app.is_super_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_super_admin', true) = 'true');
