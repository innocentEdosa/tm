-- Establishes tm_app's table privileges for tna_response_approvers and tna_response_comments,
-- mirroring 0172_lock_team_import_jobs_grants.sql. Tenant-scoped: full CRUD for the app, enforced
-- per-request by RLS (0177), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON tna_response_approvers TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tna_response_comments TO tm_app;
