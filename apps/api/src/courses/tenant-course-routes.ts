import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requirePermission, userHasAnyPermission } from "../permissions/require-permission";
import { courses } from "../db/schema/courses";
import { courseCategories } from "../db/schema/course-categories";
import { courseModules, contentItems } from "../db/schema/course-content";
import { courseAuthors } from "../db/schema/course-authors";
import { courseReviews } from "../db/schema/course-reviews";
import { fileAttachments } from "../db/schema/file-attachments";
import { users } from "../db/schema/users";
import { marketplaceSelections, platformCourseMeta } from "../db/schema/platform-courses";
import { deleteAllAttachmentsForEntity } from "../attachments/tenant-attachment-routes";
import * as storage from "../storage/storage";
import { CourseService, type CourseServiceError, type DeliveryMode, type DurationUnit, type CourseStatus } from "./course-service";

/** Maps a `CourseService` failure to the exact same status code/message every route here already
 * used before the Phase 3 (AI Foundation) extraction — behavior-preserving, not a new contract.
 * Exported so `course-content/tenant-course-content-routes.ts` shares this instead of a second copy. */
export function sendCourseServiceError(reply: import("fastify").FastifyReply, error: CourseServiceError) {
  const statusCode = error.code === "not_found" ? 404 : error.code === "missing_required" ? 400 : 422;
  return reply.code(statusCode).send({ success: false, message: error.message });
}

const DEFAULT_PAGE_SIZE = 20;

type CourseRow = typeof courses.$inferSelect;

/** Course Assignment Settings' visibility gate — a course is visible to a caller who lacks
 * `course.manage` (i.e. a learner, not a course admin) when it has no assignment rows at all
 * (never configured, or created before this feature — treated the same as an explicit "Everyone"
 * row for backward compatibility), an explicit `assignee_type = 'all'` row, a `'user'` row naming
 * them directly, a `'department'` row naming their own department, or a `'role'` row naming any
 * role they hold. Callers with `course.manage` never have this condition applied at all — course
 * admins always see every course regardless of who it's assigned to.
 *
 * Each of those matching rows also has to have *started* — `ca.deadline` (the physical column
 * backing `startsAt`) unset or `<= CURRENT_DATE` — for that path to count; a path whose access
 * hasn't started yet contributes nothing, matching "Access starts" actually gating access rather
 * than just being a display label. A caller reachable through more than one path (e.g. their
 * department *and* an individual assignment) gets in as soon as *any one* of them has started; the
 * others being still in the future doesn't hide the course. The "no assignment rows at all"
 * backward-compat branch is deliberately exempt from this — there's no row to carry a start date. */
export function buildAssignmentVisibilityCondition(userId: string) {
  // A learner only ever sees a PUBLISHED (`active`) course: a draft is work in progress and must not leak to
  // employees through any learner-facing route, whatever its assignments say. Managers (`course.manage`)
  // bypass this whole condition in the editor, so they still see drafts there.
  return sql`${courses.status} = 'active' AND (
    NOT EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.course_id = ${courses.id})
    OR EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.course_id = ${courses.id} AND ca.assignee_type = 'all' AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE))
    OR EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.course_id = ${courses.id} AND ca.assignee_type = 'user' AND ca.user_id = ${userId} AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE))
    OR EXISTS (
      SELECT 1 FROM course_assignments ca
      JOIN users u ON u.id = ${userId}
      WHERE ca.course_id = ${courses.id} AND ca.assignee_type = 'department' AND ca.department_id = u.department_id AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE)
    )
    OR EXISTS (
      SELECT 1 FROM course_assignments ca
      JOIN user_roles ur ON ur.role_id = ca.role_id AND ur.user_id = ${userId}
      WHERE ca.course_id = ${courses.id} AND ca.assignee_type = 'role' AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE)
    )
  )`;
}

/** `?asLearner=true` — appended by every learner-facing frontend fetch (My Courses, the course
 * player, its curriculum/reviews tabs) to say "evaluate visibility as a learner, not as whatever
 * permissions this caller happens to also hold." The Course Management editor (course settings,
 * curriculum authoring, reviews moderation) never sends it, so `course.manage` keeps working there
 * exactly as before. */
export function wantsLearnerView(query: { asLearner?: string } | undefined): boolean {
  return query?.asLearner === "true";
}

/** Every learner-facing course-detail route (curriculum, authors, progress, reviews — all now open
 * to any authenticated tenant user, not just `course.view`/`course.manage` holders per "My Learning
 * accessible by everyone") needs this same "can this caller actually see this course" check that
 * `GET /tenant/courses/:courseId` already applies — `course.manage` bypasses it *unless* `asLearner`
 * is set, in which case the caller sees exactly what a learner would even if they also happen to hold
 * `course.manage` (an admin managing a course still needs to see it unconditionally in Course
 * Settings; that same admin browsing "My Courses" or the course player should not). Everyone else
 * only sees a course per `buildAssignmentVisibilityCondition` regardless of this flag. */
export async function isCourseVisibleToCaller(tenantDb: Db, userId: string, courseId: string, opts?: { asLearner?: boolean }): Promise<boolean> {
  const canManage = !opts?.asLearner && (await userHasAnyPermission(tenantDb, userId, ["course.manage"]));
  if (canManage) return true;
  const [visible] = await tenantDb
    .select({ id: courses.id })
    .from(courses)
    .where(and(eq(courses.id, courseId), buildAssignmentVisibilityCondition(userId)));
  return !!visible;
}

export interface ResolvedCallerDates {
  startsAt: string | null;
  completionDeadline: string | null;
}

/**
 * Course Assignment Deadlines follow-up — resolves each course's `startsAt`/`completionDeadline`
 * *for this specific caller*, never a course-level property (a course has no single date of its own;
 * each assignment path to it can carry its own pair, see `course-assignments.ts`'s own doc comment).
 * A caller can be reachable through more than one assignment row at once — their department's row
 * *and* their role's row, say, each independently dated — so this applies the same "which paths
 * actually reach this caller" logic as `buildAssignmentVisibilityCondition` above, but instead of a
 * boolean, takes `MIN(...)` of each date column across every matching row, independently. Precedence:
 * **the earliest non-null value among every applicable path wins, for each of the two dates
 * separately** — not "most specific type wins" (there's no existing precedent for that in this
 * codebase, and picking the earliest is the safer default: a learner should never be shown a later
 * date than the strictest one that actually applies to them). A path with a given date unset
 * contributes nothing to that column's `MIN` (excluded via `IS NOT NULL`, not treated as an
 * unbeatable "unset"). Returns a Map; a course with neither date resolved is simply absent from it.
 */
export async function resolveDeadlinesForCaller(tenantDb: Db, userId: string, courseIds: string[]): Promise<Map<string, ResolvedCallerDates>> {
  if (courseIds.length === 0) return new Map();
  // `sql.join` builds a real `($1, $2, ...)` tuple for the `IN` below — a bare `${courseIds}`
  // interpolation of a JS array does NOT become a Postgres array literal usable with `= ANY(...)`
  // (confirmed the hard way: it substitutes as a single scalar param, which `ANY()` then tries and
  // fails to parse as an array literal itself).
  const courseIdList = sql.join(courseIds.map((id) => sql`${id}`), sql`, `);
  const result = await tenantDb.execute(sql`
    SELECT ca.course_id AS "courseId", MIN(ca.deadline) AS "startsAt", MIN(ca.completion_deadline) AS "completionDeadline"
    FROM course_assignments ca
    WHERE ca.course_id IN (${courseIdList})
      AND (ca.deadline IS NOT NULL OR ca.completion_deadline IS NOT NULL)
      AND (
        ca.assignee_type = 'all'
        OR (ca.assignee_type = 'user' AND ca.user_id = ${userId})
        OR (ca.assignee_type = 'department' AND ca.department_id = (SELECT department_id FROM users WHERE id = ${userId}))
        OR (ca.assignee_type = 'role' AND ca.role_id IN (SELECT role_id FROM user_roles WHERE user_id = ${userId}))
      )
    GROUP BY ca.course_id
  `);
  const map = new Map<string, ResolvedCallerDates>();
  for (const row of result.rows as { courseId: string; startsAt: string | null; completionDeadline: string | null }[]) {
    map.set(row.courseId, { startsAt: row.startsAt, completionDeadline: row.completionDeadline });
  }
  return map;
}

/**
 * Quiz & Assessment Module (admin results roster) — resolves a course's assignment rows into the
 * actual set of tenant users reachable through them, mirroring `buildAssignmentVisibilityCondition`'s
 * own per-path matching (`'all'` / `'user'` / `'department'` / `'role'`, deduplicated) but returning
 * user ids instead of a boolean condition for one specific caller. Deliberately ignores each row's
 * `startsAt`/`completionDeadline` — the results roster is an admin view of "who this quiz was assigned
 * to," not a live "who can currently open it" gate (that's `buildAssignmentVisibilityCondition`'s job,
 * applied separately when a learner actually opens the quiz). A course with zero assignment rows at
 * all resolves to "every tenant user," matching the same backward-compatible default every other
 * assignment-visibility query in this codebase already applies. */
export async function resolveAssignedUserIds(tenantDb: Db, courseId: string): Promise<string[]> {
  const rows = await tenantDb.execute(sql`
    SELECT ca.assignee_type AS "assigneeType", ca.user_id AS "userId", ca.department_id AS "departmentId", ca.role_id AS "roleId"
    FROM course_assignments ca
    WHERE ca.course_id = ${courseId}
  `);
  const assignmentRows = rows.rows as { assigneeType: string; userId: string | null; departmentId: string | null; roleId: string | null }[];

  if (assignmentRows.length === 0 || assignmentRows.some((r) => r.assigneeType === "all")) {
    const all = await tenantDb.execute(sql`SELECT id FROM users`);
    return (all.rows as { id: string }[]).map((r) => r.id);
  }

  const userIds = assignmentRows.filter((r) => r.assigneeType === "user" && r.userId).map((r) => r.userId!);
  const departmentIds = assignmentRows.filter((r) => r.assigneeType === "department" && r.departmentId).map((r) => r.departmentId!);
  const roleIds = assignmentRows.filter((r) => r.assigneeType === "role" && r.roleId).map((r) => r.roleId!);

  const conditions = [
    userIds.length > 0 ? sql`u.id IN (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
    departmentIds.length > 0 ? sql`u.department_id IN (${sql.join(departmentIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
    roleIds.length > 0
      ? sql`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id IN (${sql.join(roleIds.map((id) => sql`${id}`), sql`, `)}))`
      : sql`false`,
  ];
  const result = await tenantDb.execute(sql`SELECT u.id FROM users u WHERE ${sql.join(conditions, sql` OR `)}`);
  return (result.rows as { id: string }[]).map((r) => r.id);
}

/** Standalone Assessments — the exact same resolution as `resolveAssignedUserIds` immediately above,
 * scoped by `content_item_id` instead of `course_id` (see `course_assignments.ts`'s own doc comment).
 * A course-based quiz's audience is still resolved entirely through its course via
 * `resolveAssignedUserIds`; this is only ever called for a `courseId IS NULL` (standalone) item. */
export async function resolveAssignedUserIdsForContentItem(tenantDb: Db, contentItemId: string): Promise<string[]> {
  const rows = await tenantDb.execute(sql`
    SELECT ca.assignee_type AS "assigneeType", ca.user_id AS "userId", ca.department_id AS "departmentId", ca.role_id AS "roleId"
    FROM course_assignments ca
    WHERE ca.content_item_id = ${contentItemId}
  `);
  const assignmentRows = rows.rows as { assigneeType: string; userId: string | null; departmentId: string | null; roleId: string | null }[];

  if (assignmentRows.length === 0 || assignmentRows.some((r) => r.assigneeType === "all")) {
    const all = await tenantDb.execute(sql`SELECT id FROM users`);
    return (all.rows as { id: string }[]).map((r) => r.id);
  }

  const userIds = assignmentRows.filter((r) => r.assigneeType === "user" && r.userId).map((r) => r.userId!);
  const departmentIds = assignmentRows.filter((r) => r.assigneeType === "department" && r.departmentId).map((r) => r.departmentId!);
  const roleIds = assignmentRows.filter((r) => r.assigneeType === "role" && r.roleId).map((r) => r.roleId!);

  const conditions = [
    userIds.length > 0 ? sql`u.id IN (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
    departmentIds.length > 0 ? sql`u.department_id IN (${sql.join(departmentIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
    roleIds.length > 0
      ? sql`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id IN (${sql.join(roleIds.map((id) => sql`${id}`), sql`, `)}))`
      : sql`false`,
  ];
  const result = await tenantDb.execute(sql`SELECT u.id FROM users u WHERE ${sql.join(conditions, sql` OR `)}`);
  return (result.rows as { id: string }[]).map((r) => r.id);
}

/** Standalone Assessments — the content-item-scoped counterpart to `isCourseVisibleToCaller`
 * immediately above, for a `courseId IS NULL` item. Same rules: `course.manage` bypasses entirely;
 * everyone else needs a matching `course_assignments` row scoped by `content_item_id` (or zero rows
 * at all — the same backward-compatible "no assignment configured yet" default). */
export async function isContentItemVisibleToCaller(tenantDb: Db, userId: string, contentItemId: string): Promise<boolean> {
  const canManage = await userHasAnyPermission(tenantDb, userId, ["course.manage"]);
  if (canManage) return true;
  const result = await tenantDb.execute(sql`
    SELECT 1
    WHERE NOT EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.content_item_id = ${contentItemId})
      OR EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.content_item_id = ${contentItemId} AND ca.assignee_type = 'all' AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE))
      OR EXISTS (SELECT 1 FROM course_assignments ca WHERE ca.content_item_id = ${contentItemId} AND ca.assignee_type = 'user' AND ca.user_id = ${userId} AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE))
      OR EXISTS (
        SELECT 1 FROM course_assignments ca
        JOIN users u ON u.id = ${userId}
        WHERE ca.content_item_id = ${contentItemId} AND ca.assignee_type = 'department' AND ca.department_id = u.department_id AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE)
      )
      OR EXISTS (
        SELECT 1 FROM course_assignments ca
        JOIN user_roles ur ON ur.role_id = ca.role_id AND ur.user_id = ${userId}
        WHERE ca.content_item_id = ${contentItemId} AND ca.assignee_type = 'role' AND (ca.deadline IS NULL OR ca.deadline <= CURRENT_DATE)
      )
  `);
  return result.rows.length > 0;
}

interface CourseWriteBody {
  title?: string;
  description?: string | null;
  category?: string;
  deliveryMode?: DeliveryMode;
  duration?: { value?: number; unit?: DurationUnit };
  provider?: string | null;
  cost?: number | null;
  subcategory?: string | null;
  status?: CourseStatus;
}

/** Batch-joins category name and creator/updater full names for a page of course rows — mirrors
 * `tenant-department-routes.ts`'s `userById` Map pattern for manager/assistantManager. Also
 * batch-resolves each course's current image (if any) to a fresh presigned download URL —
 * `file_attachments` rows never store a stable public URL, so this is computed at read time, the
 * same way the SCORM launch route computes `entryPointUrl` server-side. Exported (not just used
 * internally by this plugin's own routes) so the Course Marketplace Updates apply/dismiss routes
 * (tenant-marketplace-routes.ts) can return a course in the exact same shape as `GET
 * /tenant/courses/:courseId` without duplicating this join logic (contracts §apply/§dismiss).
 *
 * `callerUserId`, when given, also resolves each course's `myStartsAt`/`myCompletionDeadline` — the
 * caller's own dates per `resolveDeadlinesForCaller` above, never shared/course-level fields.
 * Optional (both default to `null` on every row) since the marketplace apply/dismiss call sites
 * return a course in an admin-action context, not "a specific learner reading their own assignment"
 * — there's no caller whose personal dates would be meaningful there. */
export async function toResponseRows(tenantDb: Db, rows: CourseRow[], callerUserId?: string) {
    const categoryIds = Array.from(new Set(rows.map((r) => r.categoryId)));
    const categoryRows =
      categoryIds.length > 0
        ? await tenantDb
            .select({ id: courseCategories.id, name: courseCategories.name })
            .from(courseCategories)
            .where(inArray(courseCategories.id, categoryIds))
        : [];
    const categoryById = new Map(categoryRows.map((c) => [c.id, c]));

    const userIds = Array.from(
      new Set(
        rows.flatMap((r) => [r.createdByUserId, r.updatedByUserId]).filter((id): id is string => !!id),
      ),
    );
    const userRows =
      userIds.length > 0
        ? await tenantDb.select({ id: users.id, fullName: users.fullName }).from(users).where(inArray(users.id, userIds))
        : [];
    const userById = new Map(userRows.map((u) => [u.id, u]));

    const courseIds = rows.map((r) => r.id);
    const datesByCourseId = callerUserId ? await resolveDeadlinesForCaller(tenantDb, callerUserId, courseIds) : new Map<string, ResolvedCallerDates>();
    const moduleCountRows =
      courseIds.length > 0
        ? await tenantDb
            .select({ courseId: courseModules.courseId, count: sql<number>`count(*)::int` })
            .from(courseModules)
            .where(inArray(courseModules.courseId, courseIds))
            .groupBy(courseModules.courseId)
        : [];
    const moduleCountByCourseId = new Map(moduleCountRows.map((r) => [r.courseId, r.count]));

    const imageAttachments =
      courseIds.length > 0
        ? await tenantDb
            .select({ entityId: fileAttachments.entityId, kind: fileAttachments.kind, storageKey: fileAttachments.storageKey, url: fileAttachments.url, createdAt: fileAttachments.createdAt })
            .from(fileAttachments)
            .where(and(eq(fileAttachments.entityType, "course"), inArray(fileAttachments.entityId, courseIds), eq(fileAttachments.status, "ready")))
            .orderBy(desc(fileAttachments.createdAt))
        : [];
    // First occurrence per course id wins (rows are already ordered newest-first) — a course only
    // ever has one "current" image (uploading/selecting a new one deletes the prior attachment).
    // AI Image Discovery & Course Asset Management Phase 1: a course image can now be `kind: "link"`
    // (an AI-selected, hotlinked Unsplash URL — see `set_course_image`) as well as the original
    // `kind: "file"` (an uploaded object in R2) — a `link` row's own `url` IS the image URL already,
    // never presigned (there's no R2 object to sign a URL for).
    const latestImageByCourseId = new Map<string, { kind: string; storageKey: string | null; url: string | null }>();
    for (const a of imageAttachments) {
      if (!latestImageByCourseId.has(a.entityId)) {
        latestImageByCourseId.set(a.entityId, { kind: a.kind, storageKey: a.storageKey, url: a.url });
      }
    }
    const imageUrlByCourseId = new Map<string, string>();
    for (const [courseId, image] of latestImageByCourseId) {
      if (image.kind === "link" && image.url) {
        imageUrlByCourseId.set(courseId, image.url);
      }
    }
    const fileImageEntries = Array.from(latestImageByCourseId.entries()).filter(([, image]) => image.kind === "file" && image.storageKey);
    if (fileImageEntries.length > 0 && storage.isStorageConfigured()) {
      await Promise.all(
        fileImageEntries.map(async ([courseId, image]) => {
          imageUrlByCourseId.set(courseId, await storage.createPresignedDownloadUrl(image.storageKey!));
        }),
      );
    }

    // Course Marketplace Updates (spec 032) — "update available" for a course cloned from the
    // marketplace, per the derived-state formula in data-model.md. A tenant-authored course (no
    // fulfilled selection referencing it) is simply never in this map, so `updateAvailable` defaults
    // to `false` below.
    const marketplaceRows =
      courseIds.length > 0
        ? await tenantDb
            .select({
              clonedCourseId: marketplaceSelections.clonedCourseId,
              appliedPlatformCourseVersion: marketplaceSelections.appliedPlatformCourseVersion,
              dismissedPlatformCourseVersion: marketplaceSelections.dismissedPlatformCourseVersion,
              platformCourseVersion: platformCourseMeta.version,
            })
            .from(marketplaceSelections)
            .innerJoin(platformCourseMeta, eq(platformCourseMeta.courseId, marketplaceSelections.platformCourseId))
            .where(and(eq(marketplaceSelections.status, "fulfilled"), inArray(marketplaceSelections.clonedCourseId, courseIds)))
        : [];
    const updateAvailableByCourseId = new Map<string, boolean>();
    for (const m of marketplaceRows) {
      if (!m.clonedCourseId) continue;
      const available =
        m.platformCourseVersion > m.appliedPlatformCourseVersion && m.dismissedPlatformCourseVersion !== m.platformCourseVersion;
      updateAvailableByCourseId.set(m.clonedCourseId, available);
    }

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      category: categoryById.get(r.categoryId) ?? null,
      deliveryMode: r.deliveryMode,
      duration: { value: Number(r.durationValue), unit: r.durationUnit },
      provider: r.provider,
      cost: r.cost === null ? null : Number(r.cost),
      subcategory: r.subcategory,
      learningObjectives: r.learningObjectives,
      requirements: r.requirements,
      courseImageUrl: imageUrlByCourseId.get(r.id) ?? null,
      moduleCount: moduleCountByCourseId.get(r.id) ?? 0,
      updateAvailable: updateAvailableByCourseId.get(r.id) ?? false,
      myStartsAt: datesByCourseId.get(r.id)?.startsAt ?? null,
      myCompletionDeadline: datesByCourseId.get(r.id)?.completionDeadline ?? null,
      status: r.status,
      createdBy: r.createdByUserId ? (userById.get(r.createdByUserId) ?? null) : null,
      createdAt: r.createdAt,
      updatedBy: r.updatedByUserId ? (userById.get(r.updatedByUserId) ?? null) : null,
      updatedAt: r.updatedAt,
    }));
}

/** contracts/course-management-api.md. All routes operate through `request.tenantDb` (RLS-scoped)
 * — no route ever takes or trusts a client-supplied tenant id. */
const tenantCourseRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/courses — spec FR-002/FR-003, contracts §GET list.
  fastify.get<{
    Querystring: {
      search?: string;
      category?: string;
      deliveryMode?: string;
      status?: string;
      page?: string;
      pageSize?: string;
      asLearner?: string;
    };
  }>(
    "/tenant/courses",
    { preHandler: [requireTenantUserSession()] },
    async (request) => {
      const tenantId = request.user!.tenantId;
      const conditions = [eq(courses.tenantId, tenantId)];

      const canManage = !wantsLearnerView(request.query) && (await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.manage"]));
      if (!canManage) {
        conditions.push(buildAssignmentVisibilityCondition(request.user!.id));
      }

      if (request.query.status) {
        conditions.push(eq(courses.status, request.query.status));
      } else {
        conditions.push(ne(courses.status, "archived"));
      }
      if (request.query.category) {
        conditions.push(eq(courses.categoryId, request.query.category));
      }
      if (request.query.deliveryMode) {
        conditions.push(eq(courses.deliveryMode, request.query.deliveryMode));
      }
      if (request.query.search) {
        conditions.push(sql`${courses.title} ILIKE ${`%${request.query.search}%`}`);
      }

      const page = Math.max(1, parseInt(request.query.page ?? "1", 10) || 1);
      const pageSize = Math.max(1, parseInt(request.query.pageSize ?? "", 10) || DEFAULT_PAGE_SIZE);

      const [{ count: total }] = await request.tenantDb
        .select({ count: sql<number>`count(*)::int` })
        .from(courses)
        .where(and(...conditions));

      const rows = await request.tenantDb
        .select()
        .from(courses)
        .where(and(...conditions))
        .orderBy(desc(courses.createdAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      const data = await toResponseRows(request.tenantDb, rows, request.user!.id);

      // Marketplace authoring only: how many tenants have adopted (fulfilled) or are waiting on (requested/paid) each
      // course. Tenants' selections are invisible to the workspace's RLS-scoped connection, so count via the Super Admin one.
      if (request.superAdmin && request.superAdminDb && data.length > 0) {
        const usageRows = await request.superAdminDb
          .select({ courseId: marketplaceSelections.platformCourseId, status: marketplaceSelections.status, count: sql<number>`count(*)::int` })
          .from(marketplaceSelections)
          .where(and(inArray(marketplaceSelections.platformCourseId, data.map((c) => c.id)), ne(marketplaceSelections.status, "rejected")))
          .groupBy(marketplaceSelections.platformCourseId, marketplaceSelections.status);
        const usage = new Map<string, { tenantsUsing: number; tenantsPending: number }>();
        for (const u of usageRows) {
          const entry = usage.get(u.courseId) ?? { tenantsUsing: 0, tenantsPending: 0 };
          if (u.status === "fulfilled") entry.tenantsUsing += u.count;
          else entry.tenantsPending += u.count;
          usage.set(u.courseId, entry);
        }
        const withUsage = data.map((c) => ({ ...c, ...(usage.get(c.id) ?? { tenantsUsing: 0, tenantsPending: 0 }) }));
        return { success: true, data: withUsage, pagination: { page, pageSize, total } };
      }
      return { success: true, data, pagination: { page, pageSize, total } };
    },
  );

  // GET /tenant/courses/categories — spec FR-001c, contracts §GET categories. Fastify's radix-tree
  // router matches this static path ahead of `:courseId` below regardless of registration order, so
  // "categories" is never captured as a course id.
  fastify.get(
    "/tenant/courses/categories",
    { preHandler: [requireTenantUserSession()] },
    async (request) => {
      const rows = await request.tenantDb
        .select({ id: courseCategories.id, name: courseCategories.name })
        .from(courseCategories)
        .orderBy(courseCategories.name);
      return { success: true, data: rows };
    },
  );

  // GET /tenant/courses/:courseId — spec FR-004, contracts §GET by id.
  fastify.get<{ Params: { courseId: string }; Querystring: { asLearner?: string } }>(
    "/tenant/courses/:courseId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const [existing] = await request.tenantDb.select().from(courses).where(eq(courses.id, request.params.courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const canManage = !wantsLearnerView(request.query) && (await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.manage"]));
      if (!canManage) {
        const [visible] = await request.tenantDb
          .select({ id: courses.id })
          .from(courses)
          .where(and(eq(courses.id, request.params.courseId), buildAssignmentVisibilityCondition(request.user!.id)));
        // Not "Forbidden" — matches every other route's 404-for-absent shape, so a learner outside
        // a course's assigned audience can't distinguish "doesn't exist" from "not assigned to you".
        if (!visible) {
          return reply.code(404).send({ success: false, message: "Not found" });
        }
      }

      const [data] = await toResponseRows(request.tenantDb, [existing], request.user!.id);
      return { success: true, data };
    },
  );

  // POST /tenant/courses — spec FR-001/FR-001a-c/FR-009/FR-010, contracts §POST. Delegates to
  // CourseService (AI Foundation Phase 3) — same validation/creation logic, now shared with
  // ai/tools/courses.ts's create_course_draft tool.
  fastify.post<{ Body: CourseWriteBody }>(
    "/tenant/courses",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const result = await CourseService.createCourse(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }
      return reply.code(201).send({ success: true, data: result.data });
    },
  );

  // PATCH /tenant/courses/:courseId — spec FR-005/FR-009/FR-010, contracts §PATCH. `status` accepts
  // any of its three enum values directly, no restricted transition graph (spec Clarifications) —
  // un-archiving is just a normal field update via this same handler. Delegates to CourseService
  // (AI Course Editing Phase 1) — same validation/update logic, now shared with
  // ai/tools/courses.ts's update_course tool.
  fastify.patch<{ Params: { courseId: string }; Body: CourseWriteBody }>(
    "/tenant/courses/:courseId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const result = await CourseService.updateCourse(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        request.params.courseId,
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }
      return reply.code(200).send({ success: true, data: result.data });
    },
  );

  // POST /tenant/courses/:courseId/archive — spec FR-006, contracts §POST archive. Idempotent: an
  // already-archived course is re-saved as-is (no error), same as any other no-op update.
  fastify.post<{ Params: { courseId: string } }>(
    "/tenant/courses/:courseId/archive",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const [existing] = await request.tenantDb.select().from(courses).where(eq(courses.id, courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const [updated] = await request.tenantDb
        .update(courses)
        .set({ status: "archived", updatedByUserId: request.user!.id, updatedAt: new Date() })
        .where(eq(courses.id, courseId))
        .returning();

      const [data] = await toResponseRows(request.tenantDb, [updated]);
      return reply.code(200).send({ success: true, data });
    },
  );

  // PATCH /tenant/courses/:courseId/objectives — Course Objectives panel's own save action,
  // independent of the main Course Details form (matching the frontend's separate save button).
  // Neither list is required — a blank/omitted entry is simply dropped, never rejected.
  fastify.patch<{ Params: { courseId: string }; Body: { learningObjectives?: unknown; requirements?: unknown } }>(
    "/tenant/courses/:courseId/objectives",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const [existing] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const body = request.body ?? {};
      if (!Array.isArray(body.learningObjectives) || !Array.isArray(body.requirements)) {
        return reply.code(400).send({ success: false, message: "learningObjectives and requirements must be arrays" });
      }

      const result = await CourseService.updateCourse(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        courseId,
        { learningObjectives: body.learningObjectives, requirements: body.requirements },
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }
      return reply.code(200).send({ success: true, data: result.data });
    },
  );

  // DELETE /tenant/courses/:courseId — courses→modules is deliberately `restrict` at the DB level
  // (this table's own original design), so a full course delete is an explicit application-level
  // cascade rather than a database `ON DELETE CASCADE`: content items → modules → authors → reviews →
  // every attachment belonging to any of those (plus the course's own image) → the course row itself.
  // The whole request already runs inside one transaction (`tenant-context.ts`), so this sequence is
  // atomic without an explicit nested transaction.
  fastify.delete<{ Params: { courseId: string } }>(
    "/tenant/courses/:courseId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const [existing] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // A marketplace course that tenants have requested or adopted can't be deleted: their selections (and
      // clones' source links) point at it. Tenants' rows are invisible to the workspace's own RLS-scoped
      // connection, so ask through the Super Admin connection. Archiving takes it off the marketplace instead.
      if (request.superAdmin && request.superAdminDb) {
        const [{ count: selectionCount }] = await request.superAdminDb
          .select({ count: sql<number>`count(*)::int` })
          .from(marketplaceSelections)
          .where(eq(marketplaceSelections.platformCourseId, courseId));
        if (selectionCount > 0) {
          return reply.code(409).send({
            success: false,
            message: `This course has ${selectionCount} tenant request${selectionCount === 1 ? "" : "s"} or adoption${selectionCount === 1 ? "" : "s"} and can't be deleted. Archive it to remove it from the marketplace.`,
          });
        }
      }

      const itemRows = await request.tenantDb.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.courseId, courseId));
      for (const item of itemRows) {
        await deleteAllAttachmentsForEntity(request.tenantDb, "content_item", item.id);
      }
      const authorRows = await request.tenantDb.select({ id: courseAuthors.id }).from(courseAuthors).where(eq(courseAuthors.courseId, courseId));
      for (const author of authorRows) {
        await deleteAllAttachmentsForEntity(request.tenantDb, "course_author", author.id);
      }
      await deleteAllAttachmentsForEntity(request.tenantDb, "course", courseId);

      await request.tenantDb.delete(contentItems).where(eq(contentItems.courseId, courseId));
      await request.tenantDb.delete(courseModules).where(eq(courseModules.courseId, courseId));
      await request.tenantDb.delete(courseAuthors).where(eq(courseAuthors.courseId, courseId));
      await request.tenantDb.delete(courseReviews).where(eq(courseReviews.courseId, courseId));
      await request.tenantDb.delete(courses).where(eq(courses.id, courseId));

      return reply.code(200).send({ success: true });
    },
  );
};

export default tenantCourseRoutes;
