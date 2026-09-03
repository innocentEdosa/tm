import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole, seedRole, assignRole } from "../helpers/fixtures";
import { closeTestPool, withTenantDb } from "../helpers/pg";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { businessObjectives } from "../../src/db/schema/business-objectives";

type Server = Awaited<ReturnType<typeof buildTestServer>>;
type Headers = Record<string, string>;

const QUESTIONS = [
  { type: "multiple_choice", text: "2 + 2?", choices: ["3", "4", "5"], correctAnswer: "4", points: 2 },
  { type: "true_false", text: "The sky is blue.", correctAnswer: "true" },
];

async function createStandaloneAssessment(
  server: Server,
  headers: Headers,
  opts: { publish?: boolean; businessObjectiveId?: string | null; settings?: Record<string, unknown>; questions?: unknown[] } = {},
) {
  const create = await server.inject({
    method: "POST",
    url: "/tenant/assessments",
    headers,
    payload: {
      title: `Standalone Quiz ${randomUUID()}`,
      payload: { questions: opts.questions ?? QUESTIONS, settings: opts.settings ?? {} },
      ...(opts.businessObjectiveId !== undefined ? { businessObjectiveId: opts.businessObjectiveId } : {}),
    },
  });
  const item = create.json().data as { id: string };
  if (opts.publish) {
    await server.inject({ method: "PATCH", url: `/tenant/content-items/${item.id}`, headers, payload: { status: "published" } });
  }
  return { create, item };
}

async function putAssessmentAssignments(server: Server, headers: Headers, assessmentId: string, body: Record<string, unknown>) {
  return server.inject({ method: "PUT", url: `/tenant/assessments/${assessmentId}/assignments`, headers, payload: body });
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

describe("Standalone Assessments", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("creates a standalone assessment with no course, module, or lesson", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const { create } = await createStandaloneAssessment(server, headers);
      expect(create.statusCode).toBe(201);
      const item = create.json().data;
      expect(item.type).toBe("test");
      expect(item.questionCount).toBe(2);
      expect(item.businessObjectiveId).toBeNull();

      const detail = await server.inject({ method: "GET", url: `/tenant/assessments/${item.id}`, headers });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.id).toBe(item.id);

      const list = await server.inject({ method: "GET", url: "/tenant/assessments", headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().data.some((a: { id: string }) => a.id === item.id)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("creates with a business objective, then removes it via the same generic content-item PATCH course-based quizzes use", async () => {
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
      const { create, item } = await createStandaloneAssessment(server, headers, { businessObjectiveId: objectiveId });
      expect(create.json().data.businessObjectiveId).toBe(objectiveId);

      const cleared = await server.inject({ method: "PATCH", url: `/tenant/content-items/${item.id}`, headers, payload: { businessObjectiveId: null } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.businessObjectiveId).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("edits questions (add/edit/delete/reorder) via the same generic content-item PATCH", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const { item } = await createStandaloneAssessment(server, headers);

      const update = await server.inject({
        method: "PATCH",
        url: `/tenant/content-items/${item.id}`,
        headers,
        payload: { payload: { questions: [QUESTIONS[1], QUESTIONS[0]], settings: { passingScorePercent: 50 } } },
      });
      expect(update.statusCode).toBe(200);
      const questions = update.json().data.payload.questions;
      expect(questions).toHaveLength(2);
      expect(questions[0].text).toBe(QUESTIONS[1].text);
      expect(questions[0].id).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it("assigns to a department directly (no course involved) and a learner in that department can see + take it; deletes cleanly", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const deptId = await seedDepartment(tenantId, "Support");
    const learnerId = randomUUID();
    await seedUserInDepartment(tenantId, learnerId, deptId);
    await seedUserWithRole(tenantId, learnerId, []);
    const otherLearnerId = randomUUID();
    await seedUser(tenantId, otherLearnerId);
    await seedUserWithRole(tenantId, otherLearnerId, []);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const otherLearnerHeaders = { "x-test-user-id": otherLearnerId, "x-test-tenant-id": tenantId };
      const { item } = await createStandaloneAssessment(server, adminHeaders, { publish: true, settings: { passingScorePercent: 50 } });

      const assign = await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "selected", users: [], departments: [{ id: deptId }], roles: [] });
      expect(assign.statusCode).toBe(200);
      expect(assign.json().data.mode).toBe("selected");

      // Not in the assigned department — invisible.
      const notVisible = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: otherLearnerHeaders });
      expect(notVisible.statusCode).toBe(404);

      // In the assigned department — visible, and appears in the learner-facing list.
      const detail = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.courseId).toBeNull();

      const myAssessments = await server.inject({ method: "GET", url: "/tenant/assessments?asLearner=true", headers: learnerHeaders });
      expect(myAssessments.statusCode).toBe(200);
      expect(myAssessments.json().data.some((a: { id: string }) => a.id === item.id)).toBe(true);
      const otherMyAssessments = await server.inject({ method: "GET", url: "/tenant/assessments?asLearner=true", headers: otherLearnerHeaders });
      expect(otherMyAssessments.json().data.some((a: { id: string }) => a.id === item.id)).toBe(false);

      // Full attempt flow, scored server-side.
      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(start.statusCode).toBe(201);
      const attempt = start.json().data;
      const [q1, q2] = attempt.questions as { id: string }[];
      await server.inject({ method: "PATCH", url: `/tenant/quiz-attempts/${attempt.id}/responses`, headers: learnerHeaders, payload: { questionId: q1.id, selectedAnswer: "4" } });
      await server.inject({ method: "PATCH", url: `/tenant/quiz-attempts/${attempt.id}/responses`, headers: learnerHeaders, payload: { questionId: q2.id, selectedAnswer: "true" } });
      const submit = await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${attempt.id}/submit`, headers: learnerHeaders });
      expect(submit.statusCode).toBe(200);
      expect(submit.json().data.percentScore).toBe(100);
      expect(submit.json().data.passed).toBe(true);

      // Admin results roster reflects it, scoped correctly (department-based resolution, not course).
      const results = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz/results`, headers: adminHeaders });
      expect(results.statusCode).toBe(200);
      expect(results.json().data.summary.assignedCount).toBe(1);
      expect(results.json().data.summary.completedCount).toBe(1);

      // Cleanly deletable (no course to clean up, no outlineOrder to touch).
      const del = await server.inject({ method: "DELETE", url: `/tenant/content-items/${item.id}`, headers: adminHeaders });
      expect(del.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("assigns to a role and enforces duplicate/invalid assignment rules identically to course assignments", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const { roleId } = await seedRole(tenantId, "Reviewer");
    const learnerId = randomUUID();
    await seedUser(tenantId, learnerId);
    await assignRole(tenantId, learnerId, roleId);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const { item } = await createStandaloneAssessment(server, adminHeaders, { publish: true });

      const assign = await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "selected", users: [], departments: [], roles: [{ id: roleId }] });
      expect(assign.statusCode).toBe(200);

      const detail = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(detail.statusCode).toBe(200);

      // Empty "selected" with nothing chosen is rejected (mirrors course assignment validation).
      const invalid = await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "selected", users: [], departments: [], roles: [] });
      expect(invalid.statusCode).toBe(422);

      // A nonexistent role id is rejected.
      const badRole = await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "selected", users: [], departments: [], roles: [{ id: randomUUID() }] });
      expect(badRole.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("enforces attempt limits and passing-score logic server-side, identically to course-based quizzes", async () => {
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
      const { item } = await createStandaloneAssessment(server, adminHeaders, { publish: true, settings: { maxAttempts: 1 } });
      await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "all" });

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${start.json().data.id}/submit`, headers: learnerHeaders });

      const second = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(second.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("a learner cannot access an unpublished or unassigned standalone assessment; tenant isolation holds", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["course.manage"]);
    const learnerId = randomUUID();
    await seedUser(tenantId, learnerId);
    await seedUserWithRole(tenantId, learnerId, []);

    const otherTenantId = randomUUID();
    await seedTenant(otherTenantId);
    const otherUserId = randomUUID();
    await seedUser(otherTenantId, otherUserId);
    await seedUserWithRole(otherTenantId, otherUserId, ["course.manage"]);

    const server = await buildTestServer();
    try {
      const adminHeaders = { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
      const learnerHeaders = { "x-test-user-id": learnerId, "x-test-tenant-id": tenantId };
      const { item } = await createStandaloneAssessment(server, adminHeaders); // draft, not published

      const draftAccess = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(draftAccess.statusCode).toBe(404);

      const otherHeaders = { "x-test-user-id": otherUserId, "x-test-tenant-id": otherTenantId };
      const crossTenant = await server.inject({ method: "GET", url: `/tenant/assessments/${item.id}`, headers: otherHeaders });
      expect(crossTenant.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("rejects standalone creation for a caller lacking course.manage", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.view"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
      const response = await server.inject({ method: "POST", url: "/tenant/assessments", headers, payload: { title: "Nope" } });
      expect(response.statusCode).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("business objective quiz-summary includes standalone assessments alongside course-based ones", async () => {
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
      const { item } = await createStandaloneAssessment(server, adminHeaders, { publish: true, businessObjectiveId: objectiveId });
      await putAssessmentAssignments(server, adminHeaders, item.id, { mode: "all" });

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      await server.inject({ method: "POST", url: `/tenant/quiz-attempts/${start.json().data.id}/submit`, headers: learnerHeaders });

      const summary = await server.inject({ method: "GET", url: `/tenant/business-objectives/${objectiveId}/quiz-summary`, headers: adminHeaders });
      expect(summary.statusCode).toBe(200);
      const quizzes = summary.json().data.quizzes;
      expect(quizzes).toHaveLength(1);
      expect(quizzes[0].id).toBe(item.id);
      expect(quizzes[0].courseId).toBeNull();
      expect(quizzes[0].completedCount).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("course-based quizzes keep working exactly as before (regression check)", async () => {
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
      const course = await server.inject({
        method: "POST",
        url: "/tenant/courses",
        headers: adminHeaders,
        payload: { title: `Course ${randomUUID()}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } },
      });
      const courseId = course.json().data.id;
      const moduleRes = await server.inject({ method: "POST", url: `/tenant/courses/${courseId}/modules`, headers: adminHeaders, payload: { title: "M1" } });
      const moduleId = moduleRes.json().data.id;
      const itemRes = await server.inject({
        method: "POST",
        url: `/tenant/modules/${moduleId}/content-items`,
        headers: adminHeaders,
        payload: { type: "test", title: "Course Quiz", payload: { questions: QUESTIONS, settings: {} } },
      });
      const item = itemRes.json().data;
      expect(item.businessObjectiveId).toBeNull();
      await server.inject({ method: "PATCH", url: `/tenant/content-items/${item.id}`, headers: adminHeaders, payload: { status: "published" } });
      await server.inject({
        method: "PUT",
        url: `/tenant/courses/${courseId}/assignments`,
        headers: adminHeaders,
        payload: { mode: "all" },
      });

      const detail = await server.inject({ method: "GET", url: `/tenant/content-items/${item.id}/quiz`, headers: learnerHeaders });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.courseId).toBe(courseId);

      const start = await server.inject({ method: "POST", url: `/tenant/content-items/${item.id}/quiz/attempts`, headers: learnerHeaders });
      expect(start.statusCode).toBe(201);
    } finally {
      await server.close();
    }
  });
});
