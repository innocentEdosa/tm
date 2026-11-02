import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantDb } from "../helpers/pg";
import { departments } from "../../src/db/schema/departments";
import { users } from "../../src/db/schema/users";
import { trainingNeeds } from "../../src/db/schema/training-needs";

async function seedRequest(status: "draft" | "submitted" = "submitted") {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  const ids = await withTenantDb(tenantId, async (db) => {
    const [dept] = await db.insert(departments).values({ tenantId, name: `Dept ${randomUUID()}` }).returning({ id: departments.id });
    const mk = async (fullName: string) => {
      const [u] = await db.insert(users).values({ tenantId, fullName, email: `${randomUUID()}@example.com` }).returning({ id: users.id });
      return u.id;
    };
    const creatorId = await mk("Creator");
    const adminId = await mk("Admin");
    const approverAId = await mk("Approver A");
    const approverBId = await mk("Approver B");
    const outsiderId = await mk("Outsider");
    const [entry] = await db
      .insert(trainingNeeds)
      .values({ tenantId, departmentId: dept.id, title: "Leadership Training", priority: "high", status, createdByUserId: creatorId, submittedAt: new Date() })
      .returning({ id: trainingNeeds.id });
    return { creatorId, adminId, approverAId, approverBId, outsiderId, trainingNeedId: entry.id };
  });
  await seedUserWithRole(tenantId, ids.adminId, ["training_request.manage.all"]);
  const h = (userId: string) => ({ "x-test-user-id": userId, "x-test-tenant-id": tenantId });
  return { tenantId, h, ...ids };
}

describe("training needs: multi-approver workflow and comments", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("is approved only once every assigned approver has approved; reopen resets it", async () => {
    const t = await seedRequest();
    const server = await buildTestServer();
    try {
      const base = `/tenant/training-needs/${t.trainingNeedId}`;
      for (const userId of [t.approverAId, t.approverBId]) {
        const res = await server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId } });
        expect(res.statusCode).toBe(201);
        expect(res.json().data.approvalStatus).toBe("under_review");
      }

      const dup = await server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverAId } });
      expect(dup.statusCode).toBe(409);

      // An admin can never approve on someone else's behalf.
      const onBehalf = await server.inject({ method: "POST", url: `${base}/approvers/${t.approverAId}/approve`, headers: t.h(t.adminId) });
      expect(onBehalf.statusCode).toBe(404);

      const first = await server.inject({ method: "POST", url: `${base}/approvers/${t.approverAId}/approve`, headers: t.h(t.approverAId) });
      expect(first.json().data.approvalStatus).toBe("under_review");
      const again = await server.inject({ method: "POST", url: `${base}/approvers/${t.approverAId}/approve`, headers: t.h(t.approverAId) });
      expect(again.statusCode).toBe(409);

      const second = await server.inject({ method: "POST", url: `${base}/approvers/${t.approverBId}/approve`, headers: t.h(t.approverBId) });
      expect(second.json().data.approvalStatus).toBe("approved");
      const detail = await server.inject({ method: "GET", url: base, headers: t.h(t.adminId) });
      expect(detail.json().data.status).toBe("approved");

      const reopen = await server.inject({ method: "POST", url: `${base}/reopen`, headers: t.h(t.adminId) });
      expect(reopen.statusCode).toBe(200);
      const afterReopen = await server.inject({ method: "GET", url: base, headers: t.h(t.adminId) });
      expect(afterReopen.json().data.status).toBe("submitted");
      const approvers = await server.inject({ method: "GET", url: `${base}/approvers`, headers: t.h(t.adminId) });
      expect(approvers.json().data.every((a: { approvedAt: string | null }) => a.approvedAt === null)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("an assigned approver with no permissions can open the request; an outsider gets 403/404", async () => {
    const t = await seedRequest();
    const server = await buildTestServer();
    try {
      const base = `/tenant/training-needs/${t.trainingNeedId}`;
      await server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverAId } });

      expect((await server.inject({ method: "GET", url: base, headers: t.h(t.approverAId) })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: base, headers: t.h(t.outsiderId) })).statusCode).toBe(403);
      expect((await server.inject({ method: "GET", url: `${base}/approvers`, headers: t.h(t.outsiderId) })).statusCode).toBe(404);
      expect((await server.inject({ method: "GET", url: `${base}/comments`, headers: t.h(t.outsiderId) })).statusCode).toBe(404);
      // Assigning approvers is a manager action.
      const assign = await server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.approverAId), payload: { userId: t.approverBId } });
      expect(assign.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("rejects assigning approvers to a draft", async () => {
    const t = await seedRequest("draft");
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "POST",
        url: `/tenant/training-needs/${t.trainingNeedId}/approvers`,
        headers: t.h(t.adminId),
        payload: { userId: t.approverAId },
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("supports one-level threaded comments for approvers, managers and the creator", async () => {
    const t = await seedRequest();
    const server = await buildTestServer();
    try {
      const base = `/tenant/training-needs/${t.trainingNeedId}`;
      await server.inject({ method: "POST", url: `${base}/approvers`, headers: t.h(t.adminId), payload: { userId: t.approverAId } });

      const top = await server.inject({ method: "POST", url: `${base}/comments`, headers: t.h(t.approverAId), payload: { body: "Needs a budget" } });
      expect(top.statusCode).toBe(201);
      const topId = top.json().data.id;

      const reply = await server.inject({ method: "POST", url: `${base}/comments`, headers: t.h(t.creatorId), payload: { body: "Added", parentCommentId: topId } });
      expect(reply.statusCode).toBe(201);
      const nested = await server.inject({
        method: "POST",
        url: `${base}/comments`,
        headers: t.h(t.adminId),
        payload: { body: "x", parentCommentId: reply.json().data.id },
      });
      expect(nested.statusCode).toBe(422);
      const empty = await server.inject({ method: "POST", url: `${base}/comments`, headers: t.h(t.adminId), payload: { body: "  " } });
      expect(empty.statusCode).toBe(400);

      const list = await server.inject({ method: "GET", url: `${base}/comments`, headers: t.h(t.adminId) });
      expect(list.json().data).toHaveLength(2);
    } finally {
      await server.close();
    }
  });
});
