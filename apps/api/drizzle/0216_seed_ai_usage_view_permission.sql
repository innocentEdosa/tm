-- AI Usage Foundation (tenant Settings): introduces the one permission the new read-only
-- Settings -> AI Usage page depends on — no `.manage` variant, since tenant admins cannot edit
-- their own tenant's AI quota (no entitlement system exists yet to delegate that to them; today
-- only a platform admin can change it, in a future phase). Mirrors
-- 0130_seed_business_objective_permissions.sql's structure exactly.
INSERT INTO "permissions" ("key", "display_name", "description", "category") VALUES
  ('ai_usage.view', 'View AI Usage', 'View the tenant''s AI token usage, allowance, and consumption breakdown.', 'settings');

-- ai_usage.view -> hr_admin template (mirrors its existing org-wide access to every other
-- settings/admin module, e.g. team.view.all, business_objective.manage).
INSERT INTO "role_template_permissions" ("role_template_id", "permission_id")
SELECT rt.id, p.id
FROM "role_templates" rt
CROSS JOIN "permissions" p
WHERE rt.key = 'hr_admin' AND p.key = 'ai_usage.view';

-- Backfills onto every already-live tenant role sourced from hr_admin (by source_template_id where
-- present, or by exact role name — the same combined, from-the-start approach prior permission
-- seeds use), gated on not already holding the permission (idempotent).
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r.id, p.id
FROM "roles" r
CROSS JOIN "permissions" p
WHERE p.key = 'ai_usage.view'
  AND (r.name = 'HR/L&D Admin' OR r.source_template_id IN (SELECT id FROM "role_templates" WHERE key = 'hr_admin'))
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp.role_id = r.id AND rp.permission_id = p.id
  );
