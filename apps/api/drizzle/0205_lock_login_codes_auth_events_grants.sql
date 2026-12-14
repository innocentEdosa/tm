-- tm_app privileges for the phone / verification-code login tables, mirroring
-- 0187_lock_login_handoff_tokens_grants.sql. Tenant-scoped, enforced per-request by RLS (0204).
-- auth_events is an audit trail: the app may append and read it, never rewrite or delete it.
GRANT SELECT, INSERT, UPDATE, DELETE ON login_codes TO tm_app;
GRANT SELECT, INSERT ON auth_events TO tm_app;
