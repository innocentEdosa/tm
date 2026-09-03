import type { FastifyPluginAsync } from "fastify";
import { and, eq, ne, inArray, desc, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission } from "../permissions/require-permission";
import { courses } from "../db/schema/courses";
import { courseCategories } from "../db/schema/course-categories";
import { courseModules, contentItems } from "../db/schema/course-content";
import { learnerContentProgress } from "../db/schema/learner-content-progress";
import { quizAttempts } from "../db/schema/quiz-attempts";
import { businessObjectives } from "../db/schema/business-objectives";
import { users } from "../db/schema/users";
import { buildAssignmentVisibilityCondition } from "../courses/tenant-course-routes";
import { validateProgressUpdate, type ProgressUpdateBody } from "./progress-validation";

/** Rounds to 2 decimal places — every percentage/rate this file computes (course completion rate,
 * assessment average score/pass rate, category strength) goes through this once, matching the
 * rounding convention `tenant-business-objectives-routes.ts`'s own quiz-summary endpoint already
 * established (`Math.round(x * 10000) / 100` for a 0-1 ratio expressed as a percent, or `* 100 / 100`
 * for a value already in percent units). */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function average(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

type ProgressRow = typeof learnerContentProgress.$inferSelect;

/** Hoisted to module scope so `tenant-course-card-data-routes.ts`'s batch endpoint can reuse the
 * exact same row shape instead of a second, drifting copy — this never depended on `fastify` itself. */
export function toProgressResponseRow(row: ProgressRow) {
  return {
    contentItemId: row.contentItemId,
    status: row.status,
    scoreRaw: row.scoreRaw,
    scoreMin: row.scoreMin,
    scoreMax: row.scoreMax,
    bookmark: row.bookmark,
    suspendData: row.suspendData,
    totalTimeSeconds: row.totalTimeSeconds,
    enteredAt: row.enteredAt,
    exitedAt: row.exitedAt,
    updatedAt: row.updatedAt,
  };
}

/** contracts/learner-progress-api.md. All routes operate through `request.tenantDb` (RLS-scoped) — no
 * route ever takes or trusts a client-supplied tenant id, and no route ever accepts a client-supplied
 * `userId` — "self" is always `request.user!.id` (research.md §3/§4). */
const tenantProgressRoutes: FastifyPluginAsync = async (fastify) => {
  const toResponseRow = toProgressResponseRow;

  function notStartedRow(contentItemId: string) {
    return {
      contentItemId,
      status: "not_started",
      scoreRaw: null,
      scoreMin: null,
      scoreMax: null,
      bookmark: null,
      suspendData: null,
      totalTimeSeconds: 0,
      enteredAt: null,
      exitedAt: null,
      updatedAt: null,
    };
  }

  async function resolveContentItem(tenantDb: typeof fastify.db, contentItemId: string) {
    const [item] = await tenantDb.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.id, contentItemId));
    return item ?? null;
  }

  async function resolveCourse(tenantDb: typeof fastify.db, courseId: string) {
    const [course] = await tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
    return course ?? null;
  }

  // PUT /tenant/content-items/:contentItemId/progress — spec FR-001..FR-007/FR-017, contracts §PUT.
  fastify.put<{ Params: { contentItemId: string }; Body: ProgressUpdateBody }>(
    "/tenant/content-items/:contentItemId/progress",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const body = request.body ?? {};

      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const validation = validateProgressUpdate(body);
      if (validation.error) {
        return reply.code(400).send({ success: false, message: validation.error });
      }

      const sessionTimeSeconds = typeof body.sessionTimeSeconds === "number" ? body.sessionTimeSeconds : 0;
      const status = body.status as ProgressRow["status"];
      const scoreRaw = typeof body.scoreRaw === "number" ? body.scoreRaw : undefined;
      const scoreMin = typeof body.scoreMin === "number" ? body.scoreMin : undefined;
      const scoreMax = typeof body.scoreMax === "number" ? body.scoreMax : undefined;
      const bookmark = typeof body.bookmark === "string" ? body.bookmark : undefined;
      const suspendData = typeof body.suspendData === "string" ? body.suspendData : undefined;
      const now = new Date();

      // Only fields actually present in the request replace the stored value (FR-004/FR-005) — an
      // omitted field is left untouched on an existing row, matching this codebase's PATCH-style
      // partial-update convention (course-content's own module/content-item update handlers).
      const [row] = await request.tenantDb
        .insert(learnerContentProgress)
        .values({
          tenantId: request.user!.tenantId,
          userId: request.user!.id,
          contentItemId,
          status,
          scoreRaw: scoreRaw ?? null,
          scoreMin: scoreMin ?? null,
          scoreMax: scoreMax ?? null,
          bookmark: bookmark ?? null,
          suspendData: suspendData ?? null,
          sessionTimeSeconds,
          totalTimeSeconds: sessionTimeSeconds,
          enteredAt: now,
          exitedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [learnerContentProgress.tenantId, learnerContentProgress.userId, learnerContentProgress.contentItemId],
          set: {
            status,
            ...(scoreRaw !== undefined ? { scoreRaw } : {}),
            ...(scoreMin !== undefined ? { scoreMin } : {}),
            ...(scoreMax !== undefined ? { scoreMax } : {}),
            ...(bookmark !== undefined ? { bookmark } : {}),
            ...(suspendData !== undefined ? { suspendData } : {}),
            sessionTimeSeconds,
            totalTimeSeconds: sql`${learnerContentProgress.totalTimeSeconds} + ${sessionTimeSeconds}`,
            exitedAt: now,
            updatedAt: now,
          },
        })
        .returning();

      return reply.code(200).send({ success: true, data: toResponseRow(row) });
    },
  );

  // GET /tenant/content-items/:contentItemId/progress — spec FR-008/FR-010, contracts §GET single.
  fastify.get<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/progress",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const [row] = await request.tenantDb
        .select()
        .from(learnerContentProgress)
        .where(and(eq(learnerContentProgress.userId, request.user!.id), eq(learnerContentProgress.contentItemId, contentItemId)));

      return { success: true, data: row ? toResponseRow(row) : notStartedRow(contentItemId) };
    },
  );

  // GET /tenant/courses/:courseId/progress — spec FR-009/FR-010, contracts §GET course.
  fastify.get<{ Params: { courseId: string } }>(
    "/tenant/courses/:courseId/progress",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await resolveCourse(request.tenantDb, courseId);
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // `courseModules` is only joined for ordering, never for filtering (the `contentItems.courseId`
      // condition below already scopes this to the course on its own) — a standalone (module-less)
      // lesson has `contentItems.moduleId IS NULL`, so this must be a `leftJoin`. An `innerJoin` here
      // silently dropped every standalone lesson's progress from the response.
      const rows = await request.tenantDb
        .select({ progress: learnerContentProgress })
        .from(learnerContentProgress)
        .innerJoin(contentItems, eq(contentItems.id, learnerContentProgress.contentItemId))
        .leftJoin(courseModules, eq(courseModules.id, contentItems.moduleId))
        .where(and(eq(learnerContentProgress.userId, request.user!.id), eq(contentItems.courseId, courseId)))
        .orderBy(courseModules.position, contentItems.position);

      return { success: true, data: rows.map((r) => toResponseRow(r.progress)) };
    },
  );

  // GET /tenant/courses/:courseId/progress/learners — spec FR-011/FR-012, contracts §GET learners.
  fastify.get<{ Params: { courseId: string } }>(
    "/tenant/courses/:courseId/progress/learners",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("course.view", "course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const course = await resolveCourse(request.tenantDb, courseId);
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // Same `leftJoin` fix as the single-learner route above — this list must include standalone
      // lessons' progress too, not just module-scoped lessons.
      const rows = await request.tenantDb
        .select({ progress: learnerContentProgress, learner: { id: users.id, fullName: users.fullName, email: users.email } })
        .from(learnerContentProgress)
        .innerJoin(contentItems, eq(contentItems.id, learnerContentProgress.contentItemId))
        .leftJoin(courseModules, eq(courseModules.id, contentItems.moduleId))
        .innerJoin(users, eq(users.id, learnerContentProgress.userId))
        .where(eq(contentItems.courseId, courseId))
        .orderBy(courseModules.position, contentItems.position, users.fullName);

      const data = rows.map((r) => ({ learner: r.learner, ...toResponseRow(r.progress) }));
      return { success: true, data };
    },
  );

  // GET /tenant/my-learning-analytics — Personal Learning Analytics. SELF-SCOPED like
  // `/tenant/my-tna-assignments` (tenant-tna-routes.ts) — no permission beyond a live session, since
  // "self" is always `request.user!.id`, never a client-supplied user id (same convention every
  // route in this file already follows). Computed live on read, not a materialized/cron table —
  // mirrors `GET /tenant/business-objectives/:id/quiz-summary`'s own "aggregate on the fly, data
  // volumes are small per-tenant" reasoning.
  fastify.get(
    "/tenant/my-learning-analytics",
    { preHandler: [requireTenantUserSession()] },
    async (request) => {
      const tenantId = request.user!.tenantId;
      const userId = request.user!.id;

      // Courses — "assigned" mirrors `GET /tenant/courses`' own learner-view default (every
      // non-archived course reachable via `buildAssignmentVisibilityCondition`, the exact same
      // condition that route applies for a caller without `course.manage`). A course counts
      // "completed" once every one of its content items has a `completed` progress row for this
      // user — the same definition `course-player-client.tsx`'s own percent calc and
      // `fetch-course-card-data.ts`'s `buildCourseCardData` already use (all content items,
      // regardless of status — the curriculum route itself never filters by status either).
      const assignedCourseRows = await request.tenantDb
        .select({ id: courses.id })
        .from(courses)
        .where(and(eq(courses.tenantId, tenantId), ne(courses.status, "archived"), buildAssignmentVisibilityCondition(userId)));
      const assignedCourseIds = assignedCourseRows.map((r) => r.id);

      let completedCourseCount = 0;
      let inProgressCourseCount = 0;
      if (assignedCourseIds.length > 0) {
        const itemRows = await request.tenantDb
          .select({ courseId: contentItems.courseId, status: learnerContentProgress.status })
          .from(contentItems)
          .leftJoin(
            learnerContentProgress,
            and(
              eq(learnerContentProgress.contentItemId, contentItems.id),
              eq(learnerContentProgress.userId, userId),
              eq(learnerContentProgress.tenantId, tenantId),
            ),
          )
          .where(inArray(contentItems.courseId, assignedCourseIds));

        const byCourse = new Map<string, { total: number; completed: number; anyProgress: boolean }>();
        for (const row of itemRows) {
          if (!row.courseId) continue;
          const bucket = byCourse.get(row.courseId) ?? { total: 0, completed: 0, anyProgress: false };
          bucket.total += 1;
          if (row.status === "completed") bucket.completed += 1;
          if (row.status && row.status !== "not_started") bucket.anyProgress = true;
          byCourse.set(row.courseId, bucket);
        }
        for (const courseId of assignedCourseIds) {
          const bucket = byCourse.get(courseId);
          // A course with zero content items yet counts toward neither bucket — there's nothing to
          // have completed or started.
          if (!bucket || bucket.total === 0) continue;
          if (bucket.completed === bucket.total) completedCourseCount++;
          else if (bucket.completed > 0 || bucket.anyProgress) inProgressCourseCount++;
        }
      }
      const assignedCourseCount = assignedCourseIds.length;
      const courseCompletionRate = assignedCourseCount > 0 ? round2((completedCourseCount / assignedCourseCount) * 100) : null;

      // Assessments — every one of this user's own submitted attempts (course-nested or
      // standalone), most-recent first. Reused three ways below: the recent-attempts list (as-is,
      // every attempt), the attempted/average/pass-rate summary (deduped to one — the most
      // recent — attempt per quiz, so retaking a quiz repeatedly doesn't skew the average toward
      // whichever quiz has the most attempts), and category/objective strength (same dedupe).
      const attemptRows = await request.tenantDb
        .select({
          contentItemId: quizAttempts.contentItemId,
          percentScore: quizAttempts.percentScore,
          passed: quizAttempts.passed,
          submittedAt: quizAttempts.submittedAt,
          title: contentItems.title,
          courseId: contentItems.courseId,
          categoryId: courses.categoryId,
          categoryName: courseCategories.name,
          businessObjectiveId: contentItems.businessObjectiveId,
          businessObjectiveTitle: businessObjectives.title,
        })
        .from(quizAttempts)
        .innerJoin(contentItems, eq(contentItems.id, quizAttempts.contentItemId))
        .leftJoin(courses, eq(courses.id, contentItems.courseId))
        .leftJoin(courseCategories, eq(courseCategories.id, courses.categoryId))
        .leftJoin(businessObjectives, eq(businessObjectives.id, contentItems.businessObjectiveId))
        .where(and(eq(quizAttempts.tenantId, tenantId), eq(quizAttempts.userId, userId), eq(quizAttempts.status, "submitted")))
        .orderBy(desc(quizAttempts.submittedAt));

      const latestByContentItem = new Map<string, (typeof attemptRows)[number]>();
      for (const row of attemptRows) {
        // Already ordered newest-first, so the first row seen for a given quiz is its most recent.
        if (!latestByContentItem.has(row.contentItemId)) latestByContentItem.set(row.contentItemId, row);
      }
      const latestAttempts = Array.from(latestByContentItem.values());

      const attemptedCount = latestAttempts.length;
      const averageScorePercent = attemptedCount > 0 ? round2(average(latestAttempts.map((a) => a.percentScore ?? 0))) : null;
      // `passed` is `null` (not `false`) for a quiz with no passing-score threshold configured —
      // that's "not evaluated for pass/fail", not "failed", so it's excluded from both sides of this
      // ratio rather than counted as a fail (which would silently drag the rate toward 0% for a
      // tenant that simply doesn't use pass/fail thresholds). `null` here, same as `averageScorePercent`
      // above, means "nothing to compute this from" — not a fabricated 0%.
      const attemptsWithPassResult = latestAttempts.filter((a) => a.passed !== null);
      const passRate =
        attemptsWithPassResult.length > 0
          ? round2((attemptsWithPassResult.filter((a) => a.passed).length / attemptsWithPassResult.length) * 100)
          : null;
      const recentAttempts = attemptRows.slice(0, 10).map((a) => ({
        contentItemId: a.contentItemId,
        title: a.title,
        percentScore: a.percentScore,
        passed: a.passed,
        submittedAt: a.submittedAt,
      }));

      // Participation — total time is the sum of every one of this user's own progress rows
      // (course-nested or standalone alike, `learner_content_progress` doesn't distinguish); last
      // active is whichever is more recent between their last progress update and their last quiz
      // submission (both already available here with no extra query for the latter).
      const progressRows = await request.tenantDb
        .select({ totalTimeSeconds: learnerContentProgress.totalTimeSeconds, updatedAt: learnerContentProgress.updatedAt })
        .from(learnerContentProgress)
        .where(and(eq(learnerContentProgress.tenantId, tenantId), eq(learnerContentProgress.userId, userId)));

      const totalLearningTimeSeconds = progressRows.reduce((sum, r) => sum + r.totalTimeSeconds, 0);
      let lastActiveAt: Date | null = progressRows.reduce<Date | null>(
        (max, r) => (!max || r.updatedAt > max ? r.updatedAt : max),
        null,
      );
      const lastSubmittedAt = attemptRows[0]?.submittedAt ?? null;
      if (lastSubmittedAt && (!lastActiveAt || lastSubmittedAt > lastActiveAt)) lastActiveAt = lastSubmittedAt;

      // Category strength — course-nested quizzes only (a standalone assessment has no course, so
      // no category). Strongest first.
      const byCategory = new Map<string, { categoryName: string; scores: number[] }>();
      for (const a of latestAttempts) {
        if (!a.courseId || !a.categoryId || !a.categoryName) continue;
        const bucket = byCategory.get(a.categoryId) ?? { categoryName: a.categoryName, scores: [] };
        bucket.scores.push(a.percentScore ?? 0);
        byCategory.set(a.categoryId, bucket);
      }
      const categoryStrength = Array.from(byCategory.entries())
        .map(([categoryId, bucket]) => ({
          categoryId,
          categoryName: bucket.categoryName,
          averageScorePercent: round2(average(bucket.scores)),
          quizzesTaken: bucket.scores.length,
        }))
        .sort((a, b) => b.averageScorePercent - a.averageScorePercent);

      // Business objective strength — the parallel breakdown that also picks up standalone
      // assessments (no `courseId` restriction), same per-quiz-latest input as category strength.
      const byObjective = new Map<string, { title: string; scores: number[] }>();
      for (const a of latestAttempts) {
        if (!a.businessObjectiveId || !a.businessObjectiveTitle) continue;
        const bucket = byObjective.get(a.businessObjectiveId) ?? { title: a.businessObjectiveTitle, scores: [] };
        bucket.scores.push(a.percentScore ?? 0);
        byObjective.set(a.businessObjectiveId, bucket);
      }
      const businessObjectiveStrength = Array.from(byObjective.entries())
        .map(([businessObjectiveId, bucket]) => ({
          businessObjectiveId,
          title: bucket.title,
          averageScorePercent: round2(average(bucket.scores)),
          quizzesTaken: bucket.scores.length,
        }))
        .sort((a, b) => b.averageScorePercent - a.averageScorePercent);

      return {
        success: true,
        data: {
          courses: {
            assignedCount: assignedCourseCount,
            completedCount: completedCourseCount,
            inProgressCount: inProgressCourseCount,
            completionRate: courseCompletionRate,
          },
          assessments: { attemptedCount, averageScorePercent, passRate, recentAttempts },
          participation: { totalLearningTimeSeconds, lastActiveAt, completionRate: courseCompletionRate },
          categoryStrength,
          businessObjectiveStrength,
        },
      };
    },
  );
};

export default tenantProgressRoutes;
