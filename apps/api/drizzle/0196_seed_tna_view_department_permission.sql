-- `tna.view.own_department` (deliberately not `tna.view.department`: that was the retired pre-rename key of
-- Training Request's own permission, see 0064): a department-scoped, read-only view of TNA responses — a manager sees (and can
-- comment on) responses from their own department and its sub-departments only, never the whole
-- organization's (that stays `tna.view` / `tna.manage`). Granted to the `manager` role template and
-- backfilled onto live tenants' manager-sourced roles; `hr_admin` already has the org-wide pair.
INSERT INTO "permissions" ("key", "display_name", "description", "category") VALUES
  ('tna.view.own_department', 'View Department Training Needs Analysis', 'View Training Needs Analysis responses from your own department and its sub-departments.', 'learning');

INSERT INTO "role_template_permissions" ("role_template_id", "permission_id")
SELECT rt.id, p.id
FROM "role_templates" rt
CROSS JOIN "permissions" p
WHERE rt.key = 'manager' AND p.key = 'tna.view.own_department';

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r.id, p.id
FROM "roles" r
CROSS JOIN "permissions" p
WHERE p.key = 'tna.view.own_department'
  AND r.source_template_id IN (SELECT id FROM "role_templates" WHERE key = 'manager')
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp.role_id = r.id AND rp.permission_id = p.id
  );
