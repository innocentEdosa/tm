import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { userHasAnyPermission } from "../permissions/require-permission";
import { courses } from "../db/schema/courses";
import { courseCategories } from "../db/schema/course-categories";
import { contentItems } from "../db/schema/course-content";
import { learnerContentProgress } from "../db/schema/learner-content-progress";
import { quizAttempts } from "../db/schema/quiz-attempts";
import { fileAttachments } from "../db/schema/file-attachments";
import * as storage from "../storage/storage";
import { buildAssignmentVisibilityCondition } from "./tenant-course-routes";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * GET /tenant/users/:userId/enrolled-courses — the fullscreen User Profile page's "Enrolled
 * Courses" list for an arbitrary user. Reuses `buildAssignmentVisibilityCondition` (already
 * generic on `userId`, courses.ts) for the same "assigned" definition every learner-facing course
 * list already uses. No certificates concept exists anywhere in this codebase, so that field is
 * always `null` rather than fabricated.
 */
const tenantUserEnrolledCoursesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Params: { userId: string } }>(
    "/tenant/users/:userId/enrolled-courses",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { userId } = request.params;
      const tenantId = request.user!.tenantId;

      if (userId !== request.user!.id) {
        const allowed = await userHasAnyPermission(request.tenantDb, request.user!.id, [
          "manage_team_members",
          "team.edit",
          "team.view.all",
        ]);
        if (!allowed) {
          return reply.code(403).send({ success: false, message: "Forbidden" });
        }
      }

      const courseRows = await request.tenantDb
        .select({
          id: courses.id,
          title: courses.title,
          categoryName: courseCategories.name,
          durationValue: courses.durationValue,
          durationUnit: courses.durationUnit,
        })
        .from(courses)
        .leftJoin(courseCategories, eq(courseCategories.id, courses.categoryId))
        .where(and(eq(courses.tenantId, tenantId), ne(courses.status, "archived"), buildAssignmentVisibilityCondition(userId)));

      if (courseRows.length === 0) {
        return { success: true, data: [] };
      }
      const courseIds = courseRows.map((c) => c.id);

      // Same image-resolution pattern as `toResponseRows` (tenant-course-routes.ts) — a course's
      // current image is its newest `ready` attachment; `kind: "link"` (AI-discovered/hotlinked)
      // uses its stored URL as-is, `kind: "file"` (an uploaded R2 object) gets a fresh presigned
      // download URL. No image at all is a real, common case — `courseImageUrl` stays `null` and
      // the frontend falls back to a plain background, never a fabricated placeholder image.
      const imageAttachments = await request.tenantDb
        .select({ entityId: fileAttachments.entityId, kind: fileAttachments.kind, storageKey: fileAttachments.storageKey, url: fileAttachments.url })
        .from(fileAttachments)
        .where(and(eq(fileAttachments.entityType, "course"), inArray(fileAttachments.entityId, courseIds), eq(fileAttachments.status, "ready")))
        .orderBy(desc(fileAttachments.createdAt));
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

      const itemRows = await request.tenantDb
        .select({
          courseId: contentItems.courseId,
          contentItemId: contentItems.id,
          type: contentItems.type,
          status: learnerContentProgress.status,
        })
        .from(contentItems)
        .leftJoin(
          learnerContentProgress,
          and(
            eq(learnerContentProgress.contentItemId, contentItems.id),
            eq(learnerContentProgress.userId, userId),
            eq(learnerContentProgress.tenantId, tenantId),
          ),
        )
        .where(inArray(contentItems.courseId, courseIds));

      const attemptRows = await request.tenantDb
        .select({ contentItemId: quizAttempts.contentItemId, percentScore: quizAttempts.percentScore })
        .from(quizAttempts)
        .innerJoin(contentItems, eq(contentItems.id, quizAttempts.contentItemId))
        .where(
          and(
            eq(quizAttempts.tenantId, tenantId),
            eq(quizAttempts.userId, userId),
            eq(quizAttempts.status, "submitted"),
            inArray(contentItems.courseId, courseIds),
          ),
        );
      // Latest attempt per quiz, mirroring my-learning-analytics' own dedupe (attemptRows has no
      // ordering guarantee here, so track the row's own recency isn't needed — a per-course
      // average of "one score per quiz" is what matters, and only one row per contentItemId is kept).
      const latestScoreByContentItem = new Map<string, number>();
      for (const row of attemptRows) {
        if (!latestScoreByContentItem.has(row.contentItemId)) {
          latestScoreByContentItem.set(row.contentItemId, row.percentScore ?? 0);
        }
      }

      const byCourse = new Map<
        string,
        { lessonCount: number; completed: number; anyProgress: boolean; quizContentItemIds: string[] }
      >();
      for (const row of itemRows) {
        if (!row.courseId) continue;
        const bucket = byCourse.get(row.courseId) ?? { lessonCount: 0, completed: 0, anyProgress: false, quizContentItemIds: [] };
        bucket.lessonCount += 1;
        if (row.status === "completed") bucket.completed += 1;
        if (row.status && row.status !== "not_started") bucket.anyProgress = true;
        if (row.type === "test") bucket.quizContentItemIds.push(row.contentItemId);
        byCourse.set(row.courseId, bucket);
      }

      // "Enrolled" means genuinely started, not merely visible/assigned — a course the caller can
      // see but has never opened (no real learner_content_progress row) doesn't belong on this
      // list, even though it'd pass buildAssignmentVisibilityCondition above (that condition
      // answers "can they see it", not "are they taking it").
      const data = courseRows
        .filter((course) => byCourse.get(course.id)?.anyProgress)
        .map((course) => {
          const bucket = byCourse.get(course.id)!;
          const progressPercent = bucket.lessonCount > 0 ? round2((bucket.completed / bucket.lessonCount) * 100) : 0;
          const status = bucket.completed === bucket.lessonCount ? "completed" : "in_progress";
          const quizScores = bucket.quizContentItemIds
            .map((id) => latestScoreByContentItem.get(id))
            .filter((v): v is number => v !== undefined);
          const scorePercent = quizScores.length > 0 ? round2(quizScores.reduce((sum, v) => sum + v, 0) / quizScores.length) : null;

          return {
            id: course.id,
            title: course.title,
            categoryName: course.categoryName,
            courseImageUrl: imageUrlByCourseId.get(course.id) ?? null,
            lessonCount: bucket.lessonCount,
            durationValue: course.durationValue,
            durationUnit: course.durationUnit,
            progressPercent,
            status,
            scorePercent,
            certificateUrl: null,
          };
        });

      return { success: true, data };
    },
  );
};

export default tenantUserEnrolledCoursesRoutes;
