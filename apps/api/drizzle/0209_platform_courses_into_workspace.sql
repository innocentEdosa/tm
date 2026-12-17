-- Move existing marketplace courses into the Platform workspace (same ids, so every tenant clone's
-- `marketplace_selections` link and `source_platform_course_*` reference keeps pointing at the same course),
-- then repoint those three foreign keys from the legacy `platform_*` tables to the ordinary course tables.
-- Attachment rows whose course/item no longer exists (the table has no FK) are skipped.
-- The legacy tables are left in place, untouched, as a rollback safety net; nothing reads them any more.
DO $$
DECLARE
  ws uuid;
  n_src_courses int;
  n_src_modules int;
  n_src_items int;
  n_src_files int;
  n_dst int;
BEGIN
  SELECT count(*) INTO n_src_courses FROM platform_courses;
  SELECT count(*) INTO n_src_modules FROM platform_course_modules;
  SELECT count(*) INTO n_src_items FROM platform_course_content_items;
  SELECT count(*) INTO n_src_files FROM platform_file_attachments WHERE status = 'ready'
      AND ((entity_type = 'platform_course' AND entity_id IN (SELECT id FROM platform_courses))
        OR (entity_type = 'platform_content_item' AND entity_id IN (SELECT id FROM platform_course_content_items)));

  IF n_src_courses > 0 THEN
    -- Migrations may run as a role that RLS still applies to (FORCE ROW LEVEL SECURITY); pin the
    -- transaction to the workspace for the duration, then reset.
    SELECT id INTO ws FROM tenants WHERE is_platform_workspace;
    IF ws IS NULL THEN
      ws := gen_random_uuid();
      PERFORM set_config('app.tenant_id', ws::text, true);
      INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email, status, is_platform_workspace)
      VALUES (ws, 'Platform workspace', 'platform-workspace', 'Platform', 'platform@localhost', 'active', true);
    END IF;
    PERFORM set_config('app.tenant_id', ws::text, true);

    -- One stand-in user per Super Admin that authored anything (roles are seeded by the app on first use).
    INSERT INTO users (tenant_id, full_name, email, platform_super_admin_id, must_change_password)
    SELECT ws, sa.name, sa.email, sa.id, false
    FROM super_admins sa
    WHERE sa.id IN (
      SELECT created_by_super_admin_id FROM platform_courses
      UNION SELECT updated_by_super_admin_id FROM platform_courses
      UNION SELECT created_by_super_admin_id FROM platform_course_modules
      UNION SELECT created_by_super_admin_id FROM platform_course_content_items
    )
    ON CONFLICT DO NOTHING;

    INSERT INTO course_categories (tenant_id, name)
    SELECT DISTINCT ON (lower(category_name)) ws, category_name FROM platform_courses
    ORDER BY lower(category_name), category_name
    ON CONFLICT DO NOTHING;

    INSERT INTO courses (id, tenant_id, title, description, category_id, delivery_mode, duration_value, duration_unit,
                         provider, cost, learning_objectives, requirements, status, created_by_user_id, updated_by_user_id,
                         created_at, updated_at)
    SELECT pc.id, ws, pc.title, pc.description, cc.id, pc.delivery_mode, pc.duration_value, pc.duration_unit,
           pc.provider, pc.cost, pc.learning_objectives, pc.requirements, pc.status,
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pc.created_by_super_admin_id),
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pc.updated_by_super_admin_id),
           pc.created_at, pc.updated_at
    FROM platform_courses pc
    JOIN course_categories cc ON cc.tenant_id = ws AND lower(cc.name) = lower(pc.category_name);

    -- Published modules/items only when the course itself was live, so a draft course stays a draft.
    INSERT INTO course_modules (id, tenant_id, course_id, title, description, position, status, created_by_user_id, updated_by_user_id, created_at, updated_at)
    SELECT pm.id, ws, pm.platform_course_id, pm.title, pm.description, pm.position,
           CASE WHEN pc.status = 'active' THEN 'published' ELSE 'draft' END,
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pm.created_by_super_admin_id),
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pm.updated_by_super_admin_id),
           pm.created_at, pm.updated_at
    FROM platform_course_modules pm JOIN platform_courses pc ON pc.id = pm.platform_course_id;

    INSERT INTO content_items (id, tenant_id, course_id, module_id, type, title, description, position, payload, status,
                               created_by_user_id, updated_by_user_id, created_at, updated_at)
    SELECT pi.id, ws, pi.platform_course_id, pi.platform_course_module_id, pi.type, pi.title, pi.description, pi.position, pi.payload,
           CASE WHEN pc.status = 'active' THEN 'published' ELSE 'draft' END,
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pi.created_by_super_admin_id),
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pi.updated_by_super_admin_id),
           pi.created_at, pi.updated_at
    FROM platform_course_content_items pi JOIN platform_courses pc ON pc.id = pi.platform_course_id;

    UPDATE courses c SET outline_order = COALESCE((
      SELECT array_agg(m.id::text ORDER BY m.position, m.created_at) FROM course_modules m WHERE m.course_id = c.id
    ), ARRAY[]::text[])
    WHERE c.tenant_id = ws;

    INSERT INTO file_attachments (id, tenant_id, entity_type, entity_id, kind, file_name, content_type, size_bytes, storage_key, url,
                                  status, created_by_user_id, created_at, updated_at)
    SELECT pf.id, ws, CASE pf.entity_type WHEN 'platform_course' THEN 'course' ELSE 'content_item' END, pf.entity_id, pf.kind,
           pf.file_name, pf.content_type, pf.size_bytes, pf.storage_key, pf.url, pf.status,
           (SELECT u.id FROM users u WHERE u.tenant_id = ws AND u.platform_super_admin_id = pf.created_by_super_admin_id),
           pf.created_at, pf.updated_at
    FROM platform_file_attachments pf
    WHERE pf.status = 'ready'
      AND ((pf.entity_type = 'platform_course' AND pf.entity_id IN (SELECT id FROM platform_courses))
        OR (pf.entity_type = 'platform_content_item' AND pf.entity_id IN (SELECT id FROM platform_course_content_items)));

    -- The triggers from 0208 marked every copied course dirty; set the real version and clear the flag.
    INSERT INTO platform_course_meta (course_id, version, dirty, created_by_super_admin_id, updated_by_super_admin_id, created_at, updated_at)
    SELECT pc.id, pc.version, false, pc.created_by_super_admin_id, pc.updated_by_super_admin_id, pc.created_at, pc.updated_at
    FROM platform_courses pc
    ON CONFLICT (course_id) DO UPDATE SET version = EXCLUDED.version, dirty = false,
      created_by_super_admin_id = EXCLUDED.created_by_super_admin_id, updated_by_super_admin_id = EXCLUDED.updated_by_super_admin_id,
      created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at;

    -- Row-count checks: abort the whole migration rather than leave a half-moved catalog.
    SELECT count(*) INTO n_dst FROM courses WHERE tenant_id = ws AND id IN (SELECT id FROM platform_courses);
    IF n_dst <> n_src_courses THEN RAISE EXCEPTION 'platform course copy mismatch: % of %', n_dst, n_src_courses; END IF;
    SELECT count(*) INTO n_dst FROM course_modules WHERE tenant_id = ws AND id IN (SELECT id FROM platform_course_modules);
    IF n_dst <> n_src_modules THEN RAISE EXCEPTION 'platform module copy mismatch: % of %', n_dst, n_src_modules; END IF;
    SELECT count(*) INTO n_dst FROM content_items WHERE tenant_id = ws AND id IN (SELECT id FROM platform_course_content_items);
    IF n_dst <> n_src_items THEN RAISE EXCEPTION 'platform content item copy mismatch: % of %', n_dst, n_src_items; END IF;
    SELECT count(*) INTO n_dst FROM file_attachments WHERE tenant_id = ws AND id IN (SELECT id FROM platform_file_attachments WHERE status = 'ready'
      AND ((entity_type = 'platform_course' AND entity_id IN (SELECT id FROM platform_courses))
        OR (entity_type = 'platform_content_item' AND entity_id IN (SELECT id FROM platform_course_content_items))));
    IF n_dst <> n_src_files THEN RAISE EXCEPTION 'platform file copy mismatch: % of %', n_dst, n_src_files; END IF;

    PERFORM set_config('app.tenant_id', '', true);
  END IF;
END $$;--> statement-breakpoint

ALTER TABLE "marketplace_selections" DROP CONSTRAINT IF EXISTS "marketplace_selections_platform_course_id_platform_courses_id_fk";--> statement-breakpoint
ALTER TABLE "marketplace_selections" ADD CONSTRAINT "marketplace_selections_platform_course_id_courses_id_fk" FOREIGN KEY ("platform_course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "course_modules" DROP CONSTRAINT IF EXISTS "course_modules_source_platform_course_module_id_platform_course_modules_id_fk";--> statement-breakpoint
ALTER TABLE "course_modules" ADD CONSTRAINT "course_modules_source_platform_course_module_id_course_modules_id_fk" FOREIGN KEY ("source_platform_course_module_id") REFERENCES "public"."course_modules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" DROP CONSTRAINT IF EXISTS "content_items_source_platform_course_content_item_id_platform_course_content_items_id_fk";--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_source_platform_course_content_item_id_content_items_id_fk" FOREIGN KEY ("source_platform_course_content_item_id") REFERENCES "public"."content_items"("id") ON DELETE set null ON UPDATE no action;
