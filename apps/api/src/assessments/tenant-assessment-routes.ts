import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission, requirePermission, userHasAnyPermission } from "../permissions/require-permission";
import { contentItems } from "../db/schema/course-content";
import { users } from "../db/schema/users";
import { fileAttachments } from "../db/schema/file-attachments";
import { CourseService } from "../courses/course-service";
import { sendCourseServiceError, isContentItemVisibleToCaller } from "../courses/tenant-course-routes";
import { getAssignmentResponse, putAssignment, type AssignmentWriteBody } from "../course-assignments/assignment-service";
import type { AssessmentQuestion, QuizSettings } from "../course-content/content-item-payload-validation";
import type { Db } from "../db/client";
import * as storage from "../storage/storage";

type ContentItemRow = typeof contentItems.$inferSelect;

interface AssessmentWriteBody {
  title?: string;
  description?: string | null;
  payload?: { questions?: unknown; settings?: unknown };
  businessObjectiveId?: string | null;
}

/**
 * Standalone Assessments — a quiz created directly from "Create Content → Quiz/Assignment", with no
 * course, module, or lesson of its own (`course-content.ts`'s own doc comment: a `type: "test"`
 * `content_items` row with `courseId IS NULL`). Reuses everything the course-based quiz feature
 * already built rather than a parallel system:
 *   - `CourseService.createLesson`/`updateLesson` (generalized to accept a courseless target) for
 *     create/edit — the same type/payload validation, business-objective check, and question-id
 *     normalization a course-nested quiz gets.
 *   - `PATCH`/`DELETE /tenant/content-items/:contentItemId` (course-content routes, also generalized)
 *     for edit/delete — no separate PATCH/DELETE route exists here on purpose.
 *   - `assignment-service.ts` (shared with course assignments) for its own direct Assignment tab.
 *   - `quiz-attempts/tenant-quiz-routes.ts` entirely unchanged — attempts, scoring, results, and the
 *     learner-facing quiz detail already branch on `courseId` being null.
 * Only what's genuinely new lives here: create, list, and single-item read (there's no course
 * curriculum to read a standalone item through), plus the two assignment routes at this content
 * item's own path.
 */
const tenantAssessmentRoutes: FastifyPluginAsync = async (fastify) => {
  function toAssessmentRow(row: ContentItemRow, userById: Map<string, { id: string; fullName: string }>, imageUrl: string | null) {
    const payload = row.payload as { questions?: AssessmentQuestion[]; settings?: QuizSettings } | null;
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      description: row.description,
      payload: row.payload,
      status: row.status,
      businessObjectiveId: row.businessObjectiveId,
      questionCount: Array.isArray(payload?.questions) ? payload!.questions!.length : 0,
      imageUrl,
      createdBy: row.createdByUserId ? (userById.get(row.createdByUserId) ?? null) : null,
      createdAt: row.createdAt,
      updatedBy: row.updatedByUserId ? (userById.get(row.updatedByUserId) ?? null) : null,
      updatedAt: row.updatedAt,
    };
  }

  async function buildUserById(tenantDb: typeof fastify.db, userIds: (string | null)[]) {
    const ids = Array.from(new Set(userIds.filter((id): id is string => !!id)));
    const rows = ids.length > 0 ? await tenantDb.select({ id: users.id, fullName: users.fullName }).from(users).where(inArray(users.id, ids)) : [];
    return new Map(rows.map((u) => [u.id, u]));
  }

  /** Batch-resolves each assessment's own cover image (Assessment Builder Details tab) to a fresh
   * presigned download URL — `file_attachments` rows never store a stable public URL, so this is
   * computed at read time, same as `toResponseRows`'s course-image resolution in
   * `tenant-course-routes.ts`. Scoped to `entity_type: "content_item_image"` only — never the
   * `content_item` rows the same ids also own (per-question media, lesson resources), which aren't a
   * cover image. */
  async function resolveImageUrls(tenantDb: Db, contentItemIds: string[]): Promise<Map<string, string>> {
    if (contentItemIds.length === 0) return new Map();
    const rows = await tenantDb
      .select({ entityId: fileAttachments.entityId, storageKey: fileAttachments.storageKey, createdAt: fileAttachments.createdAt })
      .from(fileAttachments)
      .where(and(eq(fileAttachments.entityType, "content_item_image"), inArray(fileAttachments.entityId, contentItemIds), eq(fileAttachments.status, "ready")))
      .orderBy(desc(fileAttachments.createdAt));
    // First occurrence per id wins (rows are already ordered newest-first) — an assessment only ever
    // has one current cover image (uploading a new one deletes the prior attachment).
    const latestByContentItemId = new Map<string, string>();
    for (const r of rows) {
      if (!latestByContentItemId.has(r.entityId) && r.storageKey) latestByContentItemId.set(r.entityId, r.storageKey);
    }
    const imageUrlByContentItemId = new Map<string, string>();
    if (latestByContentItemId.size > 0 && storage.isStorageConfigured()) {
      await Promise.all(
        Array.from(latestByContentItemId.entries()).map(async ([contentItemId, storageKey]) => {
          imageUrlByContentItemId.set(contentItemId, await storage.createPresignedDownloadUrl(storageKey));
        }),
      );
    }
    return imageUrlByContentItemId;
  }

  // POST /tenant/assessments — create a standalone quiz/assessment. Always `type: "test"` (the
  // client-sent `type`, if any, is ignored — this endpoint has exactly one purpose).
  fastify.post<{ Body: AssessmentWriteBody }>(
    "/tenant/assessments",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const body = request.body ?? {};
      const result = await CourseService.createLesson(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        {},
        { type: "test", title: body.title, description: body.description, payload: body.payload, businessObjectiveId: body.businessObjectiveId },
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }
      const userById = await buildUserById(request.tenantDb, [request.user!.id]);
      return reply.code(201).send({ success: true, data: toAssessmentRow(result.data, userById, null) });
    },
  );

  // GET /tenant/assessments — list every standalone assessment in the tenant. `asLearner=true`
  // (My Assessments) restricts to published items the caller is actually assigned to, mirroring
  // `GET /tenant/courses?asLearner=true`'s own convention exactly.
  fastify.get<{ Querystring: { asLearner?: string } }>(
    "/tenant/assessments",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const asLearner = request.query?.asLearner === "true";
      if (asLearner) {
        const rows = await request.tenantDb
          .select()
          .from(contentItems)
          .where(and(eq(contentItems.type, "test"), isNull(contentItems.courseId), eq(contentItems.status, "published")))
          .orderBy(desc(contentItems.createdAt));
        const visible: ContentItemRow[] = [];
        for (const row of rows) {
          if (await isContentItemVisibleToCaller(request.tenantDb, request.user!.id, row.id)) visible.push(row);
        }
        const userById = await buildUserById(request.tenantDb, visible.flatMap((r) => [r.createdByUserId, r.updatedByUserId]));
        const imageUrlById = await resolveImageUrls(request.tenantDb, visible.map((r) => r.id));
        return { success: true, data: visible.map((r) => toAssessmentRow(r, userById, imageUrlById.get(r.id) ?? null)) };
      }

      if (!(await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.view", "course.manage"]))) {
        return reply.code(403).send({ success: false, message: "Forbidden" });
      }
      const rows = await request.tenantDb
        .select()
        .from(contentItems)
        .where(and(eq(contentItems.type, "test"), isNull(contentItems.courseId)))
        .orderBy(desc(contentItems.createdAt));
      const userById = await buildUserById(request.tenantDb, rows.flatMap((r) => [r.createdByUserId, r.updatedByUserId]));
      const imageUrlById = await resolveImageUrls(request.tenantDb, rows.map((r) => r.id));
      return { success: true, data: rows.map((r) => toAssessmentRow(r, userById, imageUrlById.get(r.id) ?? null)) };
    },
  );

  // GET /tenant/assessments/:assessmentId — single standalone assessment (the editor's own initial
  // load; there's no course curriculum to read a courseless item through). Self-service visibility
  // for a learner opening it directly (My Assessments), `course.view`/`course.manage` for anyone
  // browsing/managing it as an admin — mirrors the quiz-detail route's own dual audience.
  fastify.get<{ Params: { assessmentId: string } }>(
    "/tenant/assessments/:assessmentId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const [item] = await request.tenantDb
        .select()
        .from(contentItems)
        .where(and(eq(contentItems.id, request.params.assessmentId), eq(contentItems.type, "test"), isNull(contentItems.courseId)));
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const canManage = await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.manage"]);
      if (!canManage) {
        const visible = await isContentItemVisibleToCaller(request.tenantDb, request.user!.id, item.id);
        if (!visible || item.status !== "published") {
          return reply.code(404).send({ success: false, message: "Not found" });
        }
      }
      const userById = await buildUserById(request.tenantDb, [item.createdByUserId, item.updatedByUserId]);
      const imageUrlById = await resolveImageUrls(request.tenantDb, [item.id]);
      return { success: true, data: toAssessmentRow(item, userById, imageUrlById.get(item.id) ?? null) };
    },
  );

  async function resolveStandaloneAssessment(tenantDb: typeof fastify.db, assessmentId: string) {
    const [item] = await tenantDb
      .select({ id: contentItems.id })
      .from(contentItems)
      .where(and(eq(contentItems.id, assessmentId), eq(contentItems.type, "test"), isNull(contentItems.courseId)));
    return item ?? null;
  }

  // GET /tenant/assessments/:assessmentId/assignments — same shape/semantics as
  // `GET /tenant/courses/:courseId/assignments`, scoped by `contentItemId` instead of `courseId`
  // (`assignment-service.ts`).
  fastify.get<{ Params: { assessmentId: string } }>(
    "/tenant/assessments/:assessmentId/assignments",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("course.view", "course.manage")] },
    async (request, reply) => {
      const existing = await resolveStandaloneAssessment(request.tenantDb, request.params.assessmentId);
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const data = await getAssignmentResponse(request.tenantDb, { kind: "contentItem", id: request.params.assessmentId });
      return { success: true, data };
    },
  );

  // PUT /tenant/assessments/:assessmentId/assignments — same replace-all semantics as
  // `PUT /tenant/courses/:courseId/assignments`.
  fastify.put<{ Params: { assessmentId: string }; Body: AssignmentWriteBody }>(
    "/tenant/assessments/:assessmentId/assignments",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { assessmentId } = request.params;
      const existing = await resolveStandaloneAssessment(request.tenantDb, assessmentId);
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const result = await putAssignment(request.tenantDb, { kind: "contentItem", id: assessmentId }, request.user!.tenantId, request.user!.id, request.body ?? {});
      if (!result.ok) {
        return reply.code(result.status).send({ success: false, message: result.message });
      }
      return reply.code(200).send({ success: true, data: result.data });
    },
  );
};

export default tenantAssessmentRoutes;
