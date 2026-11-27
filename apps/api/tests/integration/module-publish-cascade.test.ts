import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedTenant, seedUser, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool } from "../helpers/pg";

type Server = Awaited<ReturnType<typeof buildTestServer>>;
type Headers = Record<string, string>;

async function curriculum(server: Server, headers: Headers, courseId: string) {
  const response = await server.inject({ method: "GET", url: `/tenant/courses/${courseId}/curriculum`, headers });
  expect(response.statusCode).toBe(200);
  return response.json().data as { modules: { id: string; status: string; contentItems: { title: string; status: string }[] }[] };
}

describe("publishing a module publishes its lessons", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  it("publishes draft lessons, leaves archived ones alone, and keeps lesson status when the module is unpublished", async () => {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const userId = randomUUID();
    await seedUser(tenantId, userId);
    await seedUserWithRole(tenantId, userId, ["course.view", "course.manage"]);

    const server = await buildTestServer();
    try {
      const headers = { "x-test-user-id": userId, "x-test-tenant-id": tenantId };
      const course = (
        await server.inject({
          method: "POST",
          url: "/tenant/courses",
          headers,
          payload: { title: `Course ${randomUUID()}`, category: "Technical", deliveryMode: "virtual", duration: { value: 1, unit: "hours" } },
        })
      ).json().data as { id: string };

      const mod = (await server.inject({ method: "POST", url: `/tenant/courses/${course.id}/modules`, headers, payload: { title: "Module 1" } })).json().data;
      const addLesson = async (title: string) =>
        (await server.inject({ method: "POST", url: `/tenant/modules/${mod.id}/content-items`, headers, payload: { type: "article", title, payload: { body: "text" } } })).json().data;

      await addLesson("One");
      await addLesson("Two");
      const archived = await addLesson("Archived");
      await server.inject({ method: "PATCH", url: `/tenant/content-items/${archived.id}`, headers, payload: { status: "archived" } });

      const publish = await server.inject({ method: "PATCH", url: `/tenant/modules/${mod.id}`, headers, payload: { status: "published" } });
      expect(publish.statusCode).toBe(200);

      let [published] = (await curriculum(server, headers, course.id)).modules;
      expect(published.status).toBe("published");
      expect(Object.fromEntries(published.contentItems.map((i) => [i.title, i.status]))).toEqual({ One: "published", Two: "published", Archived: "archived" });

      // A lesson can still be unpublished on its own while its module stays published.
      const one = (await server.inject({ method: "GET", url: `/tenant/courses/${course.id}/curriculum`, headers })).json().data.modules[0].contentItems.find((i: { title: string }) => i.title === "One");
      await server.inject({ method: "PATCH", url: `/tenant/content-items/${one.id}`, headers, payload: { status: "draft" } });

      // Unpublishing the module doesn't rewrite its lessons' own status.
      await server.inject({ method: "PATCH", url: `/tenant/modules/${mod.id}`, headers, payload: { status: "draft" } });
      [published] = (await curriculum(server, headers, course.id)).modules;
      expect(published.status).toBe("draft");
      expect(Object.fromEntries(published.contentItems.map((i) => [i.title, i.status]))).toEqual({ One: "draft", Two: "published", Archived: "archived" });
    } finally {
      await server.close();
    }
  });
});
