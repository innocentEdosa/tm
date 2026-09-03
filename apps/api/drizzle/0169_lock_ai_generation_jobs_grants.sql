-- Establishes tm_app's table privileges for ai_generation_jobs, mirroring
-- 0122_lock_ai_foundation_grants.sql. Tenant-scoped: full CRUD for the app, enforced per-request
-- by RLS (0168), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_generation_jobs TO tm_app;
