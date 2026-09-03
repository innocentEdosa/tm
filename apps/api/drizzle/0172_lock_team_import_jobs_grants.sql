-- Establishes tm_app's table privileges for team_import_jobs, mirroring
-- 0169_lock_ai_generation_jobs_grants.sql. Tenant-scoped: full CRUD for the app, enforced per-request
-- by RLS (0171), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON team_import_jobs TO tm_app;
