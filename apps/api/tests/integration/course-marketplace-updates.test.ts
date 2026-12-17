import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedSuperAdminSession } from "../helpers/fixtures";
import { createWorkspaceCourse, editActiveCourse, patchWorkspaceCourse, seedTenantWithCourseManage, type Headers, type Server } from "../helpers/marketplace-fixtures";
import { closeTestPool, withTenantDb } from "../helpers/pg";
import { __setStorageClientForTesting } from "../../src/storage/storage";
import { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";
import { R2StorageClient } from "../../src/storage/r2-client";
import { __setMailSenderForTesting } from "../../src/tenant-auth/mailer";
import { RecordingMailSender } from "../unit/fixtures/recording-mail-sender";
import { ZeptoMailSender } from "../../src/mail/zeptomail-sender";
import { learnerContentProgress } from "../../src/db/schema/learner-content-progress";
import { eq } from "drizzle-orm";

const WS = "/platform-workspace/tenant";

async function createActiveCourseWithOneModuleOneItem(server: Server, adminHeaders: Headers) {
  const course = await createWorkspaceCourse(server, adminHeaders, {
    durationMinutes: 15,
    modules: [{ title: "Module 1", items: [{ type: "article", title: "Item 1", payload: { body: "hello" } }] }],
  });
  return { courseId: course.courseId, moduleId: course.modules[0].id, itemId: course.modules[0].items[0].id };
}

/** Super Admin edits the title of an offered course (a normal workspace edit; it is published by the mount). */
async function renameCourse(server: Server, adminHeaders: Headers, courseId: string, title: string) {
  await editActiveCourse(server, adminHeaders, courseId, () => patchWorkspaceCourse(server, adminHeaders, courseId, { title }));
}

describe("Course Marketplace Updates (spec 032) — notify, apply, dismiss, file preservation", () => {
  afterEach(() => {
    __setMailSenderForTesting(new ZeptoMailSender());
    __setStorageClientForTesting(new R2StorageClient());
  });

  afterAll(async () => {
    await closeTestPool();
  });

  it("does not send a second notification for a further edit before the tenant reacts to the first (FR-006, research.md §5)", async () => {
    const mail = new RecordingMailSender();
    __setMailSenderForTesting(mail);
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createActiveCourseWithOneModuleOneItem(server, adminHeaders);
      await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });

      await renameCourse(server, adminHeaders, courseId, "Edit 1");
      expect(mail.received).toHaveLength(1);

      await renameCourse(server, adminHeaders, courseId, "Edit 2");
      expect(mail.received).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("surfaces updateAvailable on GET /tenant/courses once the platform source is edited, and clears it after apply", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createActiveCourseWithOneModuleOneItem(server, adminHeaders);
      const select = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });
      const tenantCourseId = select.json().data.courseId as string;

      const before = await server.inject({ method: "GET", url: `/tenant/courses/${tenantCourseId}`, headers: tenantHeaders });
      expect(before.json().data.updateAvailable).toBe(false);

      await renameCourse(server, adminHeaders, courseId, "New Title");

      const after = await server.inject({ method: "GET", url: `/tenant/courses/${tenantCourseId}`, headers: tenantHeaders });
      expect(after.json().data.updateAvailable).toBe(true);

      const apply = await server.inject({ method: "POST", url: `/tenant/courses/${tenantCourseId}/marketplace-update/apply`, headers: tenantHeaders });
      expect(apply.statusCode).toBe(200);
      expect(apply.json().data.updateAvailable).toBe(false);
      expect(apply.json().data.title).toBe("New Title");
    } finally {
      await server.close();
    }
  });

  it("apply reconciles curriculum (new module/item picked up) without touching existing learner_content_progress (FR-007)", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders, tenantId, userId } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId, itemId } = await createActiveCourseWithOneModuleOneItem(server, adminHeaders);
      const select = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });
      const tenantCourseId = select.json().data.courseId as string;

      const curriculumBefore = await server.inject({ method: "GET", url: `/tenant/courses/${tenantCourseId}/curriculum`, headers: tenantHeaders });
      const tenantItemId = curriculumBefore.json().data.modules[0].contentItems[0].id as string;

      // A learner has progress on the original content item.
      const progressId = randomUUID();
      await withTenantDb(tenantId, async (db) => {
        await db.insert(learnerContentProgress).values({
          id: progressId,
          tenantId,
          userId,
          contentItemId: tenantItemId,
          status: "completed",
        });
      });

      // Platform source gains a second module/item after the clone.
      await editActiveCourse(server, adminHeaders, courseId, async () => {
        const newModule = await server.inject({ method: "POST", url: `${WS}/courses/${courseId}/modules`, headers: adminHeaders, payload: { title: "Module 2" } });
        const newModuleId = newModule.json().data.id as string;
        await server.inject({ method: "PATCH", url: `${WS}/modules/${newModuleId}`, headers: adminHeaders, payload: { status: "published" } });
        const newItem = await server.inject({
          method: "POST",
          url: `${WS}/modules/${newModuleId}/content-items`,
          headers: adminHeaders,
          payload: { type: "article", title: "Item 2", payload: { body: "world" } },
        });
        await server.inject({ method: "PATCH", url: `${WS}/content-items/${newItem.json().data.id}`, headers: adminHeaders, payload: { status: "published" } });
      });

      const apply = await server.inject({ method: "POST", url: `/tenant/courses/${tenantCourseId}/marketplace-update/apply`, headers: tenantHeaders });
      expect(apply.statusCode).toBe(200);
      expect(apply.json().data.moduleCount).toBe(2);

      const curriculumAfter = await server.inject({ method: "GET", url: `/tenant/courses/${tenantCourseId}/curriculum`, headers: tenantHeaders });
      const modules = curriculumAfter.json().data.modules as { id: string; contentItems: { id: string }[] }[];
      expect(modules).toHaveLength(2);
      // The original content item kept its tenant-side row id (matched by source id, updated in
      // place, not deleted+recreated) — the exact mechanism that lets progress survive untouched.
      expect(modules.some((m) => m.contentItems.some((i) => i.id === tenantItemId))).toBe(true);

      const progressAfter = await withTenantDb(tenantId, async (db) =>
        db.select().from(learnerContentProgress).where(eq(learnerContentProgress.id, progressId)),
      );
      expect(progressAfter).toHaveLength(1);
      expect(progressAfter[0].status).toBe("completed");
      expect(progressAfter[0].contentItemId).toBe(tenantItemId);
    } finally {
      await server.close();
    }
  });

  it("dismiss leaves the course completely unchanged, and the update-available state returns only after a further edit (FR-008)", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createActiveCourseWithOneModuleOneItem(server, adminHeaders);
      const select = await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });
      const tenantCourseId = select.json().data.courseId as string;

      await renameCourse(server, adminHeaders, courseId, "Renamed Upstream");

      const dismiss = await server.inject({ method: "POST", url: `/tenant/courses/${tenantCourseId}/marketplace-update/dismiss`, headers: tenantHeaders });
      expect(dismiss.statusCode).toBe(200);
      expect(dismiss.json().data.updateAvailable).toBe(false);
      // The tenant's own title is untouched by dismissal — still whatever it was cloned as.
      expect(dismiss.json().data.title).not.toBe("Renamed Upstream");

      const dismissAgain = await server.inject({ method: "POST", url: `/tenant/courses/${tenantCourseId}/marketplace-update/dismiss`, headers: tenantHeaders });
      expect(dismissAgain.statusCode).toBe(422);

      await renameCourse(server, adminHeaders, courseId, "Renamed Again");
      const after = await server.inject({ method: "GET", url: `/tenant/courses/${tenantCourseId}`, headers: tenantHeaders });
      expect(after.json().data.updateAvailable).toBe(true);
    } finally {
      await server.close();
    }
  });

  // The tenant clone's row shares the workspace original's storage_key; deletion checks every tenant (migration 0210).
  it("replacing a course image on a course with a fulfilled selection never deletes the prior R2 object (research.md §3)", async () => {
    const recording = new RecordingStorageClient();
    __setStorageClientForTesting(recording);
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId } = await createActiveCourseWithOneModuleOneItem(server, adminHeaders);

      const uploadImage = async (fileName: string, sizeBytes: number, index: number) => {
        const upload = await server.inject({
          method: "POST",
          url: `${WS}/courses/${courseId}/image`,
          headers: adminHeaders,
          payload: { fileName, contentType: "image/png", sizeBytes },
        });
        expect(upload.statusCode).toBe(201);
        const key = recording.uploadedKeys[index].key;
        recording.simulateUpload(key, sizeBytes);
        const confirm = await server.inject({ method: "POST", url: `${WS}/attachments/${upload.json().data.id}/confirm`, headers: adminHeaders });
        expect(confirm.statusCode).toBe(200);
        return key;
      };
      const firstKey = await uploadImage("first.png", 100, 0);
      await editActiveCourse(server, adminHeaders, courseId, async () => {});

      await server.inject({ method: "POST", url: `/tenant/course-marketplace/${courseId}/select`, headers: tenantHeaders });

      await uploadImage("second.png", 200, 1);
      await editActiveCourse(server, adminHeaders, courseId, async () => {});

      // The first object was never deleted, even though the course now has a fulfilled selection —
      // a tenant that hasn't applied this update yet still points at it.
      expect(recording.deletedKeys).not.toContain(firstKey);
      const head = await recording.headObject(firstKey);
      expect(head.exists).toBe(true);
    } finally {
      await server.close();
    }
  });
});
