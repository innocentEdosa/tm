-- Establishes tm_app's table privileges for the AI Usage Foundation's 6 tables, mirroring
-- 0122_lock_ai_foundation_grants.sql. The 5 tenant-scoped tables get full CRUD, enforced
-- per-request by RLS (0212/0213), not by table-level grants. ai_model_pricing is platform-global
-- (no RLS) but still needs the same grants to be readable/writable at all.
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_ai_configs TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_usage_periods TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_token_reservations TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_model_pricing TO tm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_quota_adjustments TO tm_app;
