-- RLS for team_import_jobs (0170), mirroring 0168_rls_ai_generation_jobs.sql exactly — every row
-- always belongs to exactly one tenant, no platform-level/shared row shape.
ALTER TABLE "team_import_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "team_import_jobs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "team_import_jobs"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
