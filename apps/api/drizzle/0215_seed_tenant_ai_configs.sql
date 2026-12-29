-- AI Usage Foundation migration/backward-compatibility posture: every tenant that already exists
-- gets an explicit, safe config row the moment this migration runs, rather than relying solely on
-- the lazy-create-on-first-call path (apps/api/src/ai/usage/usage-period.ts) to eventually create
-- one. Every existing tenant starts `unlimited: true` + `enforcement_mode: 'tracking_only'` —
-- usage is recorded from here on, but nothing is ever rejected — so no existing tenant is silently
-- cut off by this migration landing. Flipping a tenant to a real allowance/`'enforced'` mode is a
-- deliberate, separate admin action from a future phase, never a side effect of this migration.
-- `ON CONFLICT DO NOTHING` makes this safe to run against a tenant that (somehow) already has a
-- config row.
INSERT INTO "tenant_ai_configs" ("tenant_id", "enabled", "enforcement_mode", "unlimited", "token_allowance")
SELECT "id", true, 'tracking_only', true, NULL
FROM "tenants"
ON CONFLICT ("tenant_id") DO NOTHING;
