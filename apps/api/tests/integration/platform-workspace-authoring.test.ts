import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole, seedSuperAdminSession } from "../helpers/fixtures";
import { closeTestPool, withSuperAdminTransaction, withTenantTransaction } from "../helpers/pg";
import { __setStorageClientForTesting } from "../../src/storage/storage";
import { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";
import { R2StorageClient } from "../../src/storage/r2-client";
import { waitForPublished } from "../helpers/marketplace-fixtures";
import { __resetPlatformWorkspaceCacheForTesting } from "../../src/platform-workspace/workspace";

const courseBody = () => ({
  title: `Marketplace ${randomUUID()}`,
  category: "Compliance",
  deliveryMode: "self_paced",
  duration: { value: 30, unit: "minutes" },
});

describe("Platform workspace authoring: marketplace courses use the tenant course system", () => {
  beforeEach(() => __resetPlatformWorkspaceCacheForTesting());
  afterAll(closeTestPool);

  it("rejects anyone without a Super Admin session — including a signed-in tenant user", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.manage"]);
    const server = await buildTestServer();
    try {
      const anonymous = await server.inject({ method: "POST", url: "/platform-workspace/tenant/courses", payload: courseBody() });
      expect(anonymous.statusCode).toBe(401);
      // The tenant test stub authenticates as a tenant user; that must never reach the workspace.
      const tenantUser = await server.inject({
        method: "POST",
        url: "/platform-workspace/tenant/courses",
        headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId },
        payload: courseBody(),
      });
      expect(tenantUser.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("a Super Admin creates a course in the workspace; it records their stand-in user and stays invisible to tenants", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const tenantAdminId = randomUUID();
    await seedUser(tenantId, tenantAdminId);
    await seedUserWithRole(tenantId, tenantAdminId, ["course.manage"]);
    const tenantHeaders = { "x-test-user-id": tenantAdminId, "x-test-tenant-id": tenantId };

    const server = await buildTestServer();
    try {
      const created = await server.inject({ method: "POST", url: "/platform-workspace/tenant/courses", headers: { cookie: cookieHeader }, payload: courseBody() });
      expect(created.statusCode).toBe(201);
      const courseId = created.json().data.id as string;

      // The workspace is a real tenant row, flagged, with one stand-in user for this Super Admin.
      const workspaceId = await withSuperAdminTransaction(async (c) => {
        const w = await c.query<{ id: string }>(`SELECT id FROM tenants WHERE is_platform_workspace`);
        expect(w.rows).toHaveLength(1);
        return w.rows[0]!.id;
      });
      const authored = await withTenantTransaction(workspaceId, async (c) =>
        (
          await c.query<{ tenant_id: string; platform_super_admin_id: string | null }>(
            `SELECT c.tenant_id, u.platform_super_admin_id FROM courses c JOIN users u ON u.id = c.created_by_user_id WHERE c.id = $1`,
            [courseId],
          )
        ).rows[0],
      );
      expect(authored!.tenant_id).toBe(workspaceId);
      expect(authored!.platform_super_admin_id).toBeTruthy();

      await waitForPublished(courseId); // the publish hook runs just after the response is sent
      // Change tracking: the write marked the course, and the mount published it (version set, flag cleared).
      const meta = await withSuperAdminTransaction(async (c) =>
        (await c.query<{ version: number; dirty: boolean }>(`SELECT version, dirty FROM platform_course_meta WHERE course_id = $1`, [courseId])).rows[0],
      );
      expect(meta).toMatchObject({ dirty: false });
      expect(meta!.version).toBeGreaterThanOrEqual(2);

      // A tenant admin never sees it: not in their list, not by id.
      const list = await server.inject({ method: "GET", url: "/tenant/courses", headers: tenantHeaders });
      expect((list.json().data as { id: string }[]).some((c) => c.id === courseId)).toBe(false);
      const direct = await server.inject({ method: "GET", url: `/tenant/courses/${courseId}`, headers: tenantHeaders });
      expect(direct.statusCode).toBe(404);

      // The Super Admin sees it through the mount, and the same editor routes work there.
      const mine = await server.inject({ method: "GET", url: `/platform-workspace/tenant/courses/${courseId}`, headers: { cookie: cookieHeader } });
      expect(mine.statusCode).toBe(200);
      const module = await server.inject({
        method: "POST",
        url: `/platform-workspace/tenant/courses/${courseId}/modules`,
        headers: { cookie: cookieHeader },
        payload: { title: "Module 1" },
      });
      expect(module.statusCode).toBe(201);
    } finally {
      await server.close();
    }
  });

  it("two Super Admins get separate stand-in users, and the workspace never appears as a tenant to anyone else", async () => {
    const a = await seedSuperAdminSession();
    const b = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      await server.inject({ method: "POST", url: "/platform-workspace/tenant/courses", headers: { cookie: a.cookieHeader }, payload: courseBody() });
      await server.inject({ method: "POST", url: "/platform-workspace/tenant/courses", headers: { cookie: b.cookieHeader }, payload: courseBody() });
      const workspaceId = await withSuperAdminTransaction(async (c) => (await c.query<{ id: string }>(`SELECT id FROM tenants WHERE is_platform_workspace`)).rows[0]!.id);
      const actors = await withTenantTransaction(workspaceId, async (c) =>
        (await c.query(`SELECT DISTINCT platform_super_admin_id FROM users WHERE platform_super_admin_id IS NOT NULL`)).rows,
      );
      expect(actors.length).toBeGreaterThanOrEqual(2);
      // ...and it is not reachable as a tenant: its subdomain is reserved, so tenant routing never resolves it.
      const resolved = await server.inject({ method: "GET", url: "/tenant-routing/resolve?subdomain=platform-workspace" });
      expect(resolved.json().data?.state ?? resolved.json().state).toBe("reserved");
    } finally {
      await server.close();
    }
  });

  it("the workspace tenant never appears in the Super Admin tenant list (GET /tenants) and its detail route 404s", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const headers = { cookie: cookieHeader };
    const server = await buildTestServer();
    try {
      // Make sure the workspace exists (it is created lazily on first use).
      const created = await server.inject({ method: "POST", url: "/platform-workspace/tenant/courses", headers, payload: courseBody() });
      expect(created.statusCode).toBe(201);
      const workspace = await withSuperAdminTransaction(async (c) => (await c.query<{ id: string; name: string; subdomain: string }>(`SELECT id, name, subdomain FROM tenants WHERE is_platform_workspace`)).rows[0]!);

      // A normal tenant is listed, so an empty result below can't just mean "the list is broken".
      const normalId = randomUUID();
      await seedTenant(normalId, `Visible ${normalId}`);

      const list = await server.inject({ method: "GET", url: "/tenants?pageSize=500", headers });
      expect(list.statusCode).toBe(200);
      const listed = list.json().data.tenants as { id: string }[];
      expect(listed.some((t) => t.id === normalId)).toBe(true);
      expect(listed.some((t) => t.id === workspace.id)).toBe(false);

      // Searching for it by its own name/subdomain must not surface it either, and must not inflate the total.
      for (const search of [workspace.subdomain, workspace.name]) {
        const searched = await server.inject({ method: "GET", url: `/tenants?search=${encodeURIComponent(search)}`, headers });
        expect((searched.json().data.tenants as { id: string }[]).some((t) => t.id === workspace.id)).toBe(false);
      }

      const detail = await server.inject({ method: "GET", url: `/tenants/${workspace.id}`, headers });
      expect(detail.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("AI course drafts are private per Super Admin: another Super Admin cannot list, read or delete them", async () => {
    // Exercised without an LLM: the draft row is seeded directly (status outline_ready, so no background job or
    // staleness recovery touches it) and read back through the real draft routes mounted on the workspace.
    const a = await seedSuperAdminSession();
    const b = await seedSuperAdminSession();
    const aHeaders = { cookie: a.cookieHeader };
    const bHeaders = { cookie: b.cookieHeader };
    const server = await buildTestServer();
    try {
      // First request as each admin creates their workspace stand-in user.
      expect((await server.inject({ method: "GET", url: "/platform-workspace/tenant/ai/course-drafts", headers: aHeaders })).statusCode).toBe(200);
      expect((await server.inject({ method: "GET", url: "/platform-workspace/tenant/ai/course-drafts", headers: bHeaders })).statusCode).toBe(200);

      const draftId = randomUUID();
      const actor = await withSuperAdminTransaction(async (c) => {
        const r = await c.query<{ id: string; tenant_id: string }>(`SELECT id, tenant_id FROM users WHERE platform_super_admin_id = $1`, [a.superAdminId]);
        expect(r.rows).toHaveLength(1);
        return r.rows[0]!;
      });
      await withTenantTransaction(actor.tenant_id, async (c) => {
        await c.query(
          `INSERT INTO ai_course_drafts (id, tenant_id, user_id, title, status, brief) VALUES ($1, $2, $3, 'Admin A private draft', 'outline_ready', $4::jsonb)`,
          [draftId, actor.tenant_id, actor.id, JSON.stringify({ topic: "Private topic" })],
        );
      });

      const listA = await server.inject({ method: "GET", url: "/platform-workspace/tenant/ai/course-drafts", headers: aHeaders });
      expect((listA.json().data as { id: string }[]).map((d) => d.id)).toContain(draftId);
      const getA = await server.inject({ method: "GET", url: `/platform-workspace/tenant/ai/course-drafts/${draftId}`, headers: aHeaders });
      expect(getA.statusCode).toBe(200);

      const listB = await server.inject({ method: "GET", url: "/platform-workspace/tenant/ai/course-drafts", headers: bHeaders });
      expect((listB.json().data as { id: string }[]).map((d) => d.id)).not.toContain(draftId);
      const getB = await server.inject({ method: "GET", url: `/platform-workspace/tenant/ai/course-drafts/${draftId}`, headers: bHeaders });
      expect(getB.statusCode).toBe(404);
      const deleteB = await server.inject({ method: "DELETE", url: `/platform-workspace/tenant/ai/course-drafts/${draftId}`, headers: bHeaders });
      expect(deleteB.statusCode).toBe(404);

      // ...and it survived B's delete attempt.
      const stillThere = await server.inject({ method: "GET", url: `/platform-workspace/tenant/ai/course-drafts/${draftId}`, headers: aHeaders });
      expect(stillThere.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  // Carried over from the retired /admin/platform-courses authoring tests (platform-course-authoring /
  // platform-course-content-authoring): the same behaviours, now through the shared tenant routes.
  it("validates course/module/lesson input through the workspace mount and supports module ordering, lesson edit/delete", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const headers = { cookie: cookieHeader };
    const ws = "/platform-workspace/tenant";
    const server = await buildTestServer();
    try {
      const { title: _omit, ...noTitle } = courseBody();
      expect((await server.inject({ method: "POST", url: `${ws}/courses`, headers, payload: noTitle })).statusCode).toBe(400);
      expect((await server.inject({ method: "POST", url: `${ws}/courses`, headers, payload: { ...courseBody(), deliveryMode: "not_a_mode" } })).statusCode).toBe(422);
      expect((await server.inject({ method: "POST", url: `${ws}/courses`, headers, payload: { ...courseBody(), cost: -5 } })).statusCode).toBe(422);

      const created = await server.inject({ method: "POST", url: `${ws}/courses`, headers, payload: courseBody() });
      expect(created.json().data.status).toBe("draft");
      const courseId = created.json().data.id as string;
      expect((await server.inject({ method: "GET", url: `${ws}/courses/${randomUUID()}`, headers })).statusCode).toBe(404);

      // Modules append in order; a blank title is rejected; a partial reorder list is rejected.
      const m1 = (await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules`, headers, payload: { title: "M1" } })).json().data.id as string;
      const m2 = (await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules`, headers, payload: { title: "M2" } })).json().data.id as string;
      expect((await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules`, headers, payload: { title: "  " } })).statusCode).toBe(400);
      expect((await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules/reorder`, headers, payload: { moduleIds: [m1] } })).statusCode).toBeGreaterThanOrEqual(400);
      const reorder = await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules/reorder`, headers, payload: { moduleIds: [m2, m1] } });
      expect(reorder.statusCode).toBe(200);
      const curriculum = await server.inject({ method: "GET", url: `${ws}/courses/${courseId}/curriculum`, headers });
      expect((curriculum.json().data.modules as { id: string }[]).map((m) => m.id)).toEqual([m2, m1]);

      // Lesson types validate their payload; unknown types are rejected.
      const specs = [
        { type: "video", title: "Intro Video", payload: { url: "https://youtube.com/watch?v=example" } },
        { type: "article", title: "Read Me", payload: { body: "hello" } },
      ];
      for (const spec of specs) {
        const r = await server.inject({ method: "POST", url: `${ws}/modules/${m1}/content-items`, headers, payload: spec });
        expect(r.statusCode).toBe(201);
        expect(r.json().data.payload).toEqual(spec.payload);
      }
      expect((await server.inject({ method: "POST", url: `${ws}/modules/${m1}/content-items`, headers, payload: { type: "not_a_type", title: "Bad" } })).statusCode).toBe(422);
      expect((await server.inject({ method: "POST", url: `${ws}/modules/${m1}/content-items`, headers, payload: { type: "video", title: "No URL" } })).statusCode).toBe(422);

      const itemId = (await server.inject({ method: "POST", url: `${ws}/modules/${m1}/content-items`, headers, payload: { type: "article", title: "Draft", payload: { body: "v1" } } })).json().data.id as string;
      const patched = await server.inject({ method: "PATCH", url: `${ws}/content-items/${itemId}`, headers, payload: { title: "Final", payload: { body: "v2" } } });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().data.title).toBe("Final");
      expect((await server.inject({ method: "DELETE", url: `${ws}/content-items/${itemId}`, headers })).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("uploads, confirms, lists and deletes a lesson file attachment in the workspace", async () => {
    const recording = new RecordingStorageClient();
    __setStorageClientForTesting(recording);
    const { cookieHeader } = await seedSuperAdminSession();
    const headers = { cookie: cookieHeader };
    const ws = "/platform-workspace/tenant";
    const server = await buildTestServer();
    try {
      const courseId = (await server.inject({ method: "POST", url: `${ws}/courses`, headers, payload: courseBody() })).json().data.id as string;
      const moduleId = (await server.inject({ method: "POST", url: `${ws}/courses/${courseId}/modules`, headers, payload: { title: "M" } })).json().data.id as string;
      const itemId = (await server.inject({ method: "POST", url: `${ws}/modules/${moduleId}/content-items`, headers, payload: { type: "article", title: "With File", payload: { body: "x" } } })).json().data.id as string;

      const upload = await server.inject({ method: "POST", url: `${ws}/content-items/${itemId}/attachments`, headers, payload: { fileName: "handout.pdf", contentType: "application/pdf", sizeBytes: 1024 } });
      expect(upload.statusCode).toBe(201);
      const attachmentId = upload.json().data.id as string;
      const storageKey = recording.uploadedKeys[0]!.key;
      recording.simulateUpload(storageKey, 1024);

      const confirm = await server.inject({ method: "POST", url: `${ws}/attachments/${attachmentId}/confirm`, headers });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.json().data.status).toBe("ready");
      const list = await server.inject({ method: "GET", url: `${ws}/content-items/${itemId}/attachments`, headers });
      expect(list.json().data).toHaveLength(1);

      const del = await server.inject({ method: "DELETE", url: `${ws}/attachments/${attachmentId}`, headers });
      expect(del.statusCode).toBe(200);
      expect(recording.deletedKeys).toContain(storageKey);
    } finally {
      __setStorageClientForTesting(new R2StorageClient());
      await server.close();
    }
  });
});
