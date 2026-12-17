import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requirePermission, userHasAnyPermission } from "../permissions/require-permission";
import { contentItems } from "../db/schema/course-content";
import { courses } from "../db/schema/courses";
import { courseAuthors } from "../db/schema/course-authors";
import { fileAttachments } from "../db/schema/file-attachments";
import { platformFileAttachments } from "../db/schema/platform-courses";
import { users } from "../db/schema/users";
import { validateAgainstAllowlist } from "./attachment-allowlist";
import { revertToDraftIfPublished } from "../courses/revert-course-to-draft";
import * as storage from "../storage/storage";
import { resolveTenantStorageFolder } from "../storage/tenant-storage-path";
import { VIDEO_DOWNLOAD_URL_EXPIRY_SECONDS } from "../storage/multipart-config";
import type { Db } from "../db/client";
import { isContentItemVisibleToCaller, isCourseVisibleToCaller } from "../courses/tenant-course-routes";

type FileAttachmentRow = typeof fileAttachments.$inferSelect;

interface CreateAttachmentBody {
  /** Defaults to `"file"` (the original, presigned-upload flow) when omitted. `"link"` skips storage
   * entirely — a plain external URL, `status:'ready'` immediately. */
  kind?: "file" | "link";
  /** The file's original name (`kind:"file"`) or the link's display title (`kind:"link"`) — one field
   * doing double duty as "this attachment's title" either way. */
  fileName?: string;
  contentType?: string;
  sizeBytes?: number;
  url?: string;
}

/**
 * File reuse (Course Creation File Manager) means a `storage_key` can now legitimately be referenced
 * by more than one `file_attachments` row — and, via `clone-platform-course.ts`, a tenant row can
 * already share its `storage_key` with a `platform_file_attachments` row the platform (and every
 * other tenant that cloned the same course) still owns. Deleting an R2 object out from under a
 * reference that's still live would silently break whatever else points at it, so every deletion path
 * must check for *other* referrers first — this is that check, shared by both the bulk
 * (`deleteAllAttachmentsForEntity`) and single-attachment (`DELETE /tenant/attachments/:id`) delete
 * paths below.
 *
 * `request.tenantDb` already runs the whole request inside one transaction (`tenant-context.ts`), so
 * "delete the row(s), then check what's left" is naturally atomic *within this request*. Across
 * concurrent requests deleting different rows that share the same key, though, two transactions could
 * each see the other's row as still present (not yet committed) and both conclude "still referenced" —
 * safe (just a harmless leaked object), but the opposite race — both concluding "I'm the last
 * reference" while the other is still mid-flight — is the one that must never happen. A
 * `pg_advisory_xact_lock` keyed on the storage key serializes exactly that: the second deleter blocks
 * until the first's transaction fully commits (or rolls back), so its own count query always sees a
 * fully-settled view. No new infrastructure — this is a built-in Postgres primitive, auto-released at
 * end of transaction.
 *
 * Only counts `file_attachments` rows *this tenant can see* (RLS-scoped, matching every other query in
 * this file) plus any `platform_file_attachments` row (unrestricted, no RLS) — it can't see another
 * tenant's own `file_attachments` rows referencing the same platform-sourced key. In practice that gap
 * only matters if the platform's own attachment row was itself deleted while ≥2 tenants still
 * reference the object; documented as a known residual gap rather than solved here (would need a
 * cross-tenant, RLS-bypassing query — out of scope for this pass).
 */
/**
 * Video Lesson Upload — a `pending` attachment with a multipart session in progress has no real R2
 * object yet (`completeMultipartUpload` never ran), so `deleteObjectIfUnreferenced`'s plain
 * `deleteObject` call wouldn't clean it up: R2 tracks an in-progress multipart upload separately from
 * any object at that key, and DeleteObject has nothing to affect until the upload is completed or
 * explicitly aborted. Shared by the single-attachment DELETE route, `deleteAllAttachmentsForEntity`
 * (so deleting an abandoned draft lesson cleans up its incomplete upload too), and the video upload
 * routes' own "replace" and "abort" actions — the one place this cleanup step lives, rather than
 * reimplemented at each call site. Best-effort: an error here (e.g. the upload was already
 * completed/aborted by the time this runs) must never block the row/data cleanup that matters more.
 */
export async function abortMultipartIfPending(row: { storageKey: string | null; multipartUploadId: string | null }): Promise<void> {
  if (!row.multipartUploadId || !row.storageKey) return;
  try {
    await storage.abortMultipartUpload(row.storageKey, row.multipartUploadId);
  } catch (err) {
    console.error(`Failed to abort multipart upload ${row.multipartUploadId} for ${row.storageKey}:`, err);
  }
}

async function deleteObjectIfUnreferenced(tenantDb: Db, storageKey: string): Promise<void> {
  await tenantDb.execute(sql`select pg_advisory_xact_lock(hashtext(${storageKey}))`);

  // Any tenant's row still pointing at this key keeps the object alive — including the Platform workspace's
  // original of a marketplace file, and every other tenant's clone of it. Row-level security hides those rows
  // from this tenant's connection, so the check temporarily opts into the cross-tenant, read-only
  // `storage_reference_check` policy (0210) and switches it straight back off.
  await tenantDb.execute(sql`select set_config('app.storage_gc', 'true', true)`);
  let referenced: boolean;
  try {
    const [anyRef] = await tenantDb
      .select({ id: fileAttachments.id })
      .from(fileAttachments)
      .where(eq(fileAttachments.storageKey, storageKey))
      .limit(1);
    referenced = Boolean(anyRef);
  } finally {
    await tenantDb.execute(sql`select set_config('app.storage_gc', 'false', true)`);
  }
  if (referenced) return;

  // Legacy table, kept for rows from before the marketplace moved into the workspace.
  const [platformRef] = await tenantDb
    .select({ id: platformFileAttachments.id })
    .from(platformFileAttachments)
    .where(eq(platformFileAttachments.storageKey, storageKey))
    .limit(1);
  if (platformRef) return;

  await storage.deleteObject(storageKey);
}

type ReuseResolution =
  | { ok: true; source: FileAttachmentRow }
  | { ok: false; status: number; message: string };

/**
 * Shared validation for every "reuse an existing tenant file" endpoint (Course Creation File Manager,
 * course-image picker) — resolves `sourceAttachmentId` via `tenantDb` (RLS-scoped, so a cross-tenant
 * id already matches no row) with an explicit `tenantId` check as defense-in-depth, then confirms it's
 * a `kind:"file"`, `status:"ready"` row. A caller needing a stricter allowlist than what the source was
 * originally validated against (e.g. reusing into a course image, `attachment-allowlist.ts`'s tightest
 * entry) runs `validateAgainstAllowlist` itself afterward — every allowlist in this codebase is either
 * equal to or a strict subset of `content_item`'s (the most permissive: same image types plus PDF, a
 * larger size cap), so nothing already valid for `course`/`course_author` can ever fail reuse *into* a
 * content item.
 */
export async function resolveReusableSourceFile(
  tenantDb: Db,
  tenantId: string,
  sourceAttachmentId: string,
): Promise<ReuseResolution> {
  const [source] = await tenantDb.select().from(fileAttachments).where(eq(fileAttachments.id, sourceAttachmentId));
  if (!source || source.tenantId !== tenantId) {
    return { ok: false, status: 404, message: "Not found" };
  }
  if (source.kind !== "file" || !source.storageKey) {
    return { ok: false, status: 422, message: "Only uploaded files can be reused" };
  }
  if (source.status !== "ready") {
    return { ok: false, status: 422, message: "Only a ready attachment can be reused" };
  }
  return { ok: true, source };
}

/**
 * data-model.md / research.md §9. Deletes every attachment belonging to a given entity — the rows
 * always, their underlying R2 objects only once no other attachment (tenant or platform) still
 * references the same `storage_key` (see `deleteObjectIfUnreferenced` above). Wired into
 * content-item, course-author, and course delete (which also cascades through its content items).
 * Trusts its caller to have already checked permission — this function has no `request`/user context
 * of its own to check against. A `link`-kind row has no `storageKey` (nothing was ever uploaded to R2
 * for it) — only `file`-kind rows need a `deleteObject` call.
 *
 * `excludeId`, when given, skips one row — for a "reuse an existing file as this entity's own image"
 * flow that inserts the new row *before* calling this (see the `.../image/reuse` routes below): the
 * new row may legitimately share its `storage_key` with the very old row(s) being cleaned up here
 * (reusing the entity's OWN current image, which naturally appears in its own "recent files" list) —
 * without the exclusion, deleting the old row first would leave nothing referencing that key yet,
 * `deleteObjectIfUnreferenced` would delete the R2 object, and the new row just inserted would point
 * at a now-dead key. Insert-then-delete-excluding-the-new-row instead means the check always sees the
 * new row as a live reference when the key is shared, and the object survives.
 */
export async function deleteAllAttachmentsForEntity(
  tenantDb: Db,
  entityType: string,
  entityId: string,
  excludeId?: string,
): Promise<void> {
  const rows = await tenantDb
    .select({ id: fileAttachments.id, storageKey: fileAttachments.storageKey, multipartUploadId: fileAttachments.multipartUploadId })
    .from(fileAttachments)
    .where(
      and(
        eq(fileAttachments.entityType, entityType),
        eq(fileAttachments.entityId, entityId),
        ...(excludeId ? [sql`${fileAttachments.id} != ${excludeId}`] : []),
      ),
    );

  if (rows.length === 0) return;

  for (const row of rows) {
    await abortMultipartIfPending(row);
  }

  await tenantDb.delete(fileAttachments).where(inArray(fileAttachments.id, rows.map((r) => r.id)));

  const uniqueStorageKeys = [...new Set(rows.map((r) => r.storageKey).filter((key): key is string => !!key))];
  for (const key of uniqueStorageKeys) {
    await deleteObjectIfUnreferenced(tenantDb, key);
  }
}

/** Shared by both this file's own routes and the video upload routes (`tenant-video-upload-routes.ts`)
 * — resolving a content item's parent course is a plain `tenantDb` lookup with no route/request
 * context of its own. `type`/`status` are also selected so `revertCourseForAttachment` below can
 * decide whether a *courseless* item (a standalone assessment, which has no parent course to revert)
 * needs its own status reverted instead. */
/** Same rule the curriculum routes apply: a course item follows its course's visibility, a standalone
 * (courseless) item follows its own assignments. Course managers bypass both. */
async function canCallerSeeContentItem(tenantDb: Db, userId: string, item: { id: string; courseId: string | null }) {
  return item.courseId
    ? isCourseVisibleToCaller(tenantDb, userId, item.courseId)
    : isContentItemVisibleToCaller(tenantDb, userId, item.id);
}

export async function resolveContentItem(tenantDb: Db, contentItemId: string) {
  const [item] = await tenantDb
    .select({ id: contentItems.id, courseId: contentItems.courseId, type: contentItems.type, status: contentItems.status })
    .from(contentItems)
    .where(eq(contentItems.id, contentItemId));
  return item ?? null;
}

/** Course Content Draft-Reversion, applied to the polymorphic `file_attachments` table — resolves
 * which course (if any) an attachment row belongs to and reverts it, covering both a course's own
 * image (`entityType: "course"`, `entityId` IS the courseId) and a lesson resource/image
 * (`entityType: "content_item"`, one lookup to its parent course). A *courseless* item — a standalone
 * assessment's own question media or cover image — has no parent course to revert, so it reverts its
 * own `status` instead (same "editing a published thing un-publishes it" rule, just applied to the
 * item itself rather than a course). Every other `entityType` (`course_author`, and the platform-side
 * ones this route never touches) isn't course content, so it's a no-op — the caller doesn't need to
 * branch on `entityType` itself. Exported for reuse by the video upload routes (uploading/replacing a
 * lesson's video is exactly this same "attachment changed" event). */
export async function revertCourseForAttachment(tenantDb: Db, attachment: FileAttachmentRow): Promise<void> {
  if (attachment.entityType === "course") {
    await revertToDraftIfPublished(tenantDb, attachment.entityId);
  } else if (attachment.entityType === "content_item" || attachment.entityType === "content_item_image") {
    const item = await resolveContentItem(tenantDb, attachment.entityId);
    if (item?.courseId) {
      await revertToDraftIfPublished(tenantDb, item.courseId);
    } else if (item && item.type === "test" && item.status === "published") {
      await tenantDb.update(contentItems).set({ status: "draft" }).where(eq(contentItems.id, item.id));
    }
  }
}

/** Shared response-row shape for a `file_attachments` row — used by this file's own routes and by
 * the video upload routes, which return the same attachment shape from their `complete` endpoint. */
export async function toAttachmentResponseRow(tenantDb: Db, row: FileAttachmentRow) {
  let createdBy: { id: string; fullName: string } | null = null;
  if (row.createdByUserId) {
    const [u] = await tenantDb.select({ id: users.id, fullName: users.fullName }).from(users).where(eq(users.id, row.createdByUserId));
    createdBy = u ?? null;
  }
  return {
    id: row.id,
    kind: row.kind,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    url: row.url,
    status: row.status,
    createdBy,
    createdAt: row.createdAt,
  };
}

/** contracts/file-attachment-api.md. All routes operate through `request.tenantDb` (RLS-scoped) — no
 * route ever takes or trusts a client-supplied tenant id. Reuses `course.view`/`course.manage` — no
 * new permission keys (research.md §8's spec, FR-011). */
const tenantAttachmentRoutes: FastifyPluginAsync = async (fastify) => {
  const toResponseRow = toAttachmentResponseRow;

  // POST /tenant/content-items/:contentItemId/attachments — spec FR-001/FR-002/FR-005/FR-012, contracts
  // §POST. Extended with a `kind:"link"` variant (a lesson resource can be a plain external URL, no
  // file) that skips the presigned-upload dance entirely and inserts directly as `status:'ready'`.
  fastify.post<{ Params: { contentItemId: string }; Body: CreateAttachmentBody }>(
    "/tenant/content-items/:contentItemId/attachments",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const body = request.body ?? {};

      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      if (body.kind === "link") {
        if (!body.fileName?.trim() || !body.url?.trim()) {
          return reply.code(400).send({ success: false, message: "fileName and url are required" });
        }
        const [created] = await request.tenantDb
          .insert(fileAttachments)
          .values({
            tenantId: request.user!.tenantId,
            entityType: "content_item",
            entityId: contentItemId,
            kind: "link",
            fileName: body.fileName.trim(),
            url: body.url.trim(),
            status: "ready",
            createdByUserId: request.user!.id,
          })
          .returning();
        if (item.courseId) await revertToDraftIfPublished(request.tenantDb, item.courseId);
        return reply.code(201).send({ success: true, data: await toResponseRow(request.tenantDb, created) });
      }

      if (!storage.isStorageConfigured()) {
        return reply.code(503).send({ success: false, message: "Storage is not configured" });
      }
      if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
        return reply.code(400).send({ success: false, message: "fileName, contentType, and a positive sizeBytes are required" });
      }

      const validation = validateAgainstAllowlist("content_item", body.contentType, body.sizeBytes);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      const attachmentId = randomUUID();
      const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
      const storageKey = `${tenantFolder}/content_item/${contentItemId}/${attachmentId}/${body.fileName.trim()}`;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          id: attachmentId,
          tenantId: request.user!.tenantId,
          entityType: "content_item",
          entityId: contentItemId,
          kind: "file",
          fileName: body.fileName.trim(),
          contentType: body.contentType,
          sizeBytes: body.sizeBytes,
          storageKey,
          status: "pending",
          createdByUserId: request.user!.id,
        })
        .returning();

      const uploadUrl = await storage.createPresignedUploadUrl(created.storageKey!, created.contentType!, created.sizeBytes!);
      return reply.code(201).send({ success: true, data: { id: created.id, uploadUrl } });
    },
  );

  // POST /tenant/courses/:courseId/image — course-image upload, mirroring the content-item file-upload
  // flow above (`entity_type: "course"`). A course only ever has one current image — any prior one is
  // deleted first (R2 object + row) before minting the new pending row + presigned upload URL.
  fastify.post<{ Params: { courseId: string }; Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>(
    "/tenant/courses/:courseId/image",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      if (!storage.isStorageConfigured()) {
        return reply.code(503).send({ success: false, message: "Storage is not configured" });
      }
      const { courseId } = request.params;
      const body = request.body ?? {};
      if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
        return reply.code(400).send({ success: false, message: "fileName, contentType, and a positive sizeBytes are required" });
      }

      const [course] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const validation = validateAgainstAllowlist("course", body.contentType, body.sizeBytes);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      await deleteAllAttachmentsForEntity(request.tenantDb, "course", courseId);

      const attachmentId = randomUUID();
      const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
      const storageKey = `${tenantFolder}/course/${courseId}/${attachmentId}/${body.fileName.trim()}`;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          id: attachmentId,
          tenantId: request.user!.tenantId,
          entityType: "course",
          entityId: courseId,
          kind: "file",
          fileName: body.fileName.trim(),
          contentType: body.contentType,
          sizeBytes: body.sizeBytes,
          storageKey,
          status: "pending",
          createdByUserId: request.user!.id,
        })
        .returning();

      const uploadUrl = await storage.createPresignedUploadUrl(created.storageKey!, created.contentType!, created.sizeBytes!);
      return reply.code(201).send({ success: true, data: { id: created.id, uploadUrl } });
    },
  );

  // POST /tenant/content-items/:contentItemId/image — Standalone Assessments' own cover-image upload
  // (Assessment Builder Details tab), mirroring the course-image route above (`entity_type:
  // "content_item_image"`, single current image, prior one deleted first). A distinct entity type from
  // `content_item`'s own generic attachments (lesson resources, per-question media) — those accumulate
  // and share the entity id, so "the one current cover image" needs its own slot to stay unambiguous.
  fastify.post<{ Params: { contentItemId: string }; Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>(
    "/tenant/content-items/:contentItemId/image",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      if (!storage.isStorageConfigured()) {
        return reply.code(503).send({ success: false, message: "Storage is not configured" });
      }
      const { contentItemId } = request.params;
      const body = request.body ?? {};
      if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
        return reply.code(400).send({ success: false, message: "fileName, contentType, and a positive sizeBytes are required" });
      }

      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const validation = validateAgainstAllowlist("content_item_image", body.contentType, body.sizeBytes);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      await deleteAllAttachmentsForEntity(request.tenantDb, "content_item_image", contentItemId);

      const attachmentId = randomUUID();
      const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
      const storageKey = `${tenantFolder}/content_item_image/${contentItemId}/${attachmentId}/${body.fileName.trim()}`;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          id: attachmentId,
          tenantId: request.user!.tenantId,
          entityType: "content_item_image",
          entityId: contentItemId,
          kind: "file",
          fileName: body.fileName.trim(),
          contentType: body.contentType,
          sizeBytes: body.sizeBytes,
          storageKey,
          status: "pending",
          createdByUserId: request.user!.id,
        })
        .returning();

      const uploadUrl = await storage.createPresignedUploadUrl(created.storageKey!, created.contentType!, created.sizeBytes!);
      return reply.code(201).send({ success: true, data: { id: created.id, uploadUrl } });
    },
  );

  // POST /tenant/content-items/:contentItemId/image/reuse — Assessment Builder's own "choose from
  // existing files" picker, mirroring `POST /tenant/courses/:courseId/image/reuse`'s exact
  // "delete any prior image first, single current image" behavior, minus the presigned-upload round
  // trip. Re-validates against the `content_item_image` allowlist even though the source was already
  // validated once at its original upload — it may have been uploaded under a more permissive
  // allowlist (e.g. `content_item`'s own, which also allows PDF/video/audio).
  fastify.post<{ Params: { contentItemId: string }; Body: { sourceAttachmentId?: string } }>(
    "/tenant/content-items/:contentItemId/image/reuse",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const sourceAttachmentId = request.body?.sourceAttachmentId?.trim();
      if (!sourceAttachmentId) {
        return reply.code(400).send({ success: false, message: "sourceAttachmentId is required" });
      }

      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const resolution = await resolveReusableSourceFile(request.tenantDb, request.user!.tenantId, sourceAttachmentId);
      if (!resolution.ok) {
        return reply.code(resolution.status).send({ success: false, message: resolution.message });
      }
      const { source } = resolution;

      const validation = validateAgainstAllowlist("content_item_image", source.contentType!, source.sizeBytes!);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      // Insert the new row BEFORE deleting the old one(s) — see `deleteAllAttachmentsForEntity`'s own
      // `excludeId` doc comment. Reusing this entity's own current image (which naturally shows up in
      // its own "recent files" strip) shares `source.storageKey` with the row about to be deleted;
      // inserting first means that shared key is never briefly unreferenced.
      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          tenantId: request.user!.tenantId,
          entityType: "content_item_image",
          entityId: contentItemId,
          kind: "file",
          fileName: source.fileName,
          contentType: source.contentType,
          sizeBytes: source.sizeBytes,
          storageKey: source.storageKey,
          status: "ready",
          createdByUserId: request.user!.id,
        })
        .returning();
      await deleteAllAttachmentsForEntity(request.tenantDb, "content_item_image", contentItemId, created.id);
      await revertCourseForAttachment(request.tenantDb, created);

      return reply.code(201).send({ success: true, data: await toResponseRow(request.tenantDb, created) });
    },
  );

  // POST /tenant/course-authors/:authorId/image — author profile-image upload, same pattern as the
  // course-image route above (`entity_type: "course_author"`, single current image, prior one
  // deleted first).
  fastify.post<{ Params: { authorId: string }; Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>(
    "/tenant/course-authors/:authorId/image",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      if (!storage.isStorageConfigured()) {
        return reply.code(503).send({ success: false, message: "Storage is not configured" });
      }
      const { authorId } = request.params;
      const body = request.body ?? {};
      if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
        return reply.code(400).send({ success: false, message: "fileName, contentType, and a positive sizeBytes are required" });
      }

      const [author] = await request.tenantDb.select({ id: courseAuthors.id }).from(courseAuthors).where(eq(courseAuthors.id, authorId));
      if (!author) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const validation = validateAgainstAllowlist("course_author", body.contentType, body.sizeBytes);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      await deleteAllAttachmentsForEntity(request.tenantDb, "course_author", authorId);

      const attachmentId = randomUUID();
      const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
      const storageKey = `${tenantFolder}/course_author/${authorId}/${attachmentId}/${body.fileName.trim()}`;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          id: attachmentId,
          tenantId: request.user!.tenantId,
          entityType: "course_author",
          entityId: authorId,
          kind: "file",
          fileName: body.fileName.trim(),
          contentType: body.contentType,
          sizeBytes: body.sizeBytes,
          storageKey,
          status: "pending",
          createdByUserId: request.user!.id,
        })
        .returning();

      const uploadUrl = await storage.createPresignedUploadUrl(created.storageKey!, created.contentType!, created.sizeBytes!);
      return reply.code(201).send({ success: true, data: { id: created.id, uploadUrl } });
    },
  );

  // POST /tenant/users/:userId/avatar — profile-picture upload, same pattern as course-author's
  // image upload above (`entity_type: "user_avatar"`, single current image, prior one deleted
  // first). Self-service only: a user uploads their own avatar, never someone else's, mirroring
  // how the fullscreen User Profile page's Edit action itself is self-only.
  fastify.post<{ Params: { userId: string }; Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>(
    "/tenant/users/:userId/avatar",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      if (!storage.isStorageConfigured()) {
        return reply.code(503).send({ success: false, message: "Storage is not configured" });
      }
      const { userId } = request.params;
      if (userId !== request.user!.id) {
        return reply.code(403).send({ success: false, message: "You can only upload your own profile picture." });
      }
      const body = request.body ?? {};
      if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
        return reply.code(400).send({ success: false, message: "fileName, contentType, and a positive sizeBytes are required" });
      }

      const validation = validateAgainstAllowlist("user_avatar", body.contentType, body.sizeBytes);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      await deleteAllAttachmentsForEntity(request.tenantDb, "user_avatar", userId);

      const attachmentId = randomUUID();
      const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
      const storageKey = `${tenantFolder}/user_avatar/${userId}/${attachmentId}/${body.fileName.trim()}`;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          id: attachmentId,
          tenantId: request.user!.tenantId,
          entityType: "user_avatar",
          entityId: userId,
          kind: "file",
          fileName: body.fileName.trim(),
          contentType: body.contentType,
          sizeBytes: body.sizeBytes,
          storageKey,
          status: "pending",
          createdByUserId: request.user!.id,
        })
        .returning();

      const uploadUrl = await storage.createPresignedUploadUrl(created.storageKey!, created.contentType!, created.sizeBytes!);
      return reply.code(201).send({ success: true, data: { id: created.id, uploadUrl } });
    },
  );

  // POST /tenant/attachments/:attachmentId/confirm — spec FR-004, contracts §POST confirm. Only ever
  // applies to a `kind:"file"` row — a `kind:"link"` row is already `status:'ready'` from creation.
  // `course.manage` gates every entity type except `user_avatar`, which is self-service (confirming
  // your own just-uploaded profile picture needs no course-management permission at all).
  fastify.post<{ Params: { attachmentId: string } }>(
    "/tenant/attachments/:attachmentId/confirm",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { attachmentId } = request.params;
      const [existing] = await request.tenantDb.select().from(fileAttachments).where(eq(fileAttachments.id, attachmentId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (existing.entityType === "user_avatar") {
        if (existing.entityId !== request.user!.id) {
          return reply.code(403).send({ success: false, message: "Forbidden" });
        }
      } else if (!(await userHasAnyPermission(request.tenantDb, request.user!.id, ["course.manage"]))) {
        return reply.code(403).send({ success: false, message: "Forbidden" });
      }
      if (existing.kind !== "file" || !existing.storageKey) {
        return reply.code(422).send({ success: false, message: "Only file attachments can be confirmed" });
      }

      const head = await storage.headObject(existing.storageKey);
      if (!head.exists || head.sizeBytes !== existing.sizeBytes) {
        return reply.code(409).send({ success: false, message: "Upload not found in storage, or size mismatch" });
      }

      const [updated] = await request.tenantDb
        .update(fileAttachments)
        .set({ status: "ready", updatedAt: new Date() })
        .where(eq(fileAttachments.id, attachmentId))
        .returning();

      await revertCourseForAttachment(request.tenantDb, updated);
      return reply.code(200).send({ success: true, data: await toResponseRow(request.tenantDb, updated) });
    },
  );

  // GET /tenant/content-items/:contentItemId/attachments — spec FR-006, contracts §GET list.
  fastify.get<{ Params: { contentItemId: string } }>(
    "/tenant/content-items/:contentItemId/attachments",
    // "My Learning" is open to any authenticated tenant user, so this route applies the same per-course
    // visibility rule as the curriculum routes: a caller who can't see the course gets a 404.
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item || !(await canCallerSeeContentItem(request.tenantDb, request.user!.id, item))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const ready = await request.tenantDb
        .select()
        .from(fileAttachments)
        .where(
          and(
            eq(fileAttachments.entityType, "content_item"),
            eq(fileAttachments.entityId, contentItemId),
            eq(fileAttachments.status, "ready"),
          ),
        )
        .orderBy(fileAttachments.createdAt);

      const data = await Promise.all(ready.map((r) => toResponseRow(request.tenantDb, r)));
      return { success: true, data };
    },
  );

  // GET /tenant/attachments/:attachmentId/download-url — spec FR-007, contracts §GET download-url. A
  // `kind:"link"` row has no object to sign a URL for — its `url` field already is the destination.
  fastify.get<{ Params: { attachmentId: string } }>(
    "/tenant/attachments/:attachmentId/download-url",
    // "My Learning" is open to any authenticated tenant user, so this route applies the same per-course
    // visibility rule as the curriculum routes: a caller who can't see the course gets a 404.
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { attachmentId } = request.params;
      const [existing] = await request.tenantDb.select().from(fileAttachments).where(eq(fileAttachments.id, attachmentId));
      if (!existing || existing.status !== "ready") {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // Attachments hang off content items and courses; avatars/author photos are shown tenant-wide.
      let visible = true;
      if (existing.entityType === "content_item" || existing.entityType === "content_item_image") {
        const owner = await resolveContentItem(request.tenantDb, existing.entityId);
        visible = !!owner && (await canCallerSeeContentItem(request.tenantDb, request.user!.id, owner));
      } else if (existing.entityType === "course") {
        visible = await isCourseVisibleToCaller(request.tenantDb, request.user!.id, existing.entityId);
      }
      if (!visible) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const isVideo = existing.contentType?.startsWith("video/") ?? false;
      const downloadUrl =
        existing.kind === "link"
          ? existing.url!
          : await storage.createPresignedDownloadUrl(existing.storageKey!, isVideo ? VIDEO_DOWNLOAD_URL_EXPIRY_SECONDS : undefined);
      return { success: true, data: { downloadUrl } };
    },
  );

  // DELETE /tenant/attachments/:attachmentId — spec FR-008, contracts §DELETE. A `kind:"link"` row has
  // no R2 object to delete — just the row. Row is deleted first, then the object is only deleted if no
  // other attachment (tenant or platform) still references the same `storage_key` — see
  // `deleteObjectIfUnreferenced`.
  fastify.delete<{ Params: { attachmentId: string } }>(
    "/tenant/attachments/:attachmentId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { attachmentId } = request.params;
      const [existing] = await request.tenantDb.select().from(fileAttachments).where(eq(fileAttachments.id, attachmentId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      await abortMultipartIfPending(existing);
      await request.tenantDb.delete(fileAttachments).where(eq(fileAttachments.id, attachmentId));
      if (existing.storageKey) {
        await deleteObjectIfUnreferenced(request.tenantDb, existing.storageKey);
      }
      await revertCourseForAttachment(request.tenantDb, existing);
      return reply.code(200).send({ success: true });
    },
  );

  // GET /tenant/files — Course Creation File Manager + course-image picker. Lists every ready,
  // `kind:"file"` attachment belonging to the tenant (RLS-scoped — same convention as every other
  // route in this file, no explicit tenant filter needed), deduped by `storage_key` so a file already
  // reused across multiple entities (via the reuse routes above) appears once, not once per reference.
  // `link`-kind rows are excluded — reusing a link is just re-entering its URL via the normal create
  // route; there's no upload to dedupe. The response `id` (the oldest attachment row for that storage
  // key) is what the reuse routes above expect as `sourceAttachmentId`. Every image row also carries a
  // presigned `thumbnailUrl` (the course-image picker's gallery grid) — cheap to compute even for
  // callers that don't render it (`createPresignedDownloadUrl` is local HMAC signing, no R2 round
  // trip), so it's unconditional rather than opt-in via a query param.
  fastify.get(
    "/tenant/files",
    // Scoped to course.manage (not just requireTenantUserSession(), unlike the per-entity list route
    // above) — this is a tenant-wide listing, a broader disclosure than one entity's attachments, so
    // it's kept to the same role that can already create/delete attachments.
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request) => {
      const rows = await request.tenantDb
        .select()
        .from(fileAttachments)
        .where(and(eq(fileAttachments.kind, "file"), eq(fileAttachments.status, "ready")))
        .orderBy(fileAttachments.createdAt);

      const byStorageKey = new Map<string, FileAttachmentRow>();
      for (const row of rows) {
        if (row.storageKey && !byStorageKey.has(row.storageKey)) {
          byStorageKey.set(row.storageKey, row);
        }
      }
      const deduped = [...byStorageKey.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

      const storageConfigured = storage.isStorageConfigured();
      const data = await Promise.all(
        deduped.map(async (r) => {
          const base = await toResponseRow(request.tenantDb, r);
          const isImage = r.contentType?.startsWith("image/") ?? false;
          const thumbnailUrl = isImage && r.storageKey && storageConfigured ? await storage.createPresignedDownloadUrl(r.storageKey) : null;
          return { ...base, thumbnailUrl };
        }),
      );
      return { success: true, data };
    },
  );

  // POST /tenant/content-items/:contentItemId/attachments/reuse — Course Creation File Manager.
  // Attaches an *existing* tenant file to another content item without a presigned-upload round trip
  // or any new R2 object: copies `storageKey`/`fileName`/`contentType`/`sizeBytes` from the source row
  // into a brand-new `file_attachments` row, `status:'ready'` immediately. Mirrors exactly what
  // `clone-platform-course.ts` already does when cloning a platform attachment into a tenant.
  fastify.post<{ Params: { contentItemId: string }; Body: { sourceAttachmentId?: string } }>(
    "/tenant/content-items/:contentItemId/attachments/reuse",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { contentItemId } = request.params;
      const sourceAttachmentId = request.body?.sourceAttachmentId?.trim();
      if (!sourceAttachmentId) {
        return reply.code(400).send({ success: false, message: "sourceAttachmentId is required" });
      }

      const item = await resolveContentItem(request.tenantDb, contentItemId);
      if (!item) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const resolution = await resolveReusableSourceFile(request.tenantDb, request.user!.tenantId, sourceAttachmentId);
      if (!resolution.ok) {
        return reply.code(resolution.status).send({ success: false, message: resolution.message });
      }
      const { source } = resolution;

      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          tenantId: request.user!.tenantId,
          entityType: "content_item",
          entityId: contentItemId,
          kind: "file",
          fileName: source.fileName,
          contentType: source.contentType,
          sizeBytes: source.sizeBytes,
          storageKey: source.storageKey,
          status: "ready",
          createdByUserId: request.user!.id,
        })
        .returning();
      if (item.courseId) await revertToDraftIfPublished(request.tenantDb, item.courseId);

      return reply.code(201).send({ success: true, data: await toResponseRow(request.tenantDb, created) });
    },
  );

  // POST /tenant/courses/:courseId/image/reuse — Course Details' course-image picker. Attaches an
  // existing tenant image as this course's image, mirroring `POST /tenant/courses/:courseId/image`'s
  // "delete any prior image first, a course only ever has one current image" behavior, but skipping
  // the presigned-upload round trip and R2 object entirely — same shared-storage-key pattern as the
  // content-item reuse route above. Re-validates against the `course` allowlist (image-only, 5 MB
  // cap) even though the source was already validated once at its original upload — it may have been
  // uploaded under a more permissive allowlist (e.g. `content_item`'s 25 MB/PDF-inclusive one).
  fastify.post<{ Params: { courseId: string }; Body: { sourceAttachmentId?: string } }>(
    "/tenant/courses/:courseId/image/reuse",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const sourceAttachmentId = request.body?.sourceAttachmentId?.trim();
      if (!sourceAttachmentId) {
        return reply.code(400).send({ success: false, message: "sourceAttachmentId is required" });
      }

      const [course] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
      if (!course) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const resolution = await resolveReusableSourceFile(request.tenantDb, request.user!.tenantId, sourceAttachmentId);
      if (!resolution.ok) {
        return reply.code(resolution.status).send({ success: false, message: resolution.message });
      }
      const { source } = resolution;

      const validation = validateAgainstAllowlist("course", source.contentType!, source.sizeBytes!);
      if (validation.error) {
        return reply.code(422).send({ success: false, message: validation.error });
      }

      // Insert the new row BEFORE deleting the old one — see `deleteAllAttachmentsForEntity`'s own
      // `excludeId` doc comment. Reusing the course's OWN current image (which naturally shows up in
      // its own "recent files" strip) shares `source.storageKey` with the row about to be deleted;
      // inserting first means that shared key is never briefly unreferenced.
      const [created] = await request.tenantDb
        .insert(fileAttachments)
        .values({
          tenantId: request.user!.tenantId,
          entityType: "course",
          entityId: courseId,
          kind: "file",
          fileName: source.fileName,
          contentType: source.contentType,
          sizeBytes: source.sizeBytes,
          storageKey: source.storageKey,
          status: "ready",
          createdByUserId: request.user!.id,
        })
        .returning();
      await deleteAllAttachmentsForEntity(request.tenantDb, "course", courseId, created.id);
      await revertToDraftIfPublished(request.tenantDb, courseId);

      return reply.code(201).send({ success: true, data: await toResponseRow(request.tenantDb, created) });
    },
  );
};

export default tenantAttachmentRoutes;
