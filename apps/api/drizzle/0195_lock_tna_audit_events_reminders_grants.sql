-- tm_app privileges for the TNA audit log and reminder ledger (mirrors 0178). The audit log is
-- append-only by design: the app may read and insert, never update or delete rows.
GRANT SELECT, INSERT ON tna_audit_events TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tna_reminders TO tm_app;
