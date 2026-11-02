import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, getTestPool, withTenantDb } from "../helpers/pg";
import { validTnaValues } from "../helpers/tna-values";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { tnaExercises } from "../../src/db/schema/tna-exercises";
import { notifications } from "../../src/db/schema/notifications";
import { tnaAuditEvents } from "../../src/db/schema/tna-audit-events";
import { __setMailSenderForTesting } from "../../src/mail/send-mail";
import { ZeptoMailSender } from "../../src/mail/zeptomail-sender";
import { runTnaScheduledJobs } from "../../src/tna/tna-scheduler";
import { RecordingMailSender } from "../unit/fixtures/recording-mail-sender";

const TOKEN_PATTERN = /token=([a-f0-9]{64})/;

/**
 * The TNA capabilities added after the production-readiness audit: sub-department targeting,
 * request-revision, department-scoped viewing, the department report, exercise-level responses, the
 * audit log, duplicate exercise, and the hourly scheduler (auto-close, reminders, escalation).
 */
describe("TNA: capabilities (revisions, scoped viewing, reports, audit log, duplicate, scheduler)", () => {
  afterEach(() => {
    __setMailSenderForTesting(new ZeptoMailSender());
  });
  afterAll(async () => {
    await closeTestPool();
  });

  /** A tenant with a parent department ("Operations") and a child ("Warehouse"), each with a manager,
   * plus an HR admin (tna.manage), an approver, and an unrelated "Finance" department manager. */
  async function seed() {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const ids = await withTenantDb(tenantId, async (db) => {
      const mk = async (fullName: string, departmentId?: string) => {
        const [u] = await db.insert(users).values({ tenantId, fullName, email: `${randomUUID()}@example.com`, departmentId }).returning({ id: users.id });
        return u.id;
      };
      const opsManagerId = await mk("Ops Manager");
      const warehouseManagerId = await mk("Warehouse Manager");
      const financeManagerId = await mk("Finance Manager");
      const approverId = await mk("Approver");
      const [ops] = await db.insert(departments).values({ tenantId, name: "Operations", managerId: opsManagerId }).returning({ id: departments.id });
      const [warehouse] = await db.insert(departments).values({ tenantId, name: "Warehouse", managerId: warehouseManagerId, parentDepartmentId: ops.id }).returning({ id: departments.id });
      const [finance] = await db.insert(departments).values({ tenantId, name: "Finance", managerId: financeManagerId }).returning({ id: departments.id });
      await db.update(users).set({ departmentId: ops.id }).where(eq(users.id, opsManagerId));
      await db.update(users).set({ departmentId: warehouse.id }).where(eq(users.id, warehouseManagerId));
      await db.update(users).set({ departmentId: finance.id }).where(eq(users.id, financeManagerId));
      return { opsManagerId, warehouseManagerId, financeManagerId, approverId, opsId: ops.id, warehouseId: warehouse.id, financeId: finance.id };
    });

    const recorder = new RecordingMailSender();
    __setMailSenderForTesting(recorder);
    const server = await buildTestServer();
    const h = (userId: string) => ({ "x-test-user-id": userId, "x-test-tenant-id": tenantId });
    return { tenantId, adminId, recorder, server, h, ...ids };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function startExercise(t: Seeded, departmentIds: string[], extra: Record<string, unknown> = {}) {
    const created = await t.server.inject({
      method: "POST",
      url: "/tenant/tna-exercises",
      headers: t.h(t.adminId),
      payload: { title: "Capabilities", endDate: "2099-12-31", targets: departmentIds.map((departmentId) => ({ type: "department", departmentId })), ...extra },
    });
    expect(created.statusCode).toBe(201);
    const exerciseId = created.json().data.id as string;
    const started = await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/start`, headers: t.h(t.adminId) });
    expect(started.statusCode).toBe(200);
    const roster = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments`, headers: t.h(t.adminId) });
    const assignmentOf = (userId: string) => roster.json().data.find((a: { userId: string }) => a.userId === userId)?.id as string | undefined;
    return { exerciseId, assignmentOf, rosterUserIds: roster.json().data.map((a: { userId: string }) => a.userId) as string[] };
  }

  async function submitFor(t: Seeded, assignmentId: string, userId: string, values = validTnaValues()) {
    const started = await t.server.inject({ method: "POST", url: `/tenant/tna-assignments/${assignmentId}/responses`, headers: t.h(userId) });
    const responseId = started.json().data.id as string;
    const submit = await t.server.inject({
      method: "POST",
      url: `/tenant/tna-assignments/${assignmentId}/responses/${responseId}/submit`,
      headers: t.h(userId),
      payload: { values },
    });
    expect(submit.statusCode).toBe(200);
    return responseId;
  }

  it("a department target can include its sub-departments' managers", async () => {
    const t = await seed();
    try {
      const without = await startExercise(t, [t.opsId]);
      expect(without.rosterUserIds.sort()).toEqual([t.opsManagerId].sort());

      const withSub = await startExercise(t, [t.opsId], { includeSubdepartments: true });
      expect(withSub.rosterUserIds.sort()).toEqual([t.opsManagerId, t.warehouseManagerId].sort());
    } finally {
      await t.server.close();
    }
  });

  it("request revision returns a response to its author, clears approvals, and the resubmission loops back to the approvers", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId]);
      const assignmentId = assignmentOf(t.opsManagerId)!;
      const responseId = await submitFor(t, assignmentId, t.opsManagerId);
      const base = `/tenant/tna-responses/${responseId}`;
      await t.server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverId } });
      await t.server.inject({ method: "POST", url: `${base}/approvers/${t.approverId}/approve`, headers: t.h(t.approverId) });

      // Validation and access.
      expect((await t.server.inject({ method: "POST", url: `${base}/request-revision`, headers: t.h(t.approverId), payload: { note: "  " } })).statusCode).toBe(400);
      expect((await t.server.inject({ method: "POST", url: `${base}/request-revision`, headers: t.h(t.financeManagerId), payload: { note: "x" } })).statusCode).toBe(404);

      const emailsBefore = t.recorder.received.length;
      const revise = await t.server.inject({ method: "POST", url: `${base}/request-revision`, headers: t.h(t.approverId), payload: { note: "Add the affected headcount." } });
      expect(revise.statusCode).toBe(200);

      // The author sees it as an editable draft carrying the note; the old approval is gone.
      const mine = await t.server.inject({ method: "GET", url: `/tenant/tna-assignments/${assignmentId}`, headers: t.h(t.opsManagerId) });
      const returned = mine.json().data.responses.find((r: { id: string }) => r.id === responseId);
      expect(returned.status).toBe("draft");
      expect(returned.revisionNote).toBe("Add the affected headcount.");
      expect(returned.approvalStatus).toBe("pending");
      // A returned response can't be approved until it's resubmitted.
      expect((await t.server.inject({ method: "POST", url: `${base}/approvers/${t.approverId}/approve`, headers: t.h(t.approverId) })).statusCode).toBe(409);

      // A fresh no-login link was emailed for the revision, and the author was notified in-app.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(t.recorder.received.length).toBe(emailsBefore + 1);
      expect(t.recorder.received[t.recorder.received.length - 1].text).toMatch(TOKEN_PATTERN);
      const authorNotes = await withTenantDb(t.tenantId, (db) =>
        db.select().from(notifications).where(and(eq(notifications.recipientId, t.opsManagerId), eq(notifications.type, "tna_revision_requested"))),
      );
      expect(authorNotes).toHaveLength(1);

      // Resubmit: back under review, approvers are notified, revision flags cleared.
      const resubmit = await t.server.inject({
        method: "POST",
        url: `/tenant/tna-assignments/${assignmentId}/responses/${responseId}/submit`,
        headers: t.h(t.opsManagerId),
        payload: { values: validTnaValues() },
      });
      expect(resubmit.statusCode).toBe(200);
      const after = await t.server.inject({ method: "GET", url: `/tenant/tna-assignments/${assignmentId}`, headers: t.h(t.opsManagerId) });
      const resubmitted = after.json().data.responses.find((r: { id: string }) => r.id === responseId);
      expect(resubmitted.status).toBe("submitted");
      expect(resubmitted.revisionNote).toBeNull();
      expect(resubmitted.approvalStatus).toBe("under_review");
      const approverNotes = await withTenantDb(t.tenantId, (db) =>
        db.select().from(notifications).where(and(eq(notifications.recipientId, t.approverId), eq(notifications.type, "tna_response_resubmitted"))),
      );
      expect(approverNotes).toHaveLength(1);

      const audit = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/audit-log`, headers: t.h(t.adminId) });
      const actions = audit.json().data.map((e: { action: string }) => e.action);
      expect(actions).toEqual(expect.arrayContaining(["exercise_created", "exercise_started", "response_submitted", "approver_assigned", "response_approved", "revision_requested", "response_resubmitted"]));
    } finally {
      await t.server.close();
    }
  });

  it("request revision is refused while the exercise isn't accepting responses", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId]);
      const responseId = await submitFor(t, assignmentOf(t.opsManagerId)!, t.opsManagerId);
      await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/close`, headers: t.h(t.adminId) });
      const res = await t.server.inject({ method: "POST", url: `/tenant/tna-responses/${responseId}/request-revision`, headers: t.h(t.adminId), payload: { note: "Please fix" } });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toMatch(/isn't accepting responses/);
    } finally {
      await t.server.close();
    }
  });

  it("tna.view.own_department sees only its own department (and sub-departments); never drafts or other departments", async () => {
    const t = await seed();
    try {
      await seedUserWithRole(t.tenantId, t.opsManagerId, ["tna.view.own_department"]);
      const draft = await t.server.inject({
        method: "POST",
        url: "/tenant/tna-exercises",
        headers: t.h(t.adminId),
        payload: { title: "Hidden draft", endDate: "2099-12-31", targets: [{ type: "department", departmentId: t.opsId }] },
      });
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId, t.warehouseId, t.financeId]);
      const warehouseResponse = await submitFor(t, assignmentOf(t.warehouseManagerId)!, t.warehouseManagerId);
      const financeAssignment = assignmentOf(t.financeManagerId)!;
      await submitFor(t, financeAssignment, t.financeManagerId);

      // Lists: started exercises yes, the draft no.
      const list = await t.server.inject({ method: "GET", url: "/tenant/tna-exercises", headers: t.h(t.opsManagerId) });
      expect(list.statusCode).toBe(200);
      const titles = list.json().data.map((e: { title: string }) => e.title);
      expect(titles).toContain("Capabilities");
      expect(titles).not.toContain("Hidden draft");
      expect((await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${draft.json().data.id}`, headers: t.h(t.opsManagerId) })).statusCode).toBe(404);

      // Roster, drill-in, report, responses: own subtree only.
      const roster = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments`, headers: t.h(t.opsManagerId) });
      expect(roster.json().data.map((a: { userId: string }) => a.userId).sort()).toEqual([t.opsManagerId, t.warehouseManagerId].sort());
      expect((await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments/${financeAssignment}`, headers: t.h(t.opsManagerId) })).statusCode).toBe(404);
      expect((await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments/${assignmentOf(t.warehouseManagerId)}`, headers: t.h(t.opsManagerId) })).statusCode).toBe(200);

      const report = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/report`, headers: t.h(t.opsManagerId) });
      expect(report.json().data.scoped).toBe(true);
      expect(report.json().data.byDepartment.map((d: { departmentName: string }) => d.departmentName).sort()).toEqual(["Operations", "Warehouse"]);
      const responses = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/responses`, headers: t.h(t.opsManagerId) });
      expect(responses.json().data).toHaveLength(1);

      // Read-only plus comment: can discuss a response in scope, can't approve or see the audit log.
      const comment = await t.server.inject({ method: "POST", url: `/tenant/tna-responses/${warehouseResponse}/comments`, headers: t.h(t.opsManagerId), payload: { body: "Noted" } });
      expect(comment.statusCode).toBe(201);
      expect((await t.server.inject({ method: "POST", url: `/tenant/tna-responses/${warehouseResponse}/approvers/${t.opsManagerId}/approve`, headers: t.h(t.opsManagerId) })).statusCode).toBe(404);
      expect((await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/audit-log`, headers: t.h(t.opsManagerId) })).statusCode).toBe(403);
      expect((await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/close`, headers: t.h(t.opsManagerId) })).statusCode).toBe(403);
    } finally {
      await t.server.close();
    }
  });

  it("the report summarizes participation, approval and answers by department; the responses endpoint feeds the export", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId, t.financeId]);
      const responseId = await submitFor(t, assignmentOf(t.opsManagerId)!, t.opsManagerId, validTnaValues({ priority: "High", skill_gap: "Forecasting" }));
      await submitFor(t, assignmentOf(t.financeManagerId)!, t.financeManagerId, validTnaValues({ priority: "High", skill_gap: "forecasting" }));
      await t.server.inject({ method: "POST", url: `/tenant/tna-responses/${responseId}/approvers/${t.adminId}/approve`, headers: t.h(t.adminId) });

      const report = (await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/report`, headers: t.h(t.adminId) })).json().data;
      expect(report.scoped).toBe(false);
      expect(report.participation).toEqual({ assigned: 2, responded: 2, completionPercent: 100 });
      expect(report.approval.approved).toBe(1);
      const ops = report.byDepartment.find((d: { departmentName: string }) => d.departmentName === "Operations");
      expect(ops).toMatchObject({ assigned: 1, responded: 1, responses: 1, approved: 1 });
      expect(report.byPriority).toEqual([{ label: "High", count: 2 }]);
      // Skill gaps are tallied case-insensitively.
      expect(report.topSkillGaps[0]).toEqual({ label: "forecasting", count: 2 });

      const responses = (await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/responses`, headers: t.h(t.adminId) })).json();
      expect(responses.truncated).toBe(false);
      expect(responses.data).toHaveLength(2);
      expect(responses.data[0].values.skill_gap).toBeDefined();
    } finally {
      await t.server.close();
    }
  });

  it("the audit log is append-only history for managers: deadline changes, roster changes and who did them", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId]);
      await t.server.inject({ method: "PATCH", url: `/tenant/tna-exercises/${exerciseId}`, headers: t.h(t.adminId), payload: { endDate: "2099-06-30" } });
      const added = await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/assignments`, headers: t.h(t.adminId), payload: { userId: t.approverId } });
      await t.server.inject({ method: "DELETE", url: `/tenant/tna-assignments/${added.json().data.id}`, headers: t.h(t.adminId) });
      expect(assignmentOf(t.opsManagerId)).toBeDefined();

      const audit = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/audit-log?page=1&pageSize=50`, headers: t.h(t.adminId) });
      expect(audit.statusCode).toBe(200);
      const events = audit.json().data as { action: string; actorName: string; details: Record<string, unknown> }[];
      const deadline = events.find((e) => e.action === "exercise_deadline_changed");
      expect(deadline?.details).toEqual({ from: "2099-12-31", to: "2099-06-30" });
      expect(deadline?.actorName).toBe(events.find((e) => e.action === "exercise_started")?.actorName);
      expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["participant_added", "participant_removed"]));
      // Newest first.
      expect(events[events.length - 1].action).toBe("exercise_created");

      // The table is append-only for the app role.
      await expect(withTenantDb(t.tenantId, (db) => db.delete(tnaAuditEvents).where(eq(tnaAuditEvents.tnaExerciseId, exerciseId)))).rejects.toThrow();
    } finally {
      await t.server.close();
    }
  });

  it("duplicating an exercise makes a fresh draft with the same targeting and a new deadline", async () => {
    const t = await seed();
    try {
      const { exerciseId } = await startExercise(t, [t.opsId], { includeSubdepartments: true });
      expect((await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/duplicate`, headers: t.h(t.opsManagerId) })).statusCode).toBe(403);
      expect((await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/duplicate`, headers: t.h(t.adminId), payload: { endDate: "2020-01-01" } })).statusCode).toBe(400);

      const dup = await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/duplicate`, headers: t.h(t.adminId), payload: { endDate: "2099-09-30" } });
      expect(dup.statusCode).toBe(201);
      const copy = (await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${dup.json().data.id}`, headers: t.h(t.adminId) })).json().data;
      expect(copy).toMatchObject({ title: "Capabilities (copy)", status: "draft", endDate: "2099-09-30", includeSubdepartments: true });
      expect(copy.targets).toHaveLength(1);
      expect(copy.progress.assigned).toBe(2);
      expect(copy.progress.submitted).toBe(0);
    } finally {
      await t.server.close();
    }
  });

  it("scheduler: reminds once, escalates to HR on the deadline day, then auto-closes after it — idempotently", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId]);
      await withTenantDb(t.tenantId, (db) => db.update(tnaExercises).set({ endDate: "2030-06-12" }).where(eq(tnaExercises.id, exerciseId)));
      const pool = getTestPool();
      const only = { tenantIds: [t.tenantId] };
      const emailsAtStart = t.recorder.received.length;
      const reminderCount = (type: string, userId: string) =>
        withTenantDb(t.tenantId, async (db) => (await db.select().from(notifications).where(and(eq(notifications.recipientId, userId), eq(notifications.type, type)))).length);

      // 2 days before: a "due soon" reminder (in-app + email), exactly once.
      const first = await runTnaScheduledJobs(pool, new Date("2030-06-10T12:00:00Z"), only);
      expect(first).toMatchObject({ reminders: 1, escalations: 0, autoClosed: 0 });
      const again = await runTnaScheduledJobs(pool, new Date("2030-06-10T18:00:00Z"), only);
      expect(again).toMatchObject({ reminders: 0, escalations: 0, autoClosed: 0 });
      expect(await reminderCount("tna_reminder", t.opsManagerId)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(t.recorder.received.length).toBe(emailsAtStart + 1);

      // Someone who has responded is never reminded again.
      // Deadline day: another reminder for the still-pending participant plus one HR escalation.
      const dueToday = await runTnaScheduledJobs(pool, new Date("2030-06-12T09:00:00Z"), only);
      expect(dueToday).toMatchObject({ reminders: 1, escalations: 1, autoClosed: 0 });
      expect(await reminderCount("tna_reminder", t.opsManagerId)).toBe(2);
      expect(await reminderCount("tna_deadline_escalation", t.adminId)).toBe(1);

      // Participant responds; the day after the deadline the exercise closes by itself.
      await withTenantDb(t.tenantId, (db) => db.update(tnaExercises).set({ endDate: "2030-06-12" }).where(eq(tnaExercises.id, exerciseId)));
      const afterDeadline = await runTnaScheduledJobs(pool, new Date("2030-06-13T09:00:00Z"), only);
      expect(afterDeadline).toMatchObject({ autoClosed: 1 });
      const [closed] = await withTenantDb(t.tenantId, (db) => db.select({ status: tnaExercises.status }).from(tnaExercises).where(eq(tnaExercises.id, exerciseId)));
      expect(closed.status).toBe("closed");
      expect(await reminderCount("tna_exercise_auto_closed", t.adminId)).toBe(1);
      const repeat = await runTnaScheduledJobs(pool, new Date("2030-06-13T10:00:00Z"), only);
      expect(repeat).toMatchObject({ autoClosed: 0, reminders: 0 });

      const audit = await t.server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/audit-log`, headers: t.h(t.adminId) });
      const autoClosed = audit.json().data.find((e: { action: string }) => e.action === "exercise_auto_closed");
      expect(autoClosed.actorName).toBeNull();
      expect(assignmentOf(t.opsManagerId)).toBeDefined();
    } finally {
      await t.server.close();
    }
  });

  it("scheduler: a participant who already responded gets no reminder, and two sweeps at once don't double-send", async () => {
    const t = await seed();
    try {
      const { exerciseId, assignmentOf } = await startExercise(t, [t.opsId, t.financeId]);
      await submitFor(t, assignmentOf(t.opsManagerId)!, t.opsManagerId);
      await withTenantDb(t.tenantId, (db) => db.update(tnaExercises).set({ endDate: "2030-07-02" }).where(eq(tnaExercises.id, exerciseId)));
      const pool = getTestPool();
      const now = new Date("2030-07-01T12:00:00Z");
      const results = await Promise.all([
        runTnaScheduledJobs(pool, now, { tenantIds: [t.tenantId] }),
        runTnaScheduledJobs(pool, now, { tenantIds: [t.tenantId] }),
      ]);
      // One of them may bail out on the advisory lock (null); together they send exactly one reminder.
      const sent = results.reduce((sum, r) => sum + (r?.reminders ?? 0), 0);
      expect(sent).toBe(1);
      const opsReminders = await withTenantDb(t.tenantId, async (db) => (await db.select().from(notifications).where(and(eq(notifications.recipientId, t.opsManagerId), eq(notifications.type, "tna_reminder")))).length);
      expect(opsReminders).toBe(0);
    } finally {
      await t.server.close();
    }
  });
});
