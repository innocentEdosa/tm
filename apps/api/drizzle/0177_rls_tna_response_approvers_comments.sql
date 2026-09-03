-- RLS for tna_response_approvers and tna_response_comments (0176), mirroring
-- 0171_rls_team_import_jobs.sql's own convention. Standard single tenant_isolation policy — every
-- row in either table always belongs to exactly one tenant, never a global/shared row.
ALTER TABLE "tna_response_approvers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tna_response_approvers" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tna_response_approvers"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "tna_response_comments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tna_response_comments" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tna_response_comments"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
