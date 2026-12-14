import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool } from "../helpers/pg";

async function createCourse(server: Awaited<ReturnType<typeof buildTestServer>>, headers: Record<string, string>) {
  const response = await server.inject({
    method: "POST",
    url: "/tenant/courses",
    headers,
    payload: { title: `Course ${randomUUID()}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } },
  });
  return response.json().data as { id: string };
}

describe("curriculum read (spec US3, FR-002/FR-010/FR-011)", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("returns every module and content item in order, correctly nested", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.view", "course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);

      const mod1 = (await server.inject({ method: "POST", url: `/tenant/courses/${course.id}/modules`, headers, payload: { title: "Module 1" } })).json().data;
      const mod2 = (await server.inject({ method: "POST", url: `/tenant/courses/${course.id}/modules`, headers, payload: { title: "Module 2" } })).json().data;

      await server.inject({ method: "POST", url: `/tenant/modules/${mod1.id}/content-items`, headers, payload: { type: "video", title: "V1", payload: { url: "https://x.com" } } });
      await server.inject({ method: "POST", url: `/tenant/modules/${mod1.id}/content-items`, headers, payload: { type: "article", title: "A1", payload: { body: "text" } } });
      await server.inject({ method: "POST", url: `/tenant/modules/${mod2.id}/content-items`, headers, payload: { type: "assignment", title: "HW1", payload: {} } });

      const response = await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers });
      expect(response.statusCode).toBe(200);
      // The curriculum is `{ modules, standaloneContentItems, outlineOrder }`.
      const data = response.json().data.modules;
      expect(data).toHaveLength(2);
      expect(data[0].title).toBe("Module 1");
      expect(data[0].contentItems.map((i: { title: string }) => i.title)).toEqual(["V1", "A1"]);
      expect(data[1].title).toBe("Module 2");
      expect(data[1].contentItems.map((i: { title: string }) => i.title)).toEqual(["HW1"]);
    } finally {
      await server.close();
    }
  });

  it("returns an empty list for a course with zero modules", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.view", "course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);

      const response = await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.modules).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("returns 404 for a cross-tenant course id", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.manage"]);

    const otherTenantId = randomUUID();
    await seedTenant(otherTenantId);
    const otherUserId = randomUUID();
    await seedUser(otherTenantId, otherUserId);
    await seedUserWithRole(otherTenantId, otherUserId, ["course.view"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, headers);

      const otherHeaders = { "x-test-user-id": otherUserId, "x-test-tenant-id": otherTenantId };
      const response = await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers: otherHeaders });
      expect(response.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("hides a draft course from an employee with no course permission, and shows it once published", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const managerId = randomUUID();
    await seedUser(tenantId, managerId);
    await seedUserWithRole(tenantId, managerId, ["course.manage"]);
    const noPermId = randomUUID();
    await seedUser(tenantId, noPermId);
    await seedUserWithRole(tenantId, noPermId, []);

    const server = await buildTestServer();
    try {
      const managerHeaders = { "x-test-user-id": managerId, "x-test-tenant-id": tenantId };
      const course = await createCourse(server, managerHeaders);

      // Any signed-in employee may call this route, but a learner only sees a PUBLISHED course:
      // a draft looks exactly like a course that doesn't exist.
      const noPermHeaders = { "x-test-user-id": noPermId, "x-test-tenant-id": tenantId };
      const draft = await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers: noPermHeaders });
      expect(draft.statusCode).toBe(404);

      await server.inject({ method: "PATCH", url: `/tenant/courses/${course.id}`, headers: managerHeaders, payload: { status: "active" } });
      const published = await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers: noPermHeaders });
      expect(published.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});
