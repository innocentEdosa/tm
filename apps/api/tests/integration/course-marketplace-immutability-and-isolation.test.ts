import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedSuperAdminSession } from "../helpers/fixtures";
import {
  createWorkspaceCourse,
    patchWorkspaceCourse,
  readCourseVersion,
  seedTenantWithCourseManage,
  setWorkspaceCourseStatus,
  waitFor,
} from "../helpers/marketplace-fixtures";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { __setStorageClientForTesting } from "../../src/storage/storage";
import { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";
import { R2StorageClient } from "../../src/storage/r2-client";

const WS = "/platform-workspace/tenant";

describe("course marketplace cross-tenant isolation (spec 029 SC-007, Polish T038/T039) + editing after clone (spec 032 US1)", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("allows editing a marketplace course's title/category/deliveryMode/duration after a tenant has cloned it, and bumps its version", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createWorkspaceCourse(server, adminHeaders, { modules: [{ title: "Module 1" }] });
      await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });

      // The first version after creation depends on how many writes the setup published, so compare relative to it.
      const versionBefore = await readCourseVersion(courseId);

      const edit = await patchWorkspaceCourse(server, adminHeaders, courseId, {
        title: "New Title",
        category: "Leadership",
        deliveryMode: "blended",
        duration: { value: 2, unit: "hours" },
      });
      expect(edit.json().data.title).toBe("New Title");

      // The bump runs in an onResponse hook; poll rather than assume it finished before inject() returned.
      const versionAfter = await waitFor(() => readCourseVersion(courseId), (v) => v > versionBefore);
      expect(versionAfter).toBeGreaterThan(versionBefore);

      const detail = await server.inject({ method: "GET", url: `${WS}/courses/${courseId}`, headers: adminHeaders });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.title).toBe("New Title");
    } finally {
      await server.close();
    }
  });

  it("allows module/content-item create, edit, and delete once >=1 fulfilled selection exists (no immutability rule)", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const course = await createWorkspaceCourse(server, adminHeaders, { modules: [{ title: "Module 1", items: [{ title: "Lesson 1" }] }] });
      const { courseId } = course;
      const { id: moduleId, items } = course.modules[0];
      const itemId = items[0].id;
      const select = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });
      expect(select.json().data.outcome).toBe("cloned");

      const newModule = await server.inject({ method: "POST", url: `${WS}/courses/${courseId}/modules`, headers: adminHeaders, payload: { title: "No longer blocked" } });
      expect(newModule.statusCode).toBe(201);

      const newItem = await server.inject({
        method: "POST",
        url: `${WS}/modules/${moduleId}/content-items`,
        headers: adminHeaders,
        payload: { type: "article", title: "Added later", payload: { body: "x" } },
      });
      expect(newItem.statusCode).toBe(201);

      const editItem = await server.inject({ method: "PATCH", url: `${WS}/content-items/${itemId}`, headers: adminHeaders, payload: { title: "Renamed lesson" } });
      expect(editItem.statusCode).toBe(200);

      const editModule = await server.inject({ method: "PATCH", url: `${WS}/modules/${moduleId}`, headers: adminHeaders, payload: { title: "Renamed" } });
      expect(editModule.statusCode).toBe(200);

      const deleteItem = await server.inject({ method: "DELETE", url: `${WS}/content-items/${itemId}`, headers: adminHeaders });
      expect(deleteItem.statusCode).toBe(200);

      const deleteModule = await server.inject({ method: "DELETE", url: `${WS}/modules/${moduleId}`, headers: adminHeaders });
      expect(deleteModule.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("editing a course's content takes it out of the marketplace until the Super Admin re-publishes it (draft reversion)", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createWorkspaceCourse(server, adminHeaders, { modules: [{ title: "Module 1" }] });
      const listed = async () =>
        ((await server.inject({ method: "GET", url: "/tenant/course-marketplace", headers: tenantHeaders })).json().data as { id: string }[]).some((c) => c.id === courseId);
      expect(await listed()).toBe(true);

      await server.inject({ method: "POST", url: `${WS}/courses/${courseId}/modules`, headers: adminHeaders, payload: { title: "Module 2" } });
      expect(await listed()).toBe(false);

      await setWorkspaceCourseStatus(server, adminHeaders, courseId, "active");
      expect(await listed()).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("a tenant's own marketplace_selections are invisible to a different tenant, but visible to the Super Admin queue", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantAHeaders } = await seedTenantWithCourseManage();
    const { headers: tenantBHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createWorkspaceCourse(server, adminHeaders, { title: `Paid ${randomUUID()}`, durationMinutes: 15, cost: 10 });

      const selectA = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantAHeaders });
      const selectionId = selectA.json().data.selectionId as string;

      const tenantASelections = await server.inject({ method: "GET", url: "/tenant/course-marketplace/selections", headers: tenantAHeaders });
      expect(tenantASelections.json().data.map((s: { id: string }) => s.id)).toContain(selectionId);

      const tenantBSelections = await server.inject({ method: "GET", url: "/tenant/course-marketplace/selections", headers: tenantBHeaders });
      expect(tenantBSelections.json().data.map((s: { id: string }) => s.id)).not.toContain(selectionId);

      const adminQueue = await server.inject({ method: "GET", url: "/admin/marketplace-selections", headers: adminHeaders });
      expect(adminQueue.json().data.map((s: { id: string }) => s.id)).toContain(selectionId);
    } finally {
      await server.close();
    }
  });

  it("a cloned content item's file_attachments row shares the exact storage_key of the workspace original (SC-005)", async () => {
    const recording = new RecordingStorageClient();
    __setStorageClientForTesting(recording);
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders, tenantId } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const course = await createWorkspaceCourse(server, adminHeaders, {
        storage: recording,
        modules: [{ title: "Module 1", items: [{ title: "With File", attachment: { fileName: "doc.pdf", contentType: "application/pdf", sizeBytes: 100 } }] }],
      });
      const platformStorageKey = course.modules[0].items[0].storageKey!;

      const select = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${course.courseId}/select`, headers: tenantHeaders });
      const clonedCourseId = select.json().data.courseId as string;
      const curriculum = await server.inject({ method: "GET", url: `/tenant/courses/${clonedCourseId}/curriculum`, headers: tenantHeaders });
      const clonedItemId = curriculum.json().data.modules[0].contentItems[0].id as string;

      const rows = await withTenantTransaction(tenantId, async (client) => {
        const result = await client.query<{ storage_key: string }>(
          `SELECT storage_key FROM file_attachments WHERE entity_type = 'content_item' AND entity_id = $1`,
          [clonedItemId],
        );
        return result.rows;
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].storage_key).toBe(platformStorageKey);

      // No second object was ever uploaded for the clone — only the one workspace-side PUT.
      expect(recording.uploadedKeys).toHaveLength(1);
    } finally {
      __setStorageClientForTesting(new R2StorageClient());
      await server.close();
    }
  });
});
