import { randomUUID } from "node:crypto";
import { seedTenant, seedUser, seedUserWithRole } from "./fixtures";
import { withSuperAdminTransaction } from "./pg";
import type { buildTestServer } from "./test-server";
import type { RecordingStorageClient } from "../unit/fixtures/recording-storage-client";

/**
 * Marketplace courses are ordinary `courses` rows in the hidden Platform workspace tenant, authored by a
 * Super Admin through the tenant course routes mounted under `/platform-workspace`. These helpers build such
 * courses through those routes only — nothing here writes to the database directly.
 *
 * Two behaviours of the tenant editor shape the order of the calls below:
 *  - modules and lessons are created as `draft`; only `published` ones are cloned into a tenant, so each is published;
 *  - ANY content edit flips an `active` course back to `draft` (revertToDraftIfPublished), which takes it out of the
 *    marketplace — so a course is activated last, and `editActiveCourse` re-activates after an edit.
 */
export type Server = Awaited<ReturnType<typeof buildTestServer>>;
export type Headers = Record<string, string>;

const WS = "/platform-workspace/tenant";

export interface WorkspaceItemSpec {
  type?: string;
  title?: string;
  payload?: Record<string, unknown>;
  /** Uploads + confirms one file attachment on the lesson (needs `storage`). */
  attachment?: { fileName: string; contentType: string; sizeBytes: number };
}

export interface WorkspaceModuleSpec {
  title?: string;
  items?: WorkspaceItemSpec[];
}

export interface WorkspaceCourseSpec {
  title?: string;
  category?: string;
  /** Omit for a free course. */
  cost?: number;
  durationMinutes?: number;
  modules?: WorkspaceModuleSpec[];
  /** Default "active" (offered in the marketplace). Use "draft" to leave it unpublished. */
  status?: "active" | "draft";
  /** Required when any item has an `attachment`. */
  storage?: RecordingStorageClient;
}

export interface WorkspaceCourse {
  courseId: string;
  title: string;
  modules: { id: string; items: { id: string; attachmentId?: string; storageKey?: string }[] }[];
}

async function expectOk(res: { statusCode: number; body: string }, expected: number, what: string) {
  if (res.statusCode !== expected) throw new Error(`${what}: expected ${expected}, got ${res.statusCode} ${res.body}`);
}

/** Creates a course in the workspace with the given curriculum and (by default) activates it. */
export async function createWorkspaceCourse(server: Server, adminHeaders: Headers, spec: WorkspaceCourseSpec = {}): Promise<WorkspaceCourse> {
  const title = spec.title ?? `Marketplace Course ${randomUUID()}`;
  const created = await server.inject({
    method: "POST",
    url: `${WS}/courses`,
    headers: adminHeaders,
    payload: {
      title,
      category: spec.category ?? "Compliance",
      deliveryMode: "self_paced",
      duration: { value: spec.durationMinutes ?? 30, unit: "minutes" },
      ...(spec.cost !== undefined ? { cost: spec.cost } : {}),
    },
  });
  await expectOk(created, 201, "create course");
  const courseId = created.json().data.id as string;

  const modules: WorkspaceCourse["modules"] = [];
  for (const m of spec.modules ?? []) {
    const mod = await server.inject({ method: "POST", url: `${WS}/courses/${courseId}/modules`, headers: adminHeaders, payload: { title: m.title ?? "Module" } });
    await expectOk(mod, 201, "create module");
    const moduleId = mod.json().data.id as string;
    const items: WorkspaceCourse["modules"][number]["items"] = [];
    for (const i of m.items ?? []) {
      const item = await server.inject({
        method: "POST",
        url: `${WS}/modules/${moduleId}/content-items`,
        headers: adminHeaders,
        payload: { type: i.type ?? "article", title: i.title ?? "Lesson", payload: i.payload ?? { body: "hello" } },
      });
      await expectOk(item, 201, "create content item");
      const itemId = item.json().data.id as string;
      const entry: (typeof items)[number] = { id: itemId };
      if (i.attachment) {
        if (!spec.storage) throw new Error("spec.storage is required when an item has an attachment");
        const upload = await server.inject({ method: "POST", url: `${WS}/content-items/${itemId}/attachments`, headers: adminHeaders, payload: i.attachment });
        await expectOk(upload, 201, "create attachment");
        entry.attachmentId = upload.json().data.id as string;
        entry.storageKey = spec.storage.uploadedKeys[spec.storage.uploadedKeys.length - 1]!.key;
        spec.storage.simulateUpload(entry.storageKey, i.attachment.sizeBytes);
        const confirm = await server.inject({ method: "POST", url: `${WS}/attachments/${entry.attachmentId}/confirm`, headers: adminHeaders });
        await expectOk(confirm, 200, "confirm attachment");
      }
      await expectOk(await server.inject({ method: "PATCH", url: `${WS}/content-items/${itemId}`, headers: adminHeaders, payload: { status: "published" } }), 200, "publish item");
      items.push(entry);
    }
    await expectOk(await server.inject({ method: "PATCH", url: `${WS}/modules/${moduleId}`, headers: adminHeaders, payload: { status: "published" } }), 200, "publish module");
    modules.push({ id: moduleId, items });
  }

  if ((spec.status ?? "active") === "active") await setWorkspaceCourseStatus(server, adminHeaders, courseId, "active");
  else await waitForPublished(courseId);
  return { courseId, title, modules };
}

export async function setWorkspaceCourseStatus(server: Server, adminHeaders: Headers, courseId: string, status: "active" | "draft" | "archived") {
  const res = await server.inject({ method: "PATCH", url: `${WS}/courses/${courseId}`, headers: adminHeaders, payload: { status } });
  await expectOk(res, 200, `set course ${status}`);
  await waitForPublished(courseId);
}

/**
 * The publish step (version bump + clearing `dirty`) runs in the mount's onResponse hook, which can finish AFTER
 * `server.inject` has already resolved. A test that reads or clones right after a write would otherwise race it
 * (e.g. clone at version N, then the hook bumps to N+1 and the fresh clone shows `updateAvailable`). Poll until the
 * course is no longer dirty.
 */
export async function waitForPublished(courseId: string): Promise<void> {
  const dirty = await waitFor(
    async () =>
      withSuperAdminTransaction(async (client) => {
        const r = await client.query<{ dirty: boolean }>(`SELECT dirty FROM platform_course_meta WHERE course_id = $1`, [courseId]);
        return r.rows[0]?.dirty ?? false;
      }),
    (d) => !d,
  );
  if (dirty) throw new Error(`course ${courseId} was never published by the workspace mount`);
}

/**
 * Edits an offered course. A content edit reverts it to draft, so the course is re-activated afterwards — which is
 * itself what the Super Admin does in the UI (Publish) and what publishes the new version to tenants.
 */
export async function editActiveCourse(server: Server, adminHeaders: Headers, courseId: string, edit: () => Promise<unknown>) {
  await edit();
  await setWorkspaceCourseStatus(server, adminHeaders, courseId, "active");
}

export async function patchWorkspaceCourse(server: Server, adminHeaders: Headers, courseId: string, payload: Record<string, unknown>) {
  const res = await server.inject({ method: "PATCH", url: `${WS}/courses/${courseId}`, headers: adminHeaders, payload });
  await expectOk(res, 200, "patch course");
  await waitForPublished(courseId);
  return res;
}

/** `platform_course_meta.version` — set once the course has been published at least once. */
export async function readCourseVersion(courseId: string): Promise<number> {
  return withSuperAdminTransaction(async (client) => {
    const r = await client.query<{ version: number }>(`SELECT version FROM platform_course_meta WHERE course_id = $1`, [courseId]);
    return r.rows[0]!.version;
  });
}

/**
 * The version bump runs in an onResponse hook, which can resolve after `server.inject` returns. Polls briefly until
 * `predicate` holds; returns the last value either way.
 */
export async function waitFor<T>(read: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    value = await read();
  }
  return value;
}

export async function seedTenantWithCourseManage(permissions: string[] = ["course.manage"]): Promise<{ headers: Headers; tenantId: string; userId: string }> {
  const tenantId = randomUUID();
  await seedTenant(tenantId);
  const userId = randomUUID();
  await seedUser(tenantId, userId);
  await seedUserWithRole(tenantId, userId, permissions);
  return { headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId }, tenantId, userId };
}

