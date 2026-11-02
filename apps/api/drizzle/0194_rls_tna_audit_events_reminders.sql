-- RLS for tna_audit_events and tna_reminders (0193), mirroring 0177_rls_tna_response_approvers_comments.sql.
ALTER TABLE "tna_audit_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tna_audit_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tna_audit_events"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "tna_reminders" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tna_reminders" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tna_reminders"
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
