import { pgTable, uuid, text, integer, jsonb, timestamp, index, check, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { courses } from "./courses";
import { users } from "./users";
import { platformCourseModules, platformCourseContentItems } from "./platform-courses";
import { businessObjectives } from "./business-objectives";

/**
 * A tenant-scoped, ordered section within exactly one course (data-model.md `course_modules`).
 * `position` is server-computed only — append-on-create, full-rewrite-on-reorder (research.md §4);
 * never accepted as client input. Deleting a module cascades to delete its content items (see
 * `contentItems.moduleId`, research.md §5).
 */
export const courseModules = pgTable(
  "course_modules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    courseId: uuid("course_id")
      .notNull()
      .references((): AnyPgColumn => courses.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    description: text("description"),
    position: integer("position").notNull(),
    /** Independent of the parent course's own draft/active/archived status — a module can be
     * draft/published while its course is still active, matching the course-editor UI's per-module
     * publish toggle. `archived` (Course Organization AI Phase 1) mirrors the course-level status's
     * own draft/active/archived pattern — non-destructive, freely reversible, never a delete. */
    status: text("status").notNull().default("draft"),
    // Course Marketplace Updates (spec 032) — set at clone time and re-set on every "apply update"
    // for a module that originated from a platform course; NULL for a tenant-authored module. Lets
    // applyPlatformCourseUpdateToTenant match this row to its platform counterpart across edits
    // (research.md §4) instead of matching by title/position, which can both change.
    sourcePlatformCourseModuleId: uuid("source_platform_course_module_id").references(
      (): AnyPgColumn => platformCourseModules.id,
      { onDelete: "set null" },
    ),
    createdByUserId: uuid("created_by_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    updatedByUserId: uuid("updated_by_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("course_modules_tenant_id_course_id_idx").on(table.tenantId, table.courseId),
    index("course_modules_source_platform_course_module_id_idx").on(table.sourcePlatformCourseModuleId),
    check("course_modules_status_check", sql`${table.status} in ('draft', 'published', 'archived')`),
  ],
);

/**
 * A tenant-scoped, ordered, polymorphic unit of curriculum content within at most one module
 * (data-model.md `content_items`). `courseId` is denormalized from the owning module at creation and
 * never changes (research.md §1 — FR-008 only allows moving between modules of the *same* course).
 * `type` is immutable once set (enforced in the route handler, not the database) and determines the
 * required shape of `payload` (research.md §3, validated in `content-item-payload-validation.ts`).
 * `moduleId` is nullable — a standalone (module-less) lesson lives directly at the course's top
 * level, ordered via `courses.outlineOrder` rather than a module's own `position` sequence.
 *
 * Standalone Assessments — `courseId` is ALSO nullable (loosened from its original NOT NULL): a
 * `type: "test"` item with `courseId IS NULL` (and therefore `moduleId IS NULL` too, since a module
 * always belongs to a course) is a standalone assessment, created directly via `POST
 * /tenant/assessments` rather than under a course's curriculum. Every other type is still always
 * created with a real `courseId` — standalone is a `test`-only concept, enforced in the application
 * layer (`assessments/tenant-assessment-routes.ts`), the same "shape depends on type" precedent this
 * table already applies to `payload`. Its own `position`/`status`/`payload`/`businessObjectiveId`
 * columns are unaffected either way, which is what makes reusing this single table for both contexts
 * possible without a parallel schema: a standalone item just never participates in a course's
 * `outlineOrder` or module `position` sequence (`position` is written as `0` and otherwise ignored).
 */
export const contentItems = pgTable(
  "content_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    courseId: uuid("course_id").references((): AnyPgColumn => courses.id, { onDelete: "restrict" }),
    moduleId: uuid("module_id").references((): AnyPgColumn => courseModules.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    position: integer("position").notNull(),
    payload: jsonb("payload").notNull().default({}),
    /** Independent of the parent course's own status — a lesson can be draft/published while its
     * course is active, matching the course-editor UI's per-lesson publish toggle. `archived`
     * (Course Organization AI Phase 1) mirrors the course-level status's own draft/active/archived
     * pattern — non-destructive, freely reversible, never a delete. */
    status: text("status").notNull().default("draft"),
    // Course Marketplace Updates (spec 032) — same purpose as course_modules'
    // sourcePlatformCourseModuleId above, one level down. This is the column that makes "keep
    // progress, update content" possible: learner_content_progress.content_item_id has no FK by
    // design (learner-content-progress.ts), so as long as a content item that persists across a
    // platform edit keeps this same tenant-side row id, existing progress rows keep resolving with
    // zero extra work (research.md §4).
    sourcePlatformCourseContentItemId: uuid("source_platform_course_content_item_id").references(
      (): AnyPgColumn => platformCourseContentItems.id,
      { onDelete: "set null" },
    ),
    /** Quiz & Assessment Module — an optional link from a `type: "test"` content item to a single
     * Business Objective (Strategy nav), for reporting/organization only (`business_objectives.ts`).
     * Nullable and meaningful only for `test` items (enforced in the application layer, matching this
     * table's own "payload shape depends on type" precedent — see `content-item-payload-validation.ts`);
     * every other type simply never sets it. `onDelete: "set null"` mirrors
     * `sourcePlatformCourseContentItemId` immediately above — deleting an objective un-links its
     * quizzes rather than blocking the delete or destroying quiz content. One objective can have many
     * linked quizzes; a quiz has at most one objective (the simplest shape consistent with every other
     * optional single-owner reference in this schema, e.g. `courses.categoryId`). */
    businessObjectiveId: uuid("business_objective_id").references((): AnyPgColumn => businessObjectives.id, {
      onDelete: "set null",
    }),
    createdByUserId: uuid("created_by_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    updatedByUserId: uuid("updated_by_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("content_items_tenant_id_course_id_idx").on(table.tenantId, table.courseId),
    index("content_items_tenant_id_module_id_idx").on(table.tenantId, table.moduleId),
    index("content_items_source_platform_course_content_item_id_idx").on(table.sourcePlatformCourseContentItemId),
    index("content_items_business_objective_id_idx").on(table.businessObjectiveId),
    check(
      "content_items_type_check",
      sql`${table.type} in ('video', 'article', 'live_class', 'test', 'assignment', 'external_import', 'interactive', 'scenario')`,
    ),
    check("content_items_status_check", sql`${table.status} in ('draft', 'published', 'archived')`),
  ],
);
