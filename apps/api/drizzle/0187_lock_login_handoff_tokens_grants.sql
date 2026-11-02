-- Establishes tm_app's table privileges for login_handoff_tokens, mirroring
-- 0181_lock_video_generation_jobs_grants.sql. Tenant-scoped: full CRUD for the app, enforced
-- per-request by RLS (0186), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON login_handoff_tokens TO tm_app;
