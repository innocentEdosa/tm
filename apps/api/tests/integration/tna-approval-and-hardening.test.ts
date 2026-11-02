import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { eq, and } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantDb, withTenantTransaction } from "../helpers/pg";
import { validTnaValues } from "../helpers/tna-values";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { tnaExercises } from "../../src/db/schema/tna-exercises";
import { tnaAssignments } from "../../src/db/schema/tna-assignments";
import { notifications } from "../../src/db/schema/notifications";
import { runInSavepoint } from "../../src/db/run-in-savepoint";
import { __setMailSenderForTesting } from "../../src/mail/send-mail";
import { ZeptoMailSender } from "../../src/mail/zeptomail-sender";
import { RecordingMailSender } from "../unit/fixtures/recording-mail-sender";

const TOKEN_PATTERN = /token=([a-f0-9]{64})/;

/**
 * Covers what the TNA audit flagged as untested or defective: approval/reopen/comment rules, the
 * shared on-submit step (default approver for session AND magic-link submissions), compare-and-set
 * lifecycle transitions, deadline and draft validation, concurrency, public-route hardening, roster
 * pagination, and the notification savepoint that stops a failed notification rolling back a
 * business write.
 */
describe("TNA: approvals, hardening and audit fixes", () => {
  afterEach(() => {
    __setMailSenderForTesting(new ZeptoMailSender());
  });
  afterAll(async () => {
    await closeTestPool();
  });

  async function seed(options: { creatorIsParticipant?: boolean } = {}) {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    await seedUser(tenantId, adminId);
    await seedUserWithRole(tenantId, adminId, ["tna.manage"]);

    const ids = await withTenantDb(tenantId, async (db) => {
      const mk = async (fullName: string) => {
        const [u] = await db.insert(users).values({ tenantId, fullName, email: `${randomUUID()}@example.com` }).returning({ id: users.id });
        return u.id;
      };
      const managerId = await mk("Participant Manager");
      const approverId = await mk("Approver");
      const outsiderId = await mk("Outsider");
      const [dept] = await db.insert(departments).values({ tenantId, name: `Dept ${randomUUID()}`, managerId }).returning({ id: departments.id });
      return { managerId, approverId, outsiderId, deptId: dept.id };
    });

    const recorder = new RecordingMailSender();
    __setMailSenderForTesting(recorder);

    const server = await buildTestServer();
    const h = (userId: string) => ({ "x-test-user-id": userId, "x-test-tenant-id": tenantId });
    // When the creator is also the participant, create the exercise as the manager (who then needs tna.manage).
    const creatorId = options.creatorIsParticipant ? ids.managerId : adminId;
    if (options.creatorIsParticipant) await seedUserWithRole(tenantId, ids.managerId, ["tna.manage"]);

    const created = await server.inject({
      method: "POST",
      url: "/tenant/tna-exercises",
      headers: h(creatorId),
      payload: { title: "Audit Exercise", endDate: "2099-12-31", targets: [{ type: "department", departmentId: ids.deptId }] },
    });
    const exerciseId = created.json().data.id as string;
    const started = await server.inject({ method: "POST", url: `/tenant/tna-exercises/${exerciseId}/start`, headers: h(creatorId) });
    expect(started.statusCode).toBe(200);

    const roster = await server.inject({ method: "GET", url: `/tenant/tna-exercises/${exerciseId}/assignments`, headers: h(adminId) });
    const assignmentId = roster.json().data.find((a: { userId: string }) => a.userId === ids.managerId).id as string;
    return { tenantId, adminId, creatorId, exerciseId, assignmentId, recorder, server, h, ...ids };
  }

  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function submitResponse(t: Seeded) {
    const started = await t.server.inject({ method: "POST", url: `/tenant/tna-assignments/${t.assignmentId}/responses`, headers: t.h(t.managerId) });
    const responseId = started.json().data.id as string;
    const submit = await t.server.inject({
      method: "POST",
      url: `/tenant/tna-assignments/${t.assignmentId}/responses/${responseId}/submit`,
      headers: t.h(t.managerId),
      payload: { values: validTnaValues() },
    });
    expect(submit.statusCode).toBe(200);
    return responseId;
  }

  it("routes a submitted response to the exercise creator by default — via the session AND the magic link", async () => {
    const t = await seed();
    try {
      const sessionResponseId = await submitResponse(t);
      const sessionApprovers = await t.server.inject({ method: "GET", url: `/tenant/tna-responses/${sessionResponseId}/approvers`, headers: t.h(t.adminId) });
      expect(sessionApprovers.json().data.map((a: { userId: string }) => a.userId)).toEqual([t.adminId]);

      // The magic-link submit used to skip the default approver entirely.
      const token = t.recorder.received[0].text.match(TOKEN_PATTERN)![1];
      const subdomain = `test-${t.tenantId}`;
      const started = await t.server.inject({ method: "POST", url: `/public/tna-assignments/responses?token=${token}&subdomain=${subdomain}` });
      const linkResponseId = started.json().data.id as string;
      const submit = await t.server.inject({
        method: "POST",
        url: `/public/tna-assignments/responses/${linkResponseId}/submit?token=${token}&subdomain=${subdomain}`,
        payload: { values: validTnaValues() },
      });
      expect(submit.statusCode).toBe(200);
      const linkApprovers = await t.server.inject({ method: "GET", url: `/tenant/tna-responses/${linkResponseId}/approvers`, headers: t.h(t.adminId) });
      expect(linkApprovers.json().data.map((a: { userId: string }) => a.userId)).toEqual([t.adminId]);
    } finally {
      await t.server.close();
    }
  });

  it("does not auto-assign the creator as approver when they are also the participant", async () => {
    const t = await seed({ creatorIsParticipant: true });
    try {
      const responseId = await submitResponse(t);
      const approvers = await t.server.inject({ method: "GET", url: `/tenant/tna-responses/${responseId}/approvers`, headers: t.h(t.managerId) });
      expect(approvers.json().data).toEqual([]);
    } finally {
      await t.server.close();
    }
  });

  it("approval: all approvers must approve, only for themselves; reopen resets and notifies the participant", async () => {
    const t = await seed();
    try {
      const responseId = await submitResponse(t);
      const base = `/tenant/tna-responses/${responseId}`;

      const assign = await t.server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverId } });
      expect(assign.statusCode).toBe(201);
      // The author of a response can't review it.
      const self = await t.server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.managerId } });
      expect(self.statusCode).toBe(422);

      const onBehalf = await t.server.inject({ method: "POST", url: `${base}/approvers/${t.approverId}/approve`, headers: t.h(t.adminId) });
      expect(onBehalf.statusCode).toBe(404);
      const adminApproves = await t.server.inject({ method: "POST", url: `${base}/approvers/${t.adminId}/approve`, headers: t.h(t.adminId) });
      expect(adminApproves.json().data.approvalStatus).toBe("under_review");
      const approverApproves = await t.server.inject({ method: "POST", url: `${base}/approvers/${t.approverId}/approve`, headers: t.h(t.approverId) });
      expect(approverApproves.json().data.approvalStatus).toBe("approved");

      const reopen = await t.server.inject({ method: "POST", url: `${base}/reopen`, headers: t.h(t.adminId) });
      expect(reopen.statusCode).toBe(200);
      const reopened = await withTenantDb(t.tenantId, (db) =>
        db.select().from(notifications).where(and(eq(notifications.recipientId, t.managerId), eq(notifications.type, "tna_response_reopened"))),
      );
      expect(reopened).toHaveLength(1);
    } finally {
      await t.server.close();
    }
  });

  it("flags a deactivated approver, and blocks approvals and comments once the exercise is committed", async () => {
    const t = await seed();
    try {
      const responseId = await submitResponse(t);
      const base = `/tenant/tna-responses/${responseId}`;
      await t.server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverId } });
      await withTenantDb(t.tenantId, (db) => db.update(users).set({ archivedAt: new Date() }).where(eq(users.id, t.approverId)));
      const list = await t.server.inject({ method: "GET", url: `${base}/approvers`, headers: t.h(t.adminId) });
      expect(list.json().data.find((a: { userId: string }) => a.userId === t.approverId).isActive).toBe(false);

      await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${t.exerciseId}/close`, headers: t.h(t.adminId) });
      await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${t.exerciseId}/begin-review`, headers: t.h(t.adminId) });
      const commit = await t.server.inject({
        method: "POST",
        url: `/tenant/tna-exercises/${t.exerciseId}/commit`,
        headers: t.h(t.adminId),
        payload: { confirmDespitePending: true },
      });
      expect(commit.statusCode).toBe(200);

      const comment = await t.server.inject({ method: "POST", url: `${base}/comments`, headers: t.h(t.adminId), payload: { body: "Too late" } });
      expect(comment.statusCode).toBe(409);
      const adminApproves = await t.server.inject({ method: "POST", url: `${base}/approvers/${t.adminId}/approve`, headers: t.h(t.adminId) });
      expect(adminApproves.statusCode).toBe(409);
    } finally {
      await t.server.close();
    }
  });

  it("comments: threaded one level; outsiders get 404", async () => {
    const t = await seed();
    try {
      const responseId = await submitResponse(t);
      const base = `/tenant/tna-responses/${responseId}/comments`;
      expect((await t.server.inject({ method: "GET", url: base, headers: t.h(t.outsiderId) })).statusCode).toBe(404);
      const top = await t.server.inject({ method: "POST", url: base, headers: t.h(t.adminId), payload: { body: "Question" } });
      expect(top.statusCode).toBe(201);
      const reply = await t.server.inject({ method: "POST", url: base, headers: t.h(t.adminId), payload: { body: "Follow-up", parentCommentId: top.json().data.id } });
      expect(reply.statusCode).toBe(201);
      const nested = await t.server.inject({ method: "POST", url: base, headers: t.h(t.adminId), payload: { body: "x", parentCommentId: reply.json().data.id } });
      expect(nested.statusCode).toBe(422);
    } finally {
      await t.server.close();
    }
  });

  it("lifecycle transitions are compare-and-set: a second Start is rejected and leaves the participant's link intact", async () => {
    const t = await seed();
    try {
      const before = await withTenantDb(t.tenantId, (db) => db.select({ hash: tnaAssignments.magicLinkTokenHash }).from(tnaAssignments).where(eq(tnaAssignments.id, t.assignmentId)));
      const again = await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${t.exerciseId}/start`, headers: t.h(t.adminId) });
      expect(again.statusCode).toBe(409);
      const after = await withTenantDb(t.tenantId, (db) => db.select({ hash: tnaAssignments.magicLinkTokenHash }).from(tnaAssignments).where(eq(tnaAssignments.id, t.assignmentId)));
      expect(after[0].hash).toBe(before[0].hash);
      expect(t.recorder.received).toHaveLength(1);

      // Two simultaneous Closes: exactly one wins.
      const [a, b] = await Promise.all([
        t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${t.exerciseId}/close`, headers: t.h(t.adminId) }),
        t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${t.exerciseId}/close`, headers: t.h(t.adminId) }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    } finally {
      await t.server.close();
    }
  });

  it("rejects a past deadline on create, on a draft edit, and at Start", async () => {
    const t = await seed();
    try {
      const create = await t.server.inject({
        method: "POST",
        url: "/tenant/tna-exercises",
        headers: t.h(t.adminId),
        payload: { title: "Late", endDate: "2020-01-01", targetsAllDepartments: true },
      });
      expect(create.statusCode).toBe(400);

      const draft = await t.server.inject({
        method: "POST",
        url: "/tenant/tna-exercises",
        headers: t.h(t.adminId),
        payload: { title: "Draft", endDate: "2099-12-31", targets: [{ type: "department", departmentId: t.deptId }] },
      });
      const draftId = draft.json().data.id;
      const edit = await t.server.inject({ method: "PATCH", url: `/tenant/tna-exercises/${draftId}`, headers: t.h(t.adminId), payload: { endDate: "2020-01-01" } });
      expect(edit.statusCode).toBe(400);

      await withTenantDb(t.tenantId, (db) => db.update(tnaExercises).set({ endDate: "2020-01-01" }).where(eq(tnaExercises.id, draftId)));
      const start = await t.server.inject({ method: "POST", url: `/tenant/tna-exercises/${draftId}/start`, headers: t.h(t.adminId) });
      expect(start.statusCode).toBe(422);

      const longTitle = await t.server.inject({
        method: "POST",
        url: "/tenant/tna-exercises",
        headers: t.h(t.adminId),
        payload: { title: "x".repeat(201), endDate: "2099-12-31", targetsAllDepartments: true },
      });
      expect(longTitle.statusCode).toBe(400);
    } finally {
      await t.server.close();
    }
  });

  it("draft saves enforce answer types and a size cap; two simultaneous 'add response' calls share one draft", async () => {
    const t = await seed();
    try {
      const [first, second] = await Promise.all([
        t.server.inject({ method: "POST", url: `/tenant/tna-assignments/${t.assignmentId}/responses`, headers: t.h(t.managerId) }),
        t.server.inject({ method: "POST", url: `/tenant/tna-assignments/${t.assignmentId}/responses`, headers: t.h(t.managerId) }),
      ]);
      expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
      expect(first.json().data.id).toBe(second.json().data.id);
      const responseId = first.json().data.id;
      const url = `/tenant/tna-assignments/${t.assignmentId}/responses/${responseId}`;

      const wrongType = await t.server.inject({ method: "PATCH", url, headers: t.h(t.managerId), payload: { values: { skill_gap: 123 } } });
      expect(wrongType.statusCode).toBe(422);
      const tooBig = await t.server.inject({ method: "PATCH", url, headers: t.h(t.managerId), payload: { values: { skill_gap: "x".repeat(250_000) } } });
      expect(tooBig.statusCode).toBe(422);
      const fine = await t.server.inject({ method: "PATCH", url, headers: t.h(t.managerId), payload: { values: { skill_gap: "Partial" } } });
      expect(fine.statusCode).toBe(200);
    } finally {
      await t.server.close();
    }
  });

  it("public link: no emails in people search, rate limited, and the admin drill-in checks the exercise id", async () => {
    const t = await seed();
    try {
      const token = t.recorder.received[0].text.match(TOKEN_PATTERN)![1];
      const subdomain = `test-${t.tenantId}`;
      const search = await t.server.inject({ method: "GET", url: `/public/tna-assignments/people-search?token=${token}&subdomain=${subdomain}&search=Participant` });
      expect(search.statusCode).toBe(200);
      expect(search.json().data.length).toBeGreaterThan(0);
      for (const person of search.json().data) expect(person.sublabel).toBeUndefined();

      let limited = false;
      for (let i = 0; i < 40 && !limited; i++) {
        const res = await t.server.inject({ method: "GET", url: `/public/tna-assignments/people-search?token=${token}&subdomain=${subdomain}&search=Participant` });
        limited = res.statusCode === 429;
      }
      expect(limited).toBe(true);

      const wrongExercise = await t.server.inject({
        method: "GET",
        url: `/tenant/tna-exercises/${randomUUID()}/assignments/${t.assignmentId}`,
        headers: t.h(t.adminId),
      });
      expect(wrongExercise.statusCode).toBe(404);
      const rightExercise = await t.server.inject({
        method: "GET",
        url: `/tenant/tna-exercises/${t.exerciseId}/assignments/${t.assignmentId}`,
        headers: t.h(t.adminId),
      });
      expect(rightExercise.statusCode).toBe(200);
    } finally {
      await t.server.close();
    }
  });

  it("roster supports server-side search, status filter and pagination", async () => {
    const t = await seed();
    try {
      const base = `/tenant/tna-exercises/${t.exerciseId}/assignments`;
      const all = await t.server.inject({ method: "GET", url: base, headers: t.h(t.adminId) });
      expect(all.json().pagination).toBeUndefined();

      const paged = await t.server.inject({ method: "GET", url: `${base}?page=1&pageSize=1`, headers: t.h(t.adminId) });
      expect(paged.json().pagination).toEqual({ page: 1, pageSize: 1, total: 1 });
      const found = await t.server.inject({ method: "GET", url: `${base}?page=1&search=Participant`, headers: t.h(t.adminId) });
      expect(found.json().data).toHaveLength(1);
      const none = await t.server.inject({ method: "GET", url: `${base}?page=1&search=nobody-here`, headers: t.h(t.adminId) });
      expect(none.json().data).toHaveLength(0);
      const submitted = await t.server.inject({ method: "GET", url: `${base}?page=1&status=submitted`, headers: t.h(t.adminId) });
      expect(submitted.json().data).toHaveLength(0);
    } finally {
      await t.server.close();
    }
  });

  it("a failed notification write is rolled back on its own and never takes the business write with it", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);

    await withTenantTransaction(tenantId, async (client) => {
      const db = drizzle(client);
      // A business write...
      await db.insert(departments).values({ tenantId, name: "Kept department" });
      // ...then a notification insert that fails at the database level (recipient doesn't exist → FK violation).
      const result = await runInSavepoint(db, "expected failure in test", () =>
        db.insert(notifications).values({ tenantId, recipientId: randomUUID(), type: "tna_response_commented", title: "t", message: "m" }),
      );
      expect(result).toBeUndefined();
      // The transaction is still healthy: later statements work and the COMMIT keeps the business write.
      await db.insert(departments).values({ tenantId, name: "Second department" });
    });

    const kept = await withTenantDb(tenantId, (db) => db.select({ name: departments.name }).from(departments));
    expect(kept.map((d) => d.name).sort()).toEqual(["Kept department", "Second department"]);
  });
});
