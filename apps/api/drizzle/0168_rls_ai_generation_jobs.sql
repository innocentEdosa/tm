-- RLS for ai_generation_jobs (0167), mirroring 0121_rls_ai_foundation.sql's own three tables
-- exactly — every row always belongs to exactly one tenant, no platform-level/shared row shape.
ALTER TABLE "ai_generation_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_generation_jobs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "ai_generation_jobs"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
