-- Platform workspace foundation (marketplace authoring reuses the tenant course system).
--
-- A single hidden tenant row — `is_platform_workspace = true` — owns every marketplace course. Super
-- Admins author in it through the same tenant routes a tenant admin uses (mounted under a platform
-- prefix, see platform-workspace/), so no RLS rule is loosened: the workspace is simply one more tenant.
ALTER TABLE "tenants" ADD COLUMN "is_platform_workspace" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_single_platform_workspace_idx" ON "tenants" ((1)) WHERE "is_platform_workspace";--> statement-breakpoint

-- One stand-in user per Super Admin inside the workspace: gives every course a real created-by, and
-- lets the shared route code (which expects a tenant user) run unchanged. These users never sign in.
ALTER TABLE "users" ADD COLUMN "platform_super_admin_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_platform_super_admin_id_super_admins_id_fk" FOREIGN KEY ("platform_super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_platform_super_admin_id_unique" ON "users" ("platform_super_admin_id") WHERE "platform_super_admin_id" IS NOT NULL;--> statement-breakpoint

-- Marketplace-only facts about a workspace course. `version` drives the tenant-facing "update
-- available" indicator; `dirty` is set by the triggers below on any write to the course, its modules,
-- items or files, and cleared when the change is published (version bump + tenant notification).
CREATE TABLE "platform_course_meta" (
	"course_id" uuid PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"dirty" boolean DEFAULT false NOT NULL,
	"created_by_super_admin_id" uuid,
	"updated_by_super_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "platform_course_meta" ADD CONSTRAINT "platform_course_meta_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_course_meta" ADD CONSTRAINT "platform_course_meta_created_by_super_admin_id_super_admins_id_fk" FOREIGN KEY ("created_by_super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_course_meta" ADD CONSTRAINT "platform_course_meta_updated_by_super_admin_id_super_admins_id_fk" FOREIGN KEY ("updated_by_super_admin_id") REFERENCES "public"."super_admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_course_meta_dirty_idx" ON "platform_course_meta" ("dirty") WHERE "dirty";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "platform_course_meta" TO tm_app;--> statement-breakpoint

-- Change tracking. Runs as the invoking user, so the `tenants` lookup is tenant-isolated like any other
-- read; for every tenant except the workspace it finds nothing and does nothing.
CREATE FUNCTION platform_mark_course_dirty(p_tenant_id uuid, p_course_id uuid) RETURNS void AS $$
BEGIN
  IF p_course_id IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = p_tenant_id AND is_platform_workspace) THEN RETURN; END IF;
  INSERT INTO platform_course_meta (course_id, dirty) VALUES (p_course_id, true)
  ON CONFLICT (course_id) DO UPDATE SET dirty = true, updated_at = now();
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE FUNCTION platform_courses_dirty_trigger() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  PERFORM platform_mark_course_dirty(NEW.tenant_id, NEW.id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE FUNCTION platform_course_children_dirty_trigger() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM platform_mark_course_dirty(OLD.tenant_id, OLD.course_id);
    RETURN OLD;
  END IF;
  PERFORM platform_mark_course_dirty(NEW.tenant_id, NEW.course_id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE FUNCTION platform_file_attachments_dirty_trigger() RETURNS trigger AS $$
DECLARE
  r file_attachments%ROWTYPE;
  v_course_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  IF r.entity_type = 'course' THEN
    v_course_id := r.entity_id;
  ELSIF r.entity_type IN ('content_item', 'content_item_image') THEN
    SELECT course_id INTO v_course_id FROM content_items WHERE id = r.entity_id;
  END IF;
  PERFORM platform_mark_course_dirty(r.tenant_id, v_course_id);
  RETURN r;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE TRIGGER platform_courses_dirty AFTER INSERT OR UPDATE ON "courses"
  FOR EACH ROW EXECUTE FUNCTION platform_courses_dirty_trigger();--> statement-breakpoint
CREATE TRIGGER platform_course_modules_dirty AFTER INSERT OR UPDATE OR DELETE ON "course_modules"
  FOR EACH ROW EXECUTE FUNCTION platform_course_children_dirty_trigger();--> statement-breakpoint
CREATE TRIGGER platform_content_items_dirty AFTER INSERT OR UPDATE OR DELETE ON "content_items"
  FOR EACH ROW EXECUTE FUNCTION platform_course_children_dirty_trigger();--> statement-breakpoint
CREATE TRIGGER platform_file_attachments_dirty AFTER INSERT OR UPDATE OR DELETE ON "file_attachments"
  FOR EACH ROW EXECUTE FUNCTION platform_file_attachments_dirty_trigger();
