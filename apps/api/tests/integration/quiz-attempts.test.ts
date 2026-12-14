import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantDb } from "../helpers/pg";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { businessObjectives } from "../../src/db/schema/business-objectives";

type Server = Awaited<ReturnType<typeof buildTestServer>>;
type Headers = Record<string, string>;

async function createCourse(server: Server, headers: Headers) {
  const response = await server.inject({
    method: "POST",
    url: "/tenant/courses",
    headers,
    payload: { title: `Course ${randomUUID()}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } },
  });
  return response.json().data as { id: string };
}

async function createModule(server: Server, headers: Headers, courseId: string) {
  const response = await server.inject({ method: "POST", url: `/tenant/courses/${courseId}/modules`, headers, payload: { title: `Module ${randomUUID()}` } });
  return response.json().data as { id: string };
}

const QUESTIONS = [
  { type: "multiple_choice", text: "2 + 2?", choices: ["3", "4", "5"], correctAnswer: "4", points: 2 },
  { type: "true_false", text: "The sky is blue.", correctAnswer: "true" },
];

async function createQuiz(
  server: Server,
  headers: Headers,
  moduleId: string,
  opts: { publish?: boolean; businessObjectiveId?: string | null; settings?: Record<string, unknown>; questions?: unknown[] } = {},
) {
  const create = await server.inject({
    method: "POST",
    url: `/tenant/modules/${moduleId}/content-items`,
    headers,
    payload: {
      type: "test",
      title: `Quiz ${randomUUID()}`,
      payload: { questions: opts.questions ?? QUESTIONS, settings: opts.settings ?? {} },
      ...(opts.businessObjectiveId !== undefined ? { businessObjectiveId: opts.businessObjectiveId } : {}),
    },
  });
  const item = create.json().data as { id: string };
  if (opts.publish) {
    // Learners only reach a quiz whose module is published too (an unpublished module hides everything in it).
    await server.inject({ method: "PATCH", url: `/tenant/modules/${moduleId}`, headers, payload: { status: "published" } });
    await server.inject({ method: "PATCH", url: `/tenant/content-items/${item.id}`, headers, payload: { status: "published" } });
  }
  return { create, item };
}

async function putAssignments(server: Server, headers: Headers, courseId: string, body: Record<string, unknown>) {
  // Learners only ever see a PUBLISHED course (a draft is hidden whatever its assignments say). Publishing
  // happens here — after the content is authored, since editing course content sends an active course back
  // to draft — and right before the learner steps of each test.
  await server.inject({ method: "PATCH", url: `/tenant/courses/${courseId}`, headers, payload: { status: "active" } });
  return server.inject({ method: "PUT", url: `/tenant/courses/${courseId}/assignments`, headers, payload: body });
}

async function seedDepartment(tenantId: string, name: string): Promise<string> {
  return withTenantDb(tenantId, async (db) => {
    const [d] = await db.insert(departments).values({ tenantId, name }).returning({ id: departments.id });
    return d.id;
  });
}

async function seedUserInDepartment(tenantId: string, userId: string, departmentId: string): Promise<void> {
  await withTenantDb(tenantId, async (db) => {
    await db.insert(users).values({ id: userId, tenantId, fullName: "Dept Learner", email: `${userId}@example.com`, departmentId });
  });
}

async function seedBusinessObjective(tenantId: string, ownerDepartmentId: string): Promise<string> {
  return withTenantDb(tenantId, async (db) => {
    const [row] = await db
      .insert(businessObjectives)
      .values({ tenantId, title: `Objective ${randomUUID()}`, ownerDepartmentId, dueDate: "2027-01-01" })
      .returning({ id: businessObjectives.id });
    return row.id;
  });
}

describe("Quiz & Assessment Module", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("creates a quiz without a business objective, backfilling question ids and points", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);
      const module = await createModule(server, headers, course.id);
      const { create } = await createQuiz(server, headers, module.id);

      expect(create.statusCode).toBe(201);
      const item = create.json().data;
      expect(item.businessObjectiveId).toBeNull();
      expect(item.payload.questions).toHaveLength(2);
      for (const q of item.payload.questions) {
        expect(typeof q.id).toBe("string");
        expect(q.id.length).toBeGreaterThan(0);
        expect(typeof q.points).toBe("number");
      }
    } finally {
      await server.close();
    }
  });

  it("creates a quiz with a business objective, then removes the association", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const ownerDeptId = await seedDepartment(tenantId, "Ops");
    const objectiveId = await seedBusinessObjective(tenantId, ownerDeptId);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);
      const module = await createModule(server, headers, course.id);
      const { create, item } = await createQuiz(server, headers, module.id, { businessObjectiveId: objectiveId });
      expect(create.statusCode).toBe(201);
      expect(create.json().data.businessObjectiveId).toBe(objectiveId);

      const cleared = await server.inject({ method: "PATCH", url: `/tenant/content-items/${item.id}`, headers, payload: { businessObjectiveId: null } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.businessObjectiveId).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("rejects a businessObjectiveId on a non-test content item", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const ownerDeptId = await seedDepartment(tenantId, "Ops");
    const objectiveId = await seedBusinessObjective(tenantId, ownerDeptId);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);
      const module = await createModule(server, headers, course.id);
      const response = await server.inject({
        method: "POST",
        url: `/tenant/modules/${module.id}/content-items`,
        headers,
        payload: { type: "article", title: "Article", payload: { body: "hi" }, businessObjectiveId: objectiveId },
      });
      expect(response.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("full learner flow: assigned learner starts an attempt, answers, submits, and gets scored server-side", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const learnerId = randomUUID();
    await seedUser(tenantId, learnerId);
    await seedUserWithRole(tenantId, learnerId, []);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true, settings: { passingScorePercent: 70 } });

      // Assigned to someone else only — invisible to this learner (course assignment reuse works).
      const otherUserId = randomUUID();
      await seedUser(tenantId, otherUserId);
      await putAssignments(server, adminHeaders, course.id, { mode: "selected", users: [{ id: otherUserId }], departments: [], roles: [] });
      const notAssignedYet = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(notAssignedYet.statusCode).toBe(404);

      const assign = await putAssignments(server, adminHeaders, course.id, { mode: "selected", users: [{ id: learnerId }], departments: [], roles: [] });
      expect(assign.statusCode).toBe(200);

      const detail = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.questionCount).toBe(2);
      expect(detail.json().data.attemptsUsed).toBe(0);

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(start.statusCode).toBe(201);
      const attempt = start.json().data;
      expect(attempt.status).toBe("in_progress");
      expect(attempt.questions).toHaveLength(2);
      // Answer key never leaks before submission.
      expect(attempt.questions[0].correctAnswer).toBeUndefined();

      const [q1, q2] = attempt.questions as { id: string }[];
      const answer1 = await server.inject({
        method: "PATCH",
        url: `/tenant/quiz-attempts/${attempt.id}/responses`,
        headers: learnerHeaders,
        payload: { questionId: q1.id, selectedAnswer: "4" },
      });
      expect(answer1.statusCode).toBe(200);
      const answer2 = await server.inject({
        method: "PATCH",
        url: `/tenant/quiz-attempts/${attempt.id}/responses`,
        headers: learnerHeaders,
        payload: { questionId: q2.id, selectedAnswer: "false" }, // wrong
      });
      expect(answer2.statusCode).toBe(200);

      const submit = await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${attempt.id}/submit`, headers: learnerHeaders });
      expect(submit.statusCode).toBe(200);
      const result = submit.json().data;
      expect(result.status).toBe("submitted");
      expect(result.totalPoints).toBe(3); // 2 (mc) + 1 (true_false default)
      expect(result.earnedPoints).toBe(2);
      expect(result.percentScore).toBeCloseTo(66.67, 1);
      expect(result.passed).toBe(false); // below 70% passing score
      // Answers now revealed for the learner's own submitted attempt.
      expect(result.questions[0].correctAnswer).toBe("4");

      // Duplicate submission rejected.
      const resubmit = await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${attempt.id}/submit`, headers: learnerHeaders });
      expect(resubmit.statusCode).toBe(422);

      // Progress row reflects the quiz result via the existing generic progress endpoint.
      const progress = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/progress`, headers: learnerHeaders });
      expect(progress.json().data.status).toBe("failed");
      expect(progress.json().data.scoreRaw).toBe(2);
      expect(progress.json().data.scoreMax).toBe(3);
    } finally {
      await server.close();
    }
  });

  it("enforces maxAttempts server-side and resumes an in-progress attempt instead of duplicating it", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const learnerId = randomUUID();
    await seedUser(tenantId, learnerId);
    await seedUserWithRole(tenantId, learnerId, []);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true, settings: { maxAttempts: 1 } });
      await putAssignments(server, adminHeaders, course.id, { mode: "all" });

      const first = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(first.statusCode).toBe(201);
      const firstAttemptId = first.json().data.id;

      // Starting again while still in progress resumes the SAME attempt.
      const resumed = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json().data.id).toBe(firstAttemptId);

      await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${firstAttemptId}/submit`, headers: learnerHeaders });

      const secondAttempt = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(secondAttempt.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("visibility via department assignment, and admin results roster reflects learner status", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const deptId = await seedDepartment(tenantId, "Support");
    const learnerId = randomUUID();
    await seedUserInDepartment(tenantId, learnerId, deptId);
    await seedUserWithRole(tenantId, learnerId, []);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true });
      await putAssignments(server, adminHeaders, course.id, { mode: "selected", users: [], departments: [{ id: deptId }], roles: [] });

      const detail = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(detail.statusCode).toBe(200);

      const resultsBeforeStart = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz/results`, headers: adminHeaders });
      expect(resultsBeforeStart.statusCode).toBe(200);
      expect(resultsBeforeStart.json().data.summary.assignedCount).toBe(1);
      expect(resultsBeforeStart.json().data.learners[0].status).toBe("not_started");

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      const attempt = start.json().data;
      await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${attempt.id}/submit`, headers: learnerHeaders });

      const resultsAfter = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz/results`, headers: adminHeaders });
      expect(resultsAfter.json().data.summary.completedCount).toBe(1);
      expect(resultsAfter.json().data.learners[0].status).toBe("completed");

      // Admin can drill into the specific attempt with answers revealed.
      const adminAttemptView = await server.inject({ method: "GET", url: `/tenant/quiz-attempts/${attempt.id}`, headers: adminHeaders });
      expect(adminAttemptView.statusCode).toBe(200);
      expect(adminAttemptView.json().data.questions[0].correctAnswer).toBeDefined();
    } finally {
      await server.close();
    }
  });

  it("a learner cannot read another learner's attempt", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const learnerAId = randomUUID();
    await seedUser(tenantId, learnerAId);
    await seedUserWithRole(tenantId, learnerAId, []);
    const learnerBId = randomUUID();
    await seedUser(tenantId, learnerBId);
    await seedUserWithRole(tenantId, learnerBId, []);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerAHeaders = { "x-test-user-id": learnerAId, "x-test-tenant-id": tenantId };
      const learnerBHeaders = { "x-test-user-id": learnerBId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true });
      await putAssignments(server, adminHeaders, course.id, { mode: "all" });

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerAHeaders });
      const attempt = start.json().data;

      const blocked = await server.inject({ method: "GET", url: `/tenant/quiz-attempts/${attempt.id}`, headers: learnerBHeaders });
      expect(blocked.statusCode).toBe(404);

      const blockedPatch = await server.inject({
        method: "PATCH",
        url: `/tenant/quiz-attempts/${attempt.id}/responses`,
        headers: learnerBHeaders,
        payload: { questionId: attempt.questions[0].id, selectedAnswer: "4" },
      });
      expect(blockedPatch.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("business objective quiz-summary reports assigned/completed counts for a linked quiz", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage", "business_objective.manage"]);
    const learnerId = randomUUID();
    await seedUser(tenantId, learnerId);
    await seedUserWithRole(tenantId, learnerId, []);
    const ownerDeptId = await seedDepartment(tenantId, "Ops");
    const objectiveId = await seedBusinessObjective(tenantId, ownerDeptId);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true, businessObjectiveId: objectiveId });
      await putAssignments(server, adminHeaders, course.id, { mode: "all" });

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${start.json().data.id}/submit`, headers: learnerHeaders });

      const summary = await server.inject({ method: "GET", url: `/tenant/business-objectives/${objectiveId}/quiz-summary`, headers: adminHeaders });
      expect(summary.statusCode).toBe(200);
      const quizzes = summary.json().data.quizzes;
      expect(quizzes).toHaveLength(1);
      expect(quizzes[0].id).toBe(item.id);
      expect(quizzes[0].completedCount).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("returns 404 for a cross-tenant quiz or attempt", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);

    const otherTenantId = randomUUID();
    await seedTenant(otherTenantId);
    const otherUserId = randomUUID();
    await seedUser(otherTenantId, otherUserId);
    await seedUserWithRole(otherTenantId, otherUserId, ["course.manage"]);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, adminHeaders);
      const module = await createModule(server, adminHeaders, course.id);
      const { item } = await createQuiz(server, adminHeaders, module.id, { publish: true });
      await putAssignments(server, adminHeaders, course.id, { mode: "all" });

      const otherHeaders = { "x-test-user-id": otherUserId, "x-test-tenant-id": otherTenantId };
      const crossTenant = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: otherHeaders });
      expect(crossTenant.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });
});
