-- Establishes tm_app's table privileges for quiz_attempts, mirroring
-- 0100_lock_course_assignments_grants.sql. Fully tenant-owned — full CRUD for the app, enforced
-- per-request by RLS (0164), not by table-level grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON quiz_attempts TO tm_app;
