import { filterToLearnerVisible, seesLearnerCurriculum } from "../courses/learner-curriculum";
import type { FastifyPluginAsync } from "fastify";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requirePermission } from "../permissions/require-permission";
import type { Db } from "../db/client";
import { courses } from "../db/schema/courses";
import { courseModules, contentItems } from "../db/schema/course-content";
import { users } from "../db/schema/users";
import { isCourseVisibleToCaller, wantsLearnerView, sendCourseServiceError } from "../courses/tenant-course-routes";
import { deleteAllAttachmentsForEntity } from "../attachments/tenant-attachment-routes";
import { CourseService, type PublishStatus as Status } from "../courses/course-service";
import { revertToDraftIfPublished } from "../courses/revert-course-to-draft";

type ModuleRow = typeof courseModules.$inferSelect;
type ContentItemRow = typeof contentItems.$inferSelect;

/** Hoisted to module scope (rather than a closure inside the plugin below) so
 * `tenant-course-card-data-routes.ts`'s batch endpoint can reuse the exact same row-shaping instead
 * of a second, drifting copy — these never actually depended on `fastify` itself, only the `tenantDb`
 * parameter already passed in every call site. */
export async function buildUserById(tenantDb: Db, userIds: string[]) {
  const ids = Array.from(new Set(userIds));
  const rows = ids.length > 0 ? await tenantDb.select({ id: users.id, fullName: users.fullName }).from(users).where(inArray(users.id, ids)) : [];
  return new Map(rows.map((u) => [u.id, u]));
}

export function toModuleRow(m: ModuleRow, userById: Map<string, { id: string; fullName: string }>, contentItemRows?: ReturnType<typeof toContentItemRow>[]) {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    status: m.status,
    ...(contentItemRows !== undefined ? { contentItems: contentItemRows } : {}),
    createdBy: m.createdByUserId ? (userById.get(m.createdByUserId) ?? null) : null,
    createdAt: m.createdAt,
    updatedBy: m.updatedByUserId ? (userById.get(m.updatedByUserId) ?? null) : null,
    updatedAt: m.updatedAt,
  };
}

export function toContentItemRow(c: ContentItemRow, userById: Map<string, { id: string; fullName: string }>) {
  return {
    id: c.id,
    type: c.type,
    title: c.title,
    description: c.description,
    payload: c.payload,
    status: c.status,
    businessObjectiveId: c.businessObjectiveId,
    createdBy: c.createdByUserId ? (userById.get(c.createdByUserId) ?? null) : null,
    createdAt: c.createdAt,
    updatedBy: c.updatedByUserId ? (userById.get(c.updatedByUserId) ?? null) : null,
    updatedAt: c.updatedAt,
  };
}

export async function resolveCourseOutline(tenantDb: Db, courseId: string) {
  const [course] = await tenantDb.select({ id: courses.id, outlineOrder: courses.outlineOrder }).from(courses).where(eq(courses.id, courseId));
  return course ?? null;
}

interface ModuleWriteBody {
  title?: string;
  description?: string | null;
  /** Independent of the parent course's own draft/active/archived status. */
  status?: Status;
}

interface ContentItemCreateBody {
  type?: string;
  title?: string;
  description?: string | null;
  payload?: Record<string, unknown>;
  /** Quiz & Assessment Module — only accepted for `type: "test"`, see `CreateLessonInput`'s doc comment. */
  businessObjectiveId?: string | null;
}

interface ContentItemUpdateBody {
  type?: string;
  title?: string;
  description?: string | null;
  payload?: Record<string, unknown>;
  /** `undefined` = unchanged; a module id = move into that module; `null` = move to standalone
   * (course-level, no module) — an explicit key with a `null` value, not merely omitted. */
  moduleId?: string | null;
  /** Independent of the parent course's own status. */
  status?: Status;
  /** Quiz & Assessment Module — `undefined` leaves it unchanged, `null` clears it. See
   * `UpdateLessonInput`'s doc comment. */
  businessObjectiveId?: string | null;
}

/** contracts/course-content-api.md, extended for standalone (module-less) lessons. All routes operate
 * through `request.tenantDb` (RLS-scoped) — no route ever takes or trusts a client-supplied tenant id.
 * Reuses spec 023's `course.view`/`course.manage` — no new permission keys (research.md §8). */
const tenantCourseContentRoutes: FastifyPluginAsync = async (fastify) => {
  /** A course's top-level outline (`courses.outlineOrder`) always contains module ids and standalone
   * content-item ids only — never a module-scoped item's id. Appending/removing here is a single
   * atomic `array_append`/`array_remove` rather than a read-modify-write, so it can't race with a
   * concurrent reorder. */
  async function appendToOutlineOrder(tenantDb: typeof fastify.db, courseId: string, id: string) {
    await tenantDb.update(courses).set({ outlineOrder: sql`array_append(${courses.outlineOrder}, ${id})` }).where(eq(courses.id, courseId));
  }

  async function removeFromOutlineOrder(tenantDb: typeof fastify.db, courseId: string, id: string) {
    await tenantDb.update(courses).set({ outlineOrder: sql`array_remove(${courses.outlineOrder}, ${id})` }).where(eq(courses.id, courseId));
  }

  const resolveCourse = resolveCourseOutline;

  // GET /tenant/courses/:courseId/curriculum — spec FR-002, contracts §GET curriculum, extended to
  // also return standalone (module-less) content items and the course's outlineOrder — the frontend
  // combines `modules` + `standaloneContentItems` using `outlineOrder` to render one interleaved
  // outline (a direct port of the mock UI's own `useMockCourseOutline`).
  fastify.get<{ Params: { courseId: string }; Querystring: { asLearner?: string } }>(
    "/tenant/courses/:courseId/curriculum",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await resolveCourse(request.tenantDb, courseId);
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      // Any authenticated tenant user may reach this route now ("My Learning" is open to everyone),
      // so course-level access is enforced here instead — same 404-for-absent shape as
      // `GET /tenant/courses/:courseId` itself, so a learner outside the assigned audience can't
      // distinguish "doesn't exist" from "not assigned to you".
      if (!(await isCourseVisibleToCaller(request.tenantDb, request.user!.id, courseId, { asLearner: wantsLearnerView(request.query) }))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const allModuleRows = await request.tenantDb.select().from(courseModules).where(eq(courseModules.courseId, courseId)).orderBy(courseModules.position);
      const allItemRows = await request.tenantDb.select().from(contentItems).where(eq(contentItems.courseId, courseId)).orderBy(contentItems.position);
      // Learners (and anyone viewing as one) only see published modules and, in them, published lessons;
      // the authoring screens keep the full list so drafts can be edited and published.
      const { modules: moduleRows, items: itemRows } = (await seesLearnerCurriculum(request.tenantDb, request.user!.id, wantsLearnerView(request.query)))
        ? filterToLearnerVisible(allModuleRows, allItemRows)
        : { modules: allModuleRows, items: allItemRows };

      const userById = await buildUserById(request.tenantDb, [
        ...moduleRows.flatMap((m) => [m.createdByUserId, m.updatedByUserId]).filter((id): id is string => !!id),
        ...itemRows.flatMap((c) => [c.createdByUserId, c.updatedByUserId]).filter((id): id is string => !!id),
      ]);

      const itemsByModule = new Map<string, ContentItemRow[]>();
      const standaloneItems: ContentItemRow[] = [];
      for (const item of itemRows) {
        if (item.moduleId === null) {
          standaloneItems.push(item);
          continue;
        }
        const list = itemsByModule.get(item.moduleId) ?? [];
        list.push(item);
        itemsByModule.set(item.moduleId, list);
      }

      const modules = moduleRows.map((m) => toModuleRow(m, userById, (itemsByModule.get(m.id) ?? []).map((c) => toContentItemRow(c, userById))));
      const standaloneContentItems = standaloneItems.map((c) => toContentItemRow(c, userById));
      return { success: true, data: { modules, standaloneContentItems, outlineOrder: course.outlineOrder } };
    },
  );

  // POST /tenant/courses/:courseId/modules — spec FR-001/FR-012, contracts §POST modules.
  fastify.post<{ Params: { courseId: string }; Body: ModuleWriteBody }>(
    "/tenant/courses/:courseId/modules",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const result = await CourseService.createModule(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        courseId,
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, [request.user!.id]);
      return reply.code(201).send({ success: true, data: toModuleRow(result.data, userById, []) });
    },
  );

  // PATCH /tenant/modules/:moduleId — spec FR-006/FR-012, contracts §PATCH module. Delegates to
  // CourseService (AI Course Editing Phase 1) — same validation/update logic, now shared with
  // ai/tools/courses.ts's update_course_module tool.
  fastify.patch<{ Params: { moduleId: string }; Body: ModuleWriteBody }>(
    "/tenant/modules/:moduleId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const result = await CourseService.updateModule(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        request.params.moduleId,
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, [result.data.createdByUserId, result.data.updatedByUserId].filter((id): id is string => !!id));
      return reply.code(200).send({ success: true, data: toModuleRow(result.data, userById) });
    },
  );

  // DELETE /tenant/modules/:moduleId — spec FR-009, contracts §DELETE module. Content items cascade
  // via ON DELETE CASCADE (research.md §5); each one's attachments are cleaned up explicitly first
  // (the DB cascade only deletes the content_items rows, not their file_attachments).
  fastify.delete<{ Params: { moduleId: string } }>(
    "/tenant/modules/:moduleId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { moduleId } = request.params;
      const [existing] = await request.tenantDb.select().from(courseModules).where(eq(courseModules.id, moduleId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const itemRows = await request.tenantDb.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.moduleId, moduleId));
      for (const item of itemRows) {
        await deleteAllAttachmentsForEntity(request.tenantDb, "content_item", item.id);
      }
      await request.tenantDb.delete(courseModules).where(eq(courseModules.id, moduleId));
      await removeFromOutlineOrder(request.tenantDb, existing.courseId, moduleId);
      await revertToDraftIfPublished(request.tenantDb, existing.courseId);
      return reply.code(200).send({ success: true });
    },
  );

  // POST /tenant/courses/:courseId/modules/reorder — spec FR-007, contracts §POST modules/reorder.
  // Delegates to CourseService (Course Organization AI Phase 1) — same validation/rewrite logic, now
  // shared with ai/tools/courses.ts's reorder_course_modules tool.
  fastify.post<{ Params: { courseId: string }; Body: { moduleIds?: string[] } }>(
    "/tenant/courses/:courseId/modules/reorder",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const result = await CourseService.reorderModules(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        request.params.courseId,
        request.body?.moduleIds ?? [],
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, result.data.flatMap((m) => [m.createdByUserId, m.updatedByUserId]).filter((id): id is string => !!id));
      return reply.code(200).send({ success: true, data: result.data.map((m) => toModuleRow(m, userById)) });
    },
  );

  // POST /tenant/courses/:courseId/outline/reorder — the course's top-level outline (modules and
  // standalone lessons interleaved in one order). Same exact-set-match validation style as the
  // module/content-item reorder endpoints above, just validated against modules ∪ standalone items
  // instead of a single container's children.
  fastify.post<{ Params: { courseId: string }; Body: { orderedIds?: string[] } }>(
    "/tenant/courses/:courseId/outline/reorder",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await resolveCourse(request.tenantDb, courseId);
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const submitted = request.body?.orderedIds ?? [];
      const moduleIds = (await request.tenantDb.select({ id: courseModules.id }).from(courseModules).where(eq(courseModules.courseId, courseId))).map((m) => m.id);
      const standaloneIds = (
        await request.tenantDb.select({ id: contentItems.id }).from(contentItems).where(and(eq(contentItems.courseId, courseId), isNull(contentItems.moduleId)))
      ).map((c) => c.id);
      const currentIds = new Set([...moduleIds, ...standaloneIds]);
      const submittedIds = new Set(submitted);
      const exactMatch = submitted.length === currentIds.size && submitted.every((id) => currentIds.has(id)) && Array.from(currentIds).every((id) => submittedIds.has(id));
      if (!exactMatch) {
        return reply.code(422).send({ success: false, message: "orderedIds must exactly match the course's current module and standalone-lesson ids" });
      }

      const [updated] = await request.tenantDb.update(courses).set({ outlineOrder: submitted }).where(eq(courses.id, courseId)).returning({ outlineOrder: courses.outlineOrder });
      await revertToDraftIfPublished(request.tenantDb, courseId);
      return reply.code(200).send({ success: true, data: { outlineOrder: updated.outlineOrder } });
    },
  );

  // POST /tenant/courses/:courseId/content-items — a standalone (module-less) lesson, living directly
  // at the course's top level. Same type/payload validation as the module-scoped create below;
  // appends its id to the course's outlineOrder instead of a module's contentItemIds.
  fastify.post<{ Params: { courseId: string }; Body: ContentItemCreateBody }>(
    "/tenant/courses/:courseId/content-items",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const result = await CourseService.createLesson(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        { courseId },
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, [request.user!.id]);
      return reply.code(201).send({ success: true, data: toContentItemRow(result.data, userById) });
    },
  );

  // POST /tenant/modules/:moduleId/content-items — spec FR-003/FR-004/FR-005/FR-012, contracts §POST content-items.
  fastify.post<{ Params: { moduleId: string }; Body: ContentItemCreateBody }>(
    "/tenant/modules/:moduleId/content-items",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { moduleId } = request.params;
      const result = await CourseService.createLesson(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        { courseId: "", moduleId },
        request.body ?? {},
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, [request.user!.id]);
      return reply.code(201).send({ success: true, data: toContentItemRow(result.data, userById) });
    },
  );

  // PATCH /tenant/content-items/:contentItemId — spec FR-006/FR-008/FR-012, contracts §PATCH content-item.
  // title/description/payload/status delegate to CourseService (AI Course Editing Phase 1) — same
  // validation now shared with ai/tools/courses.ts's update_course_lesson tool. `moduleId` (moving a
  // lesson between modules/standalone) stays inline: it's a "move," genuinely close to reorder, which
  // is out of scope for what the AI tool needs this phase — documented on `UpdateLessonInput`, not
  // silently dropped from the route.
  fastify.patch<{ Params: { contentItemId: string }; Body: ContentItemUpdateBody }>(
    "/tenant/content-items/:contentItemId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const [existing] = await request.tenantDb.select().from(contentItems).where(eq(contentItems.id, contentItemId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const body = request.body ?? {};
      if (body.type !== undefined) {
        return reply.code(422).send({ success: false, message: "type cannot be changed once created" });
      }

      const updateResult = await CourseService.updateLesson(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        contentItemId,
        { title: body.title, description: body.description, payload: body.payload, status: body.status, businessObjectiveId: body.businessObjectiveId },
      );
      if (!updateResult.ok) {
        return sendCourseServiceError(reply, updateResult.error);
      }
      let updated = updateResult.data;

      // Standalone Assessments — editing a published assessment's own content (title/description/
      // questions) un-publishes it, mirroring `revertToDraftIfPublished`'s course-level rule but
      // applied to the item's own `status` since a courseless item has no parent course to revert
      // instead. Only when this request is a genuine content edit, not an explicit status change
      // (`body.status !== undefined` is the Assessment Builder's own Publish action, or an equally
      // deliberate API call — never silently overridden here). Scoped to `type: "test"` + courseless
      // (a real standalone assessment) — a course-nested item's own status is untouched by this;
      // only its parent course's status reverts, unchanged from before.
      if (!existing.courseId && existing.type === "test" && body.status === undefined && updated.status === "published") {
        const [reverted] = await request.tenantDb.update(contentItems).set({ status: "draft" }).where(eq(contentItems.id, contentItemId)).returning();
        updated = reverted;
      }

      // `moduleId` can move a content item between modules (existing behavior) or, since a content
      // item can now be standalone, into/out of the course's top-level outline: `null` moves it to
      // standalone (appending to `courses.outlineOrder`); moving out of standalone into a real module
      // removes it from `outlineOrder` instead (a module-scoped item is never listed there).
      if (body.moduleId !== undefined && body.moduleId !== existing.moduleId) {
        // Standalone Assessments — a courseless item was never in a module and can never be moved
        // into one (there's no course for the target module to belong to).
        if (!existing.courseId) {
          return reply.code(422).send({ success: false, message: "A standalone assessment has no module to move" });
        }
        let newPosition: number;
        let outlineOrderChange: "add" | "remove" | null = null;
        if (body.moduleId === null) {
          const standaloneSiblings = await request.tenantDb
            .select({ id: contentItems.id })
            .from(contentItems)
            .where(and(eq(contentItems.courseId, existing.courseId), isNull(contentItems.moduleId)));
          newPosition = standaloneSiblings.length;
          outlineOrderChange = "add";
        } else {
          const [targetModule] = await request.tenantDb.select().from(courseModules).where(eq(courseModules.id, body.moduleId));
          if (!targetModule) {
            return reply.code(404).send({ success: false, message: "Target module not found" });
          }
          if (targetModule.courseId !== existing.courseId) {
            return reply.code(422).send({ success: false, message: "Cannot move a content item to a module in a different course" });
          }
          const targetSiblings = await request.tenantDb.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.moduleId, body.moduleId));
          newPosition = targetSiblings.length;
          if (existing.moduleId === null) {
            outlineOrderChange = "remove";
          }
        }

        const [moved] = await request.tenantDb
          .update(contentItems)
          .set({ moduleId: body.moduleId, position: newPosition })
          .where(eq(contentItems.id, contentItemId))
          .returning();
        updated = moved;

        if (outlineOrderChange === "add") {
          await appendToOutlineOrder(request.tenantDb, existing.courseId, contentItemId);
        } else if (outlineOrderChange === "remove") {
          await removeFromOutlineOrder(request.tenantDb, existing.courseId, contentItemId);
        }
      }

      const userById = await buildUserById(request.tenantDb, [updated.createdByUserId, updated.updatedByUserId].filter((id): id is string => !!id));
      return reply.code(200).send({ success: true, data: toContentItemRow(updated, userById) });
    },
  );

  // DELETE /tenant/content-items/:contentItemId — spec FR-009, contracts §DELETE content-item. Its
  // attachments are explicitly cleaned up first (research.md §9's `deleteAllAttachmentsForEntity`,
  // previously unwired); a standalone item is also removed from `courses.outlineOrder`.
  fastify.delete<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const [existing] = await request.tenantDb.select().from(contentItems).where(eq(contentItems.id, contentItemId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      await deleteAllAttachmentsForEntity(request.tenantDb, "content_item", contentItemId);
      await request.tenantDb.delete(contentItems).where(eq(contentItems.id, contentItemId));
      // Standalone Assessments — no outline/course to update for a courseless item.
      if (existing.courseId) {
        if (existing.moduleId === null) {
          await removeFromOutlineOrder(request.tenantDb, existing.courseId, contentItemId);
        }
        await revertToDraftIfPublished(request.tenantDb, existing.courseId);
      }
      return reply.code(200).send({ success: true });
    },
  );

  // POST /tenant/modules/:moduleId/content-items/reorder — spec FR-007, contracts §POST
  // content-items/reorder. Delegates to CourseService (Course Organization AI Phase 1) — same
  // validation/rewrite logic, now shared with ai/tools/courses.ts's reorder_course_lessons tool.
  fastify.post<{ Params: { moduleId: string }; Body: { contentItemIds?: string[] } }>(
    "/tenant/modules/:moduleId/content-items/reorder",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const result = await CourseService.reorderLessons(
        { tenantId: request.user!.tenantId, userId: request.user!.id, db: request.tenantDb },
        request.params.moduleId,
        request.body?.contentItemIds ?? [],
      );
      if (!result.ok) {
        return sendCourseServiceError(reply, result.error);
      }

      const userById = await buildUserById(request.tenantDb, result.data.flatMap((c) => [c.createdByUserId, c.updatedByUserId]).filter((id): id is string => !!id));
      return reply.code(200).send({ success: true, data: result.data.map((c) => toContentItemRow(c, userById)) });
    },
  );
};

export default tenantCourseContentRoutes;
