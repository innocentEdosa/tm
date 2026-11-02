-- RLS for training_need_approvers and training_need_comments (0188), mirroring
-- 0177_rls_tna_response_approvers_comments.sql. Standard single tenant_isolation policy.
ALTER TABLE "training_need_approvers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "training_need_approvers" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "training_need_approvers"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "training_need_comments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "training_need_comments" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "training_need_comments"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
