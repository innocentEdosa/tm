-- Super Admin Bulk Member Import (tenant console) — additive permissive policy, identical shape to
-- the existing super_admin_full_access policies (0059_super_admin_full_access_departments.sql et
-- al.). The existing tenant_isolation policy (0171_rls_team_import_jobs.sql) is left completely
-- unedited, so no ordinary tenant-scoped connection gains any new access; only a verified Super Admin
-- session (app.is_super_admin set by super-admin-context.ts) does. The Super Admin Tenant Console's
-- new bulk-import routes (super-admin-tenant-console/bulk-import-tenant-members.ts) read/write this
-- table through request.superAdminDb to exercise this policy, always with an explicit tenant_id
-- filter supplied by the route's own :id param, since this connection's app.tenant_id is pinned to
-- the nil UUID, not the target tenant — same posture as every other super-admin-tenant-console route.
CREATE POLICY "super_admin_full_access" ON "team_import_jobs"
  USING (current_setting('app.is_super_admin', true) = 'true')
  WITH CHECK (current_setting('app.is_super_admin', true) = 'true');
