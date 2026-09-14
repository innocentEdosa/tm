-- Establishes tm_app's table privileges for video_generation_jobs, mirroring
-- 0169_lock_ai_generation_jobs_grants.sql. Tenant-scoped: full CRUD for the app, enforced
-- per-request by RLS (0180), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON video_generation_jobs TO tm_app;
