-- RLS + grants for ai_course_drafts / ai_course_draft_lessons (0200), mirroring
-- 0168_rls_ai_generation_jobs.sql and 0169_lock_ai_generation_jobs_grants.sql: every row belongs to
-- exactly one tenant, full CRUD for the app role, scoped per request by RLS.
ALTER TABLE "ai_course_drafts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_course_drafts" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "ai_course_drafts"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "ai_course_draft_lessons" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_course_draft_lessons" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "ai_course_draft_lessons"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON ai_course_drafts TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_course_draft_lessons TO tm_app;
