import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { isLessonModulePublished } from "../courses/learner-curriculum";
import { requireAnyPermission, userHasAnyPermission } from "../permissions/require-permission";
import { contentItems } from "../db/schema/course-content";
import { courses } from "../db/schema/courses";
import { businessObjectives } from "../db/schema/business-objectives";
import { users } from "../db/schema/users";
import { quizAttempts } from "../db/schema/quiz-attempts";
import { learnerContentProgress } from "../db/schema/learner-content-progress";
import {
  isCourseVisibleToCaller,
  isContentItemVisibleToCaller,
  resolveAssignedUserIds,
  resolveAssignedUserIdsForContentItem,
} from "../courses/tenant-course-routes";
import { normalizeAssessmentQuestions, type AssessmentQuestion, type QuizSettings } from "../course-content/content-item-payload-validation";
import { scoreQuizAttempt, sanitizeQuestionsForLearner, type QuizResponseEntry } from "./quiz-scoring";
import { createNotification, truncateForNotification } from "../notifications/notification-service";

type QuizAttemptRow = typeof quizAttempts.$inferSelect;

/**
 * Quiz & Assessment Module — a quiz is a `content_items` row of `type: "test"`; this file adds the
 * learner attempt/scoring/results surface on top of it. Assignment/visibility is entirely reused from
 * `course-content`/`courses` (a quiz inherits its course's assignment); nothing here duplicates that.
 */
const tenantQuizRoutes: FastifyPluginAsync = async (fastify) => {
  async function resolveQuizItem(tenantDb: typeof fastify.db, contentItemId: string) {
    const [item] = await tenantDb.select().from(contentItems).where(and(eq(contentItems.id, contentItemId), eq(contentItems.type, "test")));
    return item ?? null;
  }

  function getSettings(payload: unknown): QuizSettings {
    const settings = (payload as { settings?: QuizSettings } | null)?.settings;
    return settings ?? {};
  }

  function getQuestions(payload: unknown): AssessmentQuestion[] {
    const questions = (payload as { questions?: AssessmentQuestion[] } | null)?.questions;
    return Array.isArray(questions) ? questions : [];
  }

  /** A quiz is reachable by a caller who can see its course — `course.manage` bypasses (so authoring
   * "preview" always works, even against a draft item/no assignment); everyone else needs the same
   * assignment-visibility rule every other course content item already uses. Returns the resolved
   * course row (for its title) alongside the boolean, since every caller of this needs both.
   *
   * Standalone Assessments — a `courseId IS NULL` item has no course to check visibility through at
   * all; it's reachable via its OWN `content_item_id`-scoped assignment rows instead
   * (`isContentItemVisibleToCaller`). `course` is simply `null` for these — the DTO/response layer
   * already treats it as optional. */
  async function resolveAccessibleQuiz(tenantDb: typeof fastify.db, userId: string, contentItemId: string, requirePublished: boolean) {
    const item = await resolveQuizItem(tenantDb, contentItemId);
    if (!item) return { item: null, course: null, canManage: false } as const;
    const canManage = await userHasAnyPermission(tenantDb, userId, ["course.manage"]);
    if (!canManage) {
      const visible = item.courseId ? await isCourseVisibleToCaller(tenantDb, userId, item.courseId) : await isContentItemVisibleToCaller(tenantDb, userId, item.id);
      if (!visible) return { item: null, course: null, canManage: false } as const;
      if (requirePublished && item.status !== "published") return { item: null, course: null, canManage: false } as const;
      // A quiz inside an unpublished module is hidden even if the quiz itself is published.
      if (requirePublished && !(await isLessonModulePublished(tenantDb, item.moduleId))) return { item: null, course: null, canManage: false } as const;
    }
    if (!item.courseId) {
      return { item, course: null, canManage } as const;
    }
    const [course] = await tenantDb.select({ id: courses.id, title: courses.title }).from(courses).where(eq(courses.id, item.courseId));
    return { item, course: course ?? null, canManage } as const;
  }

  function toAttemptDTO(attempt: QuizAttemptRow, revealAnswers: boolean) {
    const questions = attempt.questionsSnapshot as AssessmentQuestion[];
    const expiresAt = attempt.timeLimitSeconds ? new Date(attempt.startedAt.getTime() + attempt.timeLimitSeconds * 1000).toISOString() : null;
    return {
      id: attempt.id,
      contentItemId: attempt.contentItemId,
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      startedAt: attempt.startedAt.toISOString(),
      submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : null,
      expiresAt,
      passingScorePercent: attempt.passingScorePercent,
      questions: sanitizeQuestionsForLearner(questions, revealAnswers),
      responses: attempt.responses as QuizResponseEntry[],
      totalPoints: attempt.totalPoints,
      earnedPoints: attempt.earnedPoints,
      percentScore: attempt.percentScore,
      passed: attempt.passed,
    };
  }

  function toAttemptSummaryDTO(attempt: QuizAttemptRow) {
    return {
      id: attempt.id,
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      startedAt: attempt.startedAt.toISOString(),
      submittedAt: attempt.submittedAt ? attempt.submittedAt.toISOString() : null,
      percentScore: attempt.percentScore,
      passed: attempt.passed,
    };
  }

  // GET /tenant/content-items/:contentItemId/quiz — quiz intro/detail, plus the caller's own
  // attempt-history summary (attempts used, best/last result, an in-progress attempt to resume).
  fastify.get<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/quiz",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { item, course } = await resolveAccessibleQuiz(request.tenantDb, request.user!.id, request.params.contentItemId, true);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const settings = getSettings(item.payload);
      const questionCount = getQuestions(item.payload).length;

      let businessObjective: { id: string; title: string } | null = null;
      if (item.businessObjectiveId) {
        const [objective] = await request.tenantDb
          .select({ id: businessObjectives.id, title: businessObjectives.title })
          .from(businessObjectives)
          .where(eq(businessObjectives.id, item.businessObjectiveId));
        businessObjective = objective ?? null;
      }

      const attempts = await request.tenantDb
        .select()
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, request.user!.id), eq(quizAttempts.contentItemId, item.id)))
        .orderBy(desc(quizAttempts.attemptNumber));

      const inProgress = attempts.find((a) => a.status === "in_progress") ?? null;
      const submitted = attempts.filter((a) => a.status === "submitted");
      const best = submitted.reduce<QuizAttemptRow | null>((acc, a) => (!acc || (a.percentScore ?? 0) > (acc.percentScore ?? 0) ? a : acc), null);
      const last = submitted[0] ?? null;

      return {
        success: true,
        data: {
          id: item.id,
          title: item.title,
          description: item.description,
          status: item.status,
          courseId: course?.id ?? null,
          courseTitle: course?.title ?? null,
          businessObjective,
          questionCount,
          settings,
          attemptsUsed: submitted.length,
          attemptsRemaining: settings.maxAttempts ? Math.max(0, settings.maxAttempts - submitted.length) : null,
          inProgressAttemptId: inProgress?.id ?? null,
          bestAttempt: best ? { id: best.id, percentScore: best.percentScore, passed: best.passed } : null,
          lastAttempt: last
            ? { id: last.id, status: last.status, percentScore: last.percentScore, passed: last.passed, submittedAt: last.submittedAt?.toISOString() ?? null }
            : null,
        },
      };
    },
  );

  // POST /tenant/content-items/quiz-detail — My Assessments' card grid used to fetch each
  // assessment's detail (attempts used, best/last result, in-progress-to-resume) with one
  // `GET .../quiz` request PER assessment (`fetchQuizDetail`,
  // apps/web/.../my-assessments/my-assessments-client.tsx). This single endpoint accepts every
  // visible assessment id from the list at once and answers with 3 batched `IN (...)` queries
  // (courses, business objectives, attempts) instead of up to 3 queries × N assessments — the actual
  // N+1 elimination happens here, not just a relocated fan-out. Mirrors `resolveAccessibleQuiz`'s own
  // per-item visibility/published rule (`requirePublished: true`) exactly, just evaluated across a
  // batch instead of one id.
  fastify.post<{ Body: { contentItemIds?: string[] } }>(
    "/tenant/content-items/quiz-detail",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const requestedIds = Array.from(new Set(request.body?.contentItemIds ?? []));
      if (requestedIds.length === 0) {
        return { success: true, data: {} };
      }
      if (requestedIds.length > 100) {
        return reply.code(422).send({ success: false, message: "A single request supports up to 100 content item ids." });
      }

      const items = await request.tenantDb.select().from(contentItems).where(and(inArray(contentItems.id, requestedIds), eq(contentItems.type, "test")));
      if (items.length === 0) {
        return { success: true, data: {} };
      }

      // Same visibility rule as `resolveAccessibleQuiz` (requirePublished: true) — `course.manage`
      // bypasses (so an author previewing their own unpublished/unassigned work always sees it);
      // everyone else needs the item's own assignment-visibility AND to be published. An id that
      // fails either check is silently dropped rather than failing the whole batch.
      const canManage = await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.manage"]);
      const visibleItems: typeof items = [];
      for (const item of items) {
        if (canManage) {
          visibleItems.push(item);
          continue;
        }
        const visible = item.courseId
          ? await isCourseVisibleToCaller(request.tenantDb, request.user!.id, item.courseId)
          : await isContentItemVisibleToCaller(request.tenantDb, request.user!.id, item.id);
        if (visible && item.status === "published" && (await isLessonModulePublished(request.tenantDb, item.moduleId))) {
          visibleItems.push(item);
        }
      }
      if (visibleItems.length === 0) {
        return { success: true, data: {} };
      }

      const courseIds = Array.from(new Set(visibleItems.map((i) => i.courseId).filter((id): id is string => !!id)));
      const courseRows =
        courseIds.length > 0 ? await request.tenantDb.select({ id: courses.id, title: courses.title }).from(courses).where(inArray(courses.id, courseIds)) : [];
      const courseById = new Map(courseRows.map((c) => [c.id, c]));

      const objectiveIds = Array.from(new Set(visibleItems.map((i) => i.businessObjectiveId).filter((id): id is string => !!id)));
      const objectiveRows =
        objectiveIds.length > 0
          ? await request.tenantDb.select({ id: businessObjectives.id, title: businessObjectives.title }).from(businessObjectives).where(inArray(businessObjectives.id, objectiveIds))
          : [];
      const objectiveById = new Map(objectiveRows.map((o) => [o.id, o]));

      const itemIds = visibleItems.map((i) => i.id);
      const attempts = await request.tenantDb
        .select()
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, request.user!.id), inArray(quizAttempts.contentItemId, itemIds)))
        .orderBy(desc(quizAttempts.attemptNumber));
      const attemptsByItem = new Map<string, QuizAttemptRow[]>();
      for (const a of attempts) {
        const list = attemptsByItem.get(a.contentItemId) ?? [];
        list.push(a);
        attemptsByItem.set(a.contentItemId, list);
      }

      const data: Record<string, unknown> = {};
      for (const item of visibleItems) {
        const itemAttempts = attemptsByItem.get(item.id) ?? [];
        const inProgress = itemAttempts.find((a) => a.status === "in_progress") ?? null;
        const submitted = itemAttempts.filter((a) => a.status === "submitted");
        const best = submitted.reduce<QuizAttemptRow | null>((acc, a) => (!acc || (a.percentScore ?? 0) > (acc.percentScore ?? 0) ? a : acc), null);
        const last = submitted[0] ?? null;
        const settings = getSettings(item.payload);
        const questionCount = getQuestions(item.payload).length;

        data[item.id] = {
          id: item.id,
          title: item.title,
          description: item.description,
          status: item.status,
          courseId: item.courseId,
          courseTitle: item.courseId ? (courseById.get(item.courseId)?.title ?? null) : null,
          businessObjective: item.businessObjectiveId ? (objectiveById.get(item.businessObjectiveId) ?? null) : null,
          questionCount,
          settings,
          attemptsUsed: submitted.length,
          attemptsRemaining: settings.maxAttempts ? Math.max(0, settings.maxAttempts - submitted.length) : null,
          inProgressAttemptId: inProgress?.id ?? null,
          bestAttempt: best ? { id: best.id, percentScore: best.percentScore, passed: best.passed } : null,
          lastAttempt: last
            ? { id: last.id, status: last.status, percentScore: last.percentScore, passed: last.passed, submittedAt: last.submittedAt?.toISOString() ?? null }
            : null,
        };
      }

      return { success: true, data };
    },
  );

  // GET /tenant/content-items/:contentItemId/quiz/attempts — the caller's own attempt history.
  fastify.get<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/quiz/attempts",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { item } = await resolveAccessibleQuiz(request.tenantDb, request.user!.id, request.params.contentItemId, true);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const attempts = await request.tenantDb
        .select()
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, request.user!.id), eq(quizAttempts.contentItemId, item.id)))
        .orderBy(desc(quizAttempts.attemptNumber));
      return { success: true, data: attempts.map(toAttemptSummaryDTO) };
    },
  );

  // POST /tenant/content-items/:contentItemId/quiz/attempts — start a new attempt, or resume an
  // already-in-progress one (never both at once — the partial unique index on the table itself is the
  // hard backstop; this check is just what returns the friendly "resume" response instead of a 409).
  fastify.post<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/quiz/attempts",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { item } = await resolveAccessibleQuiz(request.tenantDb, request.user!.id, request.params.contentItemId, true);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const [existingInProgress] = await request.tenantDb
        .select()
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, request.user!.id), eq(quizAttempts.contentItemId, item.id), eq(quizAttempts.status, "in_progress")));
      if (existingInProgress) {
        return reply.code(200).send({ success: true, data: toAttemptDTO(existingInProgress, false) });
      }

      const questions = getQuestions(item.payload);
      if (questions.length === 0) {
        return reply.code(422).send({ success: false, message: "This quiz has no questions yet" });
      }
      const settings = getSettings(item.payload);

      const priorAttempts = await request.tenantDb
        .select()
        .from(quizAttempts)
        .where(and(eq(quizAttempts.userId, request.user!.id), eq(quizAttempts.contentItemId, item.id)));
      const submittedCount = priorAttempts.filter((a) => a.status === "submitted").length;
      if (settings.maxAttempts && submittedCount >= settings.maxAttempts) {
        return reply.code(422).send({ success: false, message: "No attempts remaining for this quiz" });
      }

      const snapshotQuestions = normalizeAssessmentQuestions(questions, randomUUID) as AssessmentQuestion[];
      const [created] = await request.tenantDb
        .insert(quizAttempts)
        .values({
          tenantId: request.user!.tenantId,
          contentItemId: item.id,
          userId: request.user!.id,
          attemptNumber: priorAttempts.length + 1,
          status: "in_progress",
          timeLimitSeconds: settings.timeLimitMinutes ? settings.timeLimitMinutes * 60 : null,
          passingScorePercent: settings.passingScorePercent ?? null,
          questionsSnapshot: snapshotQuestions,
          responses: snapshotQuestions.map((q) => ({ questionId: q.id, selectedAnswer: null, isCorrect: null, pointsEarned: null })),
        })
        .returning();

      return reply.code(201).send({ success: true, data: toAttemptDTO(created, false) });
    },
  );

  async function loadOwnedOrManagedAttempt(tenantDb: typeof fastify.db, userId: string, attemptId: string) {
    const [attempt] = await tenantDb.select().from(quizAttempts).where(eq(quizAttempts.id, attemptId));
    if (!attempt) return { attempt: null, isOwner: false, canManage: false } as const;
    const isOwner = attempt.userId === userId;
    const canManage = isOwner ? false : await userHasAnyPermission(tenantDb, userId, ["course.view", "course.manage"]);
    return { attempt, isOwner, canManage } as const;
  }

  // GET /tenant/quiz-attempts/:attemptId — self (any status, answers revealed once submitted), or a
  // course.view/course.manage holder viewing any learner's attempt (admin drill-down, always revealed).
  fastify.get<{ Params: { attemptId: string } }>(
    "/tenant/quiz-attempts/:attemptId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { attempt, isOwner, canManage } = await loadOwnedOrManagedAttempt(request.tenantDb, request.user!.id, request.params.attemptId);
      if (!attempt || !(isOwner || canManage)) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const revealAnswers = attempt.status === "submitted" || canManage;
      return { success: true, data: toAttemptDTO(attempt, revealAnswers) };
    },
  );

  // PATCH /tenant/quiz-attempts/:attemptId/responses — save (or change) one question's answer.
  // Self-only, and only while the attempt is still in progress — save-as-you-go, so a refresh/reopen
  // never loses an already-answered question.
  fastify.patch<{ Params: { attemptId: string }; Body: { questionId?: string; selectedAnswer?: string | null } }>(
    "/tenant/quiz-attempts/:attemptId/responses",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const [attempt] = await request.tenantDb.select().from(quizAttempts).where(eq(quizAttempts.id, request.params.attemptId));
      if (!attempt || attempt.userId !== request.user!.id) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (attempt.status !== "in_progress") {
        return reply.code(422).send({ success: false, message: "This attempt has already been submitted" });
      }

      const { questionId, selectedAnswer } = request.body ?? {};
      if (typeof questionId !== "string" || !questionId) {
        return reply.code(400).send({ success: false, message: "questionId is required" });
      }
      if (selectedAnswer !== null && typeof selectedAnswer !== "string") {
        return reply.code(400).send({ success: false, message: "selectedAnswer must be a string or null" });
      }
      const questions = attempt.questionsSnapshot as AssessmentQuestion[];
      if (!questions.some((q) => q.id === questionId)) {
        return reply.code(400).send({ success: false, message: "questionId does not belong to this attempt" });
      }

      const responses = (attempt.responses as QuizResponseEntry[]).map((r) =>
        r.questionId === questionId ? { ...r, selectedAnswer: selectedAnswer ?? null } : r,
      );

      const [updated] = await request.tenantDb
        .update(quizAttempts)
        .set({ responses, updatedAt: new Date() })
        .where(eq(quizAttempts.id, attempt.id))
        .returning();

      return { success: true, data: toAttemptDTO(updated, false) };
    },
  );

  // POST /tenant/quiz-attempts/:attemptId/submit — finalizes and scores an attempt server-side (the
  // ONLY place a quiz is ever scored — never trusted from the client), records the result into the
  // existing `learner_content_progress` row this quiz's content item already uses for every other
  // content type, and notifies the learner their result is ready.
  fastify.post<{ Params: { attemptId: string } }>(
    "/tenant/quiz-attempts/:attemptId/submit",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const [attempt] = await request.tenantDb.select().from(quizAttempts).where(eq(quizAttempts.id, request.params.attemptId));
      if (!attempt || attempt.userId !== request.user!.id) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (attempt.status !== "in_progress") {
        return reply.code(422).send({ success: false, message: "This attempt has already been submitted" });
      }

      const questions = attempt.questionsSnapshot as AssessmentQuestion[];
      const responsesByQuestionId = new Map((attempt.responses as QuizResponseEntry[]).map((r) => [r.questionId, r.selectedAnswer]));
      const score = scoreQuizAttempt(questions, responsesByQuestionId, attempt.passingScorePercent);
      const now = new Date();

      const [updated] = await request.tenantDb
        .update(quizAttempts)
        .set({
          status: "submitted",
          submittedAt: now,
          responses: score.responses,
          totalPoints: score.totalPoints,
          earnedPoints: score.earnedPoints,
          percentScore: score.percentScore,
          passed: score.passed,
          updatedAt: now,
        })
        .where(eq(quizAttempts.id, attempt.id))
        .returning();

      // Reuses the same generic per-content-item progress row every other content type already
      // writes into (`PUT /tenant/content-items/:contentItemId/progress`'s own upsert) — a quiz
      // completion is not a second, parallel "completion" concept.
      const progressStatus = score.passed === false ? "failed" : "completed";
      await request.tenantDb
        .insert(learnerContentProgress)
        .values({
          tenantId: request.user!.tenantId,
          userId: request.user!.id,
          contentItemId: attempt.contentItemId,
          status: progressStatus,
          scoreRaw: score.earnedPoints,
          scoreMin: 0,
          scoreMax: score.totalPoints,
          enteredAt: now,
          exitedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [learnerContentProgress.tenantId, learnerContentProgress.userId, learnerContentProgress.contentItemId],
          set: { status: progressStatus, scoreRaw: score.earnedPoints, scoreMin: 0, scoreMax: score.totalPoints, exitedAt: now, updatedAt: now },
        });

      const [item] = await request.tenantDb
        .select({ title: contentItems.title, courseId: contentItems.courseId })
        .from(contentItems)
        .where(eq(contentItems.id, attempt.contentItemId));
      // Standalone Assessments — no course to deep-link into; routes to the standalone assessment's
      // own learner page instead of the course player.
      const actionUrl = item?.courseId
        ? `/learning/play/${item.courseId}?item=${attempt.contentItemId}`
        : `/learning/my-assessments/${attempt.contentItemId}`;
      await createNotification(request.tenantDb, {
        tenantId: request.user!.tenantId,
        recipientId: request.user!.id,
        type: "quiz_result_available",
        title: "Quiz result available",
        message: `Your result for "${truncateForNotification(item?.title ?? "a quiz")}" is ready: ${score.percentScore}%${score.passed === false ? " (not passed)" : score.passed ? " (passed)" : ""}.`,
        actionUrl,
      });

      return { success: true, data: toAttemptDTO(updated, true) };
    },
  );

  // GET /tenant/content-items/:contentItemId/quiz/results — admin roster: every assigned learner's
  // status/score/attempt count, plus tenant-level summary stats. course.view/course.manage only.
  fastify.get<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/quiz/results",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("course.view", "course.manage")] },
    async (request, reply) => {
      const item = await resolveQuizItem(request.tenantDb, request.params.contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const assignedUserIds = item.courseId
        ? await resolveAssignedUserIds(request.tenantDb, item.courseId)
        : await resolveAssignedUserIdsForContentItem(request.tenantDb, item.id);
      const learnerRows =
        assignedUserIds.length > 0
          ? await request.tenantDb.select({ id: users.id, fullName: users.fullName, email: users.email }).from(users).where(inArray(users.id, assignedUserIds))
          : [];

      const attempts = await request.tenantDb.select().from(quizAttempts).where(eq(quizAttempts.contentItemId, item.id));
      const attemptsByUser = new Map<string, QuizAttemptRow[]>();
      for (const a of attempts) {
        const list = attemptsByUser.get(a.userId) ?? [];
        list.push(a);
        attemptsByUser.set(a.userId, list);
      }

      const learners = learnerRows.map((learner) => {
        const userAttempts = attemptsByUser.get(learner.id) ?? [];
        const submitted = userAttempts.filter((a) => a.status === "submitted");
        const inProgress = userAttempts.some((a) => a.status === "in_progress");
        const best = submitted.reduce<QuizAttemptRow | null>((acc, a) => (!acc || (a.percentScore ?? 0) > (acc.percentScore ?? 0) ? a : acc), null);
        const latest = submitted.sort((a, b) => (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0))[0] ?? null;
        const status: "not_started" | "in_progress" | "completed" = submitted.length > 0 ? "completed" : inProgress ? "in_progress" : "not_started";
        return {
          user: { id: learner.id, fullName: learner.fullName, email: learner.email },
          status,
          attemptsCount: submitted.length,
          bestPercentScore: best?.percentScore ?? null,
          bestPassed: best?.passed ?? null,
          latestAttemptId: latest?.id ?? null,
          latestSubmittedAt: latest?.submittedAt?.toISOString() ?? null,
        };
      });

      const completed = learners.filter((l) => l.status === "completed");
      const withPassResult = completed.filter((l) => l.bestPassed !== null);
      const summary = {
        assignedCount: learners.length,
        notStartedCount: learners.filter((l) => l.status === "not_started").length,
        inProgressCount: learners.filter((l) => l.status === "in_progress").length,
        completedCount: completed.length,
        averagePercentScore:
          completed.length > 0 ? Math.round((completed.reduce((sum, l) => sum + (l.bestPercentScore ?? 0), 0) / completed.length) * 100) / 100 : null,
        passRate: withPassResult.length > 0 ? Math.round((withPassResult.filter((l) => l.bestPassed).length / withPassResult.length) * 10000) / 100 : null,
      };

      return { success: true, data: { summary, learners } };
    },
  );
};

export default tenantQuizRoutes;
