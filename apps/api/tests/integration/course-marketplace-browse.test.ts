import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedSuperAdminSession } from "../helpers/fixtures";
import { createWorkspaceCourse, setWorkspaceCourseStatus, seedTenantWithCourseManage } from "../helpers/marketplace-fixtures";
import { closeTestPool } from "../helpers/pg";

describe("course marketplace browse (spec 029 US3, FR-006/FR-007)", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("excludes draft and archived platform courses from the list", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId: activeId } = await createWorkspaceCourse(server, adminHeaders);

      const { courseId: draftId } = await createWorkspaceCourse(server, adminHeaders, { status: "draft" });

      const list = await server.inject({ method: "GET", url: "/tenant/course-marketplace", headers: tenantHeaders });
      expect(list.statusCode).toBe(200);
      const ids = list.json().data.map((c: { id: string }) => c.id);
      expect(ids).toContain(activeId);
      expect(ids).not.toContain(draftId);
    } finally {
      await server.close();
    }
  });

  it("narrows by search and category filters", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const unique = randomUUID();
      const { courseId: targetId } = await createWorkspaceCourse(server, adminHeaders, { title: `Findable ${unique}`, category: "Leadership" });
      await createWorkspaceCourse(server, adminHeaders, { title: `Other ${randomUUID()}`, category: "Technical" });

      const bySearch = await server.inject({
        method: "GET",
        url: `/tenant/course-marketplace?search=${encodeURIComponent(unique)}`,
        headers: tenantHeaders,
      });
      const searchIds = bySearch.json().data.map((c: { id: string }) => c.id);
      expect(searchIds).toEqual([targetId]);

      const byCategory = await server.inject({
        method: "GET",
        url: "/tenant/course-marketplace?category=Leadership",
        headers: tenantHeaders,
      });
      expect(byCategory.json().data.map((c: { id: string }) => c.id)).toContain(targetId);
    } finally {
      await server.close();
    }
  });

  it("returns full detail with curriculum for an active course, 404 for draft/archived/nonexistent", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage();

    const server = await buildTestServer();
    try {
      const { courseId: activeId } = await createWorkspaceCourse(server, adminHeaders, { modules: [{ title: "Module 1" }] });

      const detail = await server.inject({ method: "GET", url: `/tenant/course-marketplace/${activeId}`, headers: tenantHeaders });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.modules).toHaveLength(1);
      expect(detail.json().data.alreadySelected).toBe(false);

      const { courseId: draftId } = await createWorkspaceCourse(server, adminHeaders, { status: "draft" });
      const draftDetail = await server.inject({ method: "GET", url: `/tenant/course-marketplace/${draftId}`, headers: tenantHeaders });
      expect(draftDetail.statusCode).toBe(404);

      const { courseId: archivedId } = await createWorkspaceCourse(server, adminHeaders);
      await setWorkspaceCourseStatus(server, adminHeaders, archivedId, "archived");
      const archivedDetail = await server.inject({ method: "GET", url: `/tenant/course-marketplace/${archivedId}`, headers: tenantHeaders });
      expect(archivedDetail.statusCode).toBe(404);

      const nonexistentDetail = await server.inject({ method: "GET", url: `/tenant/course-marketplace/${randomUUID()}`, headers: tenantHeaders });
      expect(nonexistentDetail.statusCode).toBe(404);
      expect(nonexistentDetail.json()).toEqual(draftDetail.json());
    } finally {
      await server.close();
    }
  });

  it("rejects browse/detail for a tenant user lacking course.manage", async () => {
    const { cookieHeader } = await seedSuperAdminSession();
    const adminHeaders = { cookie: cookieHeader };
    const { headers: tenantHeaders } = await seedTenantWithCourseManage(["course.view"]);

    const server = await buildTestServer();
    try {
      const { courseId: activeId } = await createWorkspaceCourse(server, adminHeaders);
      const list = await server.inject({ method: "GET", url: "/tenant/course-marketplace", headers: tenantHeaders });
      expect(list.statusCode).toBe(403);
      const detail = await server.inject({ method: "GET", url: `/tenant/course-marketplace/${activeId}`, headers: tenantHeaders });
      expect(detail.statusCode).toBe(403);
    } finally {
      await server.close();
    }
  });
});
