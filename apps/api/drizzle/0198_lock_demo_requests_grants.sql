-- Establishes tm_app's table privileges for demo_requests. No RLS (platform-level, no tenant_id
-- column, submitted before any tenant exists) — isolation here is enforced at the route level: the
-- only route touching this table (POST /demo-requests) is intentionally public and insert-only,
-- there is no read/list/update/delete route for it yet.

-- INSERT for the public submission. No SELECT/UPDATE/DELETE grant — nothing in the running server
-- reads this table back; an admin who needs to review submissions queries it directly as a DB
-- operator (DATABASE_URL role), not through tm_app.
GRANT INSERT ON demo_requests TO tm_app;
