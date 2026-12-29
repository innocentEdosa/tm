import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../../tenant-auth/require-tenant-user-session";
import { requirePermission } from "../../permissions/require-permission";
import { aiCourseDraftLessons, aiCourseDrafts } from "../../db/schema/ai-course-drafts";
import { contentItems } from "../../db/schema/course-content";
import { fileAttachments } from "../../db/schema/file-attachments";
import { resolveReusableSourceFile } from "../../attachments/tenant-attachment-routes";
import { CourseService, GENERATION_LIMITS, type GenerateCourseStructureInput } from "../../courses/course-service";
import * as storage from "../../storage/storage";
import { resolveTenantStorageFolder } from "../../storage/tenant-storage-path";
import { validateAgainstAllowlist } from "../../attachments/attachment-allowlist";
import { extractDocumentText, DocumentExtractionError } from "../document-extraction";
import { isVideoAvailable, pickRandomVideoLook, videoLookIsInPool, type VideoLook } from "../video/video-settings";
import { createVideoJobs } from "../video/video-jobs";
import { VideoBudgetExceededError, assertWithinVideoBudget, getVideoBudgetStatus } from "../video/video-budget";
import { estimateVideoCost } from "../video/video-estimate";
import { resolveVideoModel } from "../video/video-settings";
import { applyCoverImage } from "./cover-image";
import { sanitizeLessonHtml, validateQuestions, cleanScript } from "./generate";
import { runContentJob, runOutlineJob, STALE_AFTER_MS, type JobRuntime } from "./jobs";
import {
  DURATION_PLANS,
  briefSchema,
  courseKindForFormat,
  lessonContentSchema,
  normalizeOutline,
  outlineEditSchema,
  type CourseBrief,
  type CourseOutline,
  type LessonContent,
} from "./types";

const IMAGE_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_DRAFTS_PER_HOUR = 20;
const MAX_CONCURRENT_GENERATING = 3;
const PREHANDLERS = [requireTenantUserSession(), requirePermission("course.manage")];

type DraftRow = typeof aiCourseDrafts.$inferSelect;
type LessonRow = typeof aiCourseDraftLessons.$inferSelect;

/** Starts `fn` only once the response has been fully sent. The request's transaction commits in an
 * `onSend` hook, so a job started any earlier could read the previous state of the very rows the
 * request just wrote. Must be registered BEFORE `reply.send()`. */
function afterReply(reply: FastifyReply, fn: () => void): void {
  reply.raw.once("close", fn);
}

function fail(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ success: false, message });
}

async function bufferFromStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function isGenerating(status: string): boolean {
  return status === "outline_generating" || status === "content_generating";
}

/** Fails jobs the process lost (a deploy or restart kills in-process generation) so the user is never
 * left watching a spinner that will never finish. Runs on read — no cross-tenant sweeper needed. */
async function recoverIfStale(request: FastifyRequest, draft: DraftRow): Promise<DraftRow> {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);
  const now = new Date();
  let current = draft;
  if (isGenerating(draft.status) && draft.updatedAt < cutoff) {
    if (draft.status === "outline_generating") {
      const [row] = await request.tenantDb
        .update(aiCourseDrafts)
        .set({ status: "failed", failedStage: "outline", errorMessage: "Generation was interrupted. Try again.", updatedAt: now })
        .where(and(eq(aiCourseDrafts.id, draft.id), eq(aiCourseDrafts.status, "outline_generating")))
        .returning();
      current = row ?? draft;
    } else {
      const [row] = await request.tenantDb
        .update(aiCourseDrafts)
        .set({ status: "content_ready", updatedAt: now })
        .where(and(eq(aiCourseDrafts.id, draft.id), eq(aiCourseDrafts.status, "content_generating")))
        .returning();
      current = row ?? draft;
    }
  }
  // Individual lessons (including single-lesson regenerations while the draft itself is ready).
  await request.tenantDb
    .update(aiCourseDraftLessons)
    .set({ status: "failed", errorMessage: "Generation was interrupted. Try again.", updatedAt: now })
    .where(and(eq(aiCourseDraftLessons.draftId, draft.id), eq(aiCourseDraftLessons.status, "generating"), sql`${aiCourseDraftLessons.updatedAt} < ${cutoff}`));
  return current;
}

interface DraftCover {
  storageKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

/** Where scratch cover uploads for one draft live. Never a course path: the object only becomes a
 * course asset when the course is created (as a new attachment row pointing at the same key). */
function coverPrefix(tenantFolder: string, draftId: string): string {
  return `${tenantFolder}/ai-course-drafts/${draftId}/cover/`;
}

async function serializeDraft(draft: DraftRow, lessons: LessonRow[]) {
  const brief = briefSchema.safeParse(draft.brief);
  const kind = brief.success ? courseKindForFormat(brief.data.format) : "article";
  const cover = draft.cover as DraftCover | null;
  let coverUrl: string | null = null;
  if (cover && storage.isStorageConfigured()) {
    coverUrl = await storage.createPresignedDownloadUrl(cover.storageKey).catch(() => null);
  }
  return {
    id: draft.id,
    title: draft.title,
    status: draft.status,
    failedStage: draft.failedStage,
    errorMessage: draft.errorMessage,
    brief: draft.brief,
    kind,
    outline: draft.outline && brief.success ? normalizeOutline(draft.outline as CourseOutline, brief.data) : draft.outline,
    cover: cover ? { fileName: cover.fileName } : null,
    coverUrl,
    hasSource: Boolean(draft.sourceText),
    sourceTruncated: draft.sourceTruncated,
    courseId: draft.courseId,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    lessons: Object.fromEntries(
      lessons.map((lesson) => [lesson.lessonKey, { status: lesson.status, errorMessage: lesson.errorMessage, scriptApproved: lesson.scriptApproved, hasContent: lesson.content !== null }]),
    ),
  };
}

function coverEditable(status: string): boolean {
  return status === "outline_ready" || status === "content_generating" || status === "content_ready";
}

/** Deletes a cover's storage object, but ONLY when it is this draft's own scratch upload. A cover that
 * was picked from the file library points at someone else's object, which must never be deleted here. */
async function deleteScratchCover(request: FastifyRequest, draft: DraftRow, cover: DraftCover | null): Promise<void> {
  if (!cover || !storage.isStorageConfigured()) return;
  const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, draft.tenantId).catch(() => null);
  if (!tenantFolder || !cover.storageKey.startsWith(coverPrefix(tenantFolder, draft.id))) return;
  await storage.deleteObject(cover.storageKey).catch((err) => request.log.warn({ err, storageKey: cover.storageKey }, "AI course draft: couldn't delete a scratch cover image"));
}

async function loadOwnDraft(request: FastifyRequest, id: string): Promise<DraftRow | null> {
  const [draft] = await request.tenantDb.select().from(aiCourseDrafts).where(and(eq(aiCourseDrafts.id, id), eq(aiCourseDrafts.userId, request.user!.id)));
  return draft ?? null;
}

function lessonsOf(outline: CourseOutline) {
  return outline.modules.flatMap((module) => module.lessons);
}

const courseDraftRoutes: FastifyPluginAsync = async (fastify) => {
  const rt = (): JobRuntime => ({ pool: fastify.pg.pool, logger: fastify.log });

  // POST /tenant/ai/course-drafts/document-upload-url — same presigned scratch upload the one-shot
  // generator used; the file is read once on draft creation and deleted.
  fastify.post<{ Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>("/tenant/ai/course-drafts/document-upload-url", { preHandler: PREHANDLERS }, async (request, reply) => {
    if (!storage.isStorageConfigured()) return fail(reply, 503, "File storage is not configured.");
    const body = request.body ?? {};
    if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
      return fail(reply, 400, "fileName, contentType, and a positive sizeBytes are required");
    }
    if (validateAgainstAllowlist("ai_course_generation_document", body.contentType, body.sizeBytes).error) {
      return fail(reply, 422, "That file type or size isn't supported — PDF, DOCX, or images up to 10MB.");
    }
    const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
    const storageKey = `${tenantFolder}/ai-generation-tmp/${randomUUID()}/${body.fileName.trim()}`;
    const uploadUrl = await storage.createPresignedUploadUrl(storageKey, body.contentType, body.sizeBytes);
    return reply.code(201).send({ success: true, data: { uploadUrl, storageKey } });
  });

  // GET /tenant/ai/course-drafts/status — what the questionnaire needs to know before it offers options.
  fastify.get("/tenant/ai/course-drafts/status", { preHandler: PREHANDLERS }, async () => {
    return { success: true, data: { videoConfigured: isVideoAvailable() && pickRandomVideoLook() !== null } };
  });

  // POST /tenant/ai/course-drafts — creates the draft and starts outline generation in the background.
  fastify.post<{ Body: { brief?: unknown; documentStorageKey?: string; documentContentType?: string } }>("/tenant/ai/course-drafts", { preHandler: PREHANDLERS }, async (request, reply) => {
    const parsed = briefSchema.safeParse(request.body?.brief);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(reply, 400, `Check the questionnaire${issue ? `: ${issue.path.join(".")} — ${issue.message}` : "."}`);
    }
    const brief: CourseBrief = parsed.data;
    const { tenantId, id: userId } = request.user!;

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recent = await request.tenantDb
      .select({ id: aiCourseDrafts.id, status: aiCourseDrafts.status })
      .from(aiCourseDrafts)
      .where(and(eq(aiCourseDrafts.userId, userId), gt(aiCourseDrafts.createdAt, hourAgo)));
    if (recent.length >= MAX_DRAFTS_PER_HOUR) return fail(reply, 429, "You've started a lot of AI courses in the last hour. Continue one of your drafts, or try again later.");
    if (recent.filter((d) => isGenerating(d.status)).length >= MAX_CONCURRENT_GENERATING) {
      return fail(reply, 429, "You already have courses being generated. Wait for one to finish first.");
    }

    let videoLook: VideoLook | null = null;
    if (courseKindForFormat(brief.format) === "video") {
      if (!isVideoAvailable()) return fail(reply, 422, "Video generation isn't available right now.");
      videoLook = pickRandomVideoLook();
      if (!videoLook) return fail(reply, 503, "Video generation isn't configured with any visual styles right now.");
    }

    let sourceText: string | null = null;
    let sourceTruncated = false;
    let documentImage: { base64: string; mediaType: string } | null = null;
    const documentStorageKey = request.body?.documentStorageKey?.trim();
    if (documentStorageKey) {
      const contentType = request.body?.documentContentType?.trim() ?? "";
      try {
        const stream = await storage.getObjectStream(documentStorageKey);
        if (!stream) return fail(reply, 422, "That uploaded document couldn't be found. Try uploading it again.");
        const buffer = await bufferFromStream(stream.stream);
        if (IMAGE_CONTENT_TYPES.has(contentType)) {
          documentImage = { base64: buffer.toString("base64"), mediaType: contentType };
        } else {
          const extracted = await extractDocumentText(buffer, contentType);
          sourceText = extracted.text;
          sourceTruncated = extracted.truncated;
        }
      } catch (err) {
        if (err instanceof DocumentExtractionError) return fail(reply, 422, err.message);
        request.log.error({ err }, "AI course draft: failed to read uploaded document");
        return fail(reply, 502, "Couldn't read the uploaded document. Try again or describe the course instead.");
      } finally {
        await storage.deleteObject(documentStorageKey).catch((err) => request.log.warn({ err, documentStorageKey }, "Failed to delete scratch AI-generation upload"));
      }
    }

    const [draft] = await request.tenantDb
      .insert(aiCourseDrafts)
      .values({
        tenantId,
        userId,
        title: brief.topic.slice(0, 200),
        status: "outline_generating",
        brief,
        sourceText,
        sourceTruncated,
        videoAvatarId: videoLook?.styleId ?? null,
        videoVoiceId: videoLook?.voiceId ?? null,
      })
      .returning({ id: aiCourseDrafts.id });

    afterReply(reply, () => {
      void runOutlineJob(rt(), { draftId: draft.id, tenantId, documentImage });
    });
    reply.code(202).send({ success: true, data: { id: draft.id } });
    return reply;
  });

  // GET /tenant/ai/course-drafts — the caller's unfinished drafts, newest first ("Continue where you left off").
  fastify.get("/tenant/ai/course-drafts", { preHandler: PREHANDLERS }, async (request) => {
    const rows = await request.tenantDb
      .select()
      .from(aiCourseDrafts)
      .where(and(eq(aiCourseDrafts.userId, request.user!.id), ne(aiCourseDrafts.status, "completed")))
      .orderBy(desc(aiCourseDrafts.updatedAt))
      .limit(20);
    const drafts = [];
    for (const row of rows) {
      const draft = await recoverIfStale(request, row);
      drafts.push({ id: draft.id, title: draft.title, status: draft.status, failedStage: draft.failedStage, updatedAt: draft.updatedAt });
    }
    return { success: true, data: drafts };
  });

  // GET /tenant/ai/course-drafts/:id — the polling target: draft + per-lesson status (never lesson bodies).
  fastify.get<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id", { preHandler: PREHANDLERS }, async (request, reply) => {
    const found = await loadOwnDraft(request, request.params.id);
    if (!found) return fail(reply, 404, "Not found");
    const draft = await recoverIfStale(request, found);
    const lessons = await request.tenantDb.select().from(aiCourseDraftLessons).where(eq(aiCourseDraftLessons.draftId, draft.id)).orderBy(asc(aiCourseDraftLessons.createdAt));
    return { success: true, data: await serializeDraft(draft, lessons) };
  });

  // DELETE /tenant/ai/course-drafts/:id — discard a draft. Never touches a course already created from it.
  fastify.delete<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (draft.status === "creating") return fail(reply, 409, "This course is being created right now.");
    // A discarded draft's scratch cover upload goes with it — but never once a course has taken it over.
    if (draft.status !== "completed") await deleteScratchCover(request, draft, draft.cover as DraftCover | null);
    await request.tenantDb.delete(aiCourseDrafts).where(eq(aiCourseDrafts.id, draft.id));
    return { success: true };
  });

  // ---- Cover image ---------------------------------------------------------------------------
  // The course's thumbnail is chosen on the Overview tab, before any course exists. It is held on the
  // draft as a reference to a stored file and becomes the course's real image only on create-course.

  // POST /tenant/ai/course-drafts/:id/cover/upload-url — a presigned upload slot for a new image.
  fastify.post<{ Params: { id: string }; Body: { fileName?: string; contentType?: string; sizeBytes?: number } }>("/tenant/ai/course-drafts/:id/cover/upload-url", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (!coverEditable(draft.status)) return fail(reply, 409, "The image can't be changed right now.");
    if (!storage.isStorageConfigured()) return fail(reply, 503, "File storage is not configured.");
    const body = request.body ?? {};
    if (!body.fileName?.trim() || !body.contentType?.trim() || body.sizeBytes === undefined || body.sizeBytes <= 0) {
      return fail(reply, 400, "fileName, contentType, and a positive sizeBytes are required");
    }
    const validation = validateAgainstAllowlist("course", body.contentType, body.sizeBytes);
    if (validation.error) return fail(reply, 422, validation.error);

    const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
    const storageKey = `${coverPrefix(tenantFolder, draft.id)}${randomUUID()}/${body.fileName.trim().replace(/[\\/]/g, "_")}`;
    const uploadUrl = await storage.createPresignedUploadUrl(storageKey, body.contentType, body.sizeBytes);
    return reply.code(201).send({ success: true, data: { uploadUrl, storageKey } });
  });

  // PUT /tenant/ai/course-drafts/:id/cover — records an uploaded image as the draft's cover.
  fastify.put<{ Params: { id: string }; Body: { storageKey?: string; fileName?: string; contentType?: string; sizeBytes?: number } }>("/tenant/ai/course-drafts/:id/cover", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (!coverEditable(draft.status)) return fail(reply, 409, "The image can't be changed right now.");
    const body = request.body ?? {};
    if (!body.storageKey || !body.fileName?.trim() || !body.contentType || !body.sizeBytes) return fail(reply, 400, "storageKey, fileName, contentType and sizeBytes are required");

    // Only a key this draft itself was issued — never an arbitrary object the caller names.
    const tenantFolder = await resolveTenantStorageFolder(request.tenantDb, request.user!.tenantId);
    if (!body.storageKey.startsWith(coverPrefix(tenantFolder, draft.id))) return fail(reply, 400, "That upload doesn't belong to this draft.");
    const validation = validateAgainstAllowlist("course", body.contentType, body.sizeBytes);
    if (validation.error) return fail(reply, 422, validation.error);
    const head = await storage.headObject(body.storageKey);
    if (!head.exists) return fail(reply, 422, "The image didn't finish uploading. Try again.");

    const previous = draft.cover as DraftCover | null;
    const cover: DraftCover = { storageKey: body.storageKey, fileName: body.fileName.trim(), contentType: body.contentType, sizeBytes: head.sizeBytes ?? body.sizeBytes };
    await request.tenantDb.update(aiCourseDrafts).set({ cover, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));
    if (previous && previous.storageKey !== cover.storageKey) await deleteScratchCover(request, draft, previous);
    return { success: true };
  });

  // POST /tenant/ai/course-drafts/:id/cover/reuse — picks an image already in the tenant's file library.
  fastify.post<{ Params: { id: string }; Body: { sourceAttachmentId?: string } }>("/tenant/ai/course-drafts/:id/cover/reuse", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (!coverEditable(draft.status)) return fail(reply, 409, "The image can't be changed right now.");
    const sourceAttachmentId = request.body?.sourceAttachmentId?.trim();
    if (!sourceAttachmentId) return fail(reply, 400, "sourceAttachmentId is required");

    const resolution = await resolveReusableSourceFile(request.tenantDb, request.user!.tenantId, sourceAttachmentId);
    if (!resolution.ok) return fail(reply, resolution.status, resolution.message);
    const { source } = resolution;
    const validation = validateAgainstAllowlist("course", source.contentType!, source.sizeBytes!);
    if (validation.error) return fail(reply, 422, validation.error);

    const previous = draft.cover as DraftCover | null;
    const cover: DraftCover = { storageKey: source.storageKey!, fileName: source.fileName, contentType: source.contentType!, sizeBytes: source.sizeBytes! };
    await request.tenantDb.update(aiCourseDrafts).set({ cover, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));
    if (previous && previous.storageKey !== cover.storageKey) await deleteScratchCover(request, draft, previous);
    return { success: true };
  });

  // DELETE /tenant/ai/course-drafts/:id/cover — removes the chosen image (the automatic cover is used instead).
  fastify.delete<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id/cover", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (!coverEditable(draft.status)) return fail(reply, 409, "The image can't be changed right now.");
    await request.tenantDb.update(aiCourseDrafts).set({ cover: null, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));
    await deleteScratchCover(request, draft, draft.cover as DraftCover | null);
    return { success: true };
  });

  // PUT /tenant/ai/course-drafts/:id/outline — saves the user's edits to the outline.
  fastify.put<{ Params: { id: string }; Body: unknown }>("/tenant/ai/course-drafts/:id/outline", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if (draft.status !== "outline_ready" && draft.status !== "content_ready") return fail(reply, 409, "The outline can't be edited right now.");

    const parsed = outlineEditSchema.safeParse(request.body);
    if (!parsed.success) return fail(reply, 400, describeOutlineIssue(parsed.error.issues[0]));
    const edited = parsed.data;

    // Keep keys the caller echoed back (so already-generated lesson content stays attached), assign
    // fresh ones to anything new, and never let two items share a key.
    const seen = new Set<string>();
    const keyFor = (key: string | undefined) => {
      const k = key && !seen.has(key) ? key : randomUUID();
      seen.add(k);
      return k;
    };
    const outline: CourseOutline = {
      title: edited.title,
      description: edited.description,
      category: edited.category,
      subcategory: edited.subcategory,
      deliveryMode: edited.deliveryMode,
      duration: edited.duration,
      learningObjectives: edited.learningObjectives,
      requirements: edited.requirements,
      modules: edited.modules.map((module) => ({
        key: keyFor(module.key),
        title: module.title,
        description: module.description,
        lessons: module.lessons.map((lesson) => ({ key: keyFor(lesson.key), title: lesson.title, description: lesson.description, kind: lesson.kind })),
      })),
    };

    const problem = validateOutlineStructure(outline);
    if (problem) return fail(reply, 400, problem);

    const [updated] = await request.tenantDb.update(aiCourseDrafts).set({ outline, title: outline.title, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id)).returning();
    const lessons = await request.tenantDb.select().from(aiCourseDraftLessons).where(eq(aiCourseDraftLessons.draftId, draft.id));
    return { success: true, data: await serializeDraft(updated, lessons) };
  });

  // POST /tenant/ai/course-drafts/:id/outline/regenerate — a fresh outline, optionally steered by a note.
  fastify.post<{ Params: { id: string }; Body: { note?: string } }>("/tenant/ai/course-drafts/:id/outline/regenerate", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    const canRetry = draft.status === "failed" && draft.failedStage === "outline";
    if (draft.status !== "outline_ready" && !canRetry) return fail(reply, 409, "The outline can't be regenerated right now.");
    const note = (request.body?.note ?? "").trim().slice(0, 1000) || null;

    await request.tenantDb.update(aiCourseDrafts).set({ status: "outline_generating", failedStage: null, errorMessage: null, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));
    afterReply(reply, () => {
      void runOutlineJob(rt(), { draftId: draft.id, tenantId: draft.tenantId, revisionNote: note });
    });
    reply.code(202).send({ success: true });
    return reply;
  });

  // POST /tenant/ai/course-drafts/:id/content/generate — writes every lesson (or only the missing/failed ones).
  fastify.post<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id/content/generate", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if ((draft.status !== "outline_ready" && draft.status !== "content_ready") || !draft.outline) return fail(reply, 409, "Content can't be generated right now.");
    const outline = draft.outline as CourseOutline;
    const problem = validateOutlineStructure(outline);
    if (problem) return fail(reply, 400, problem);

    const existing = await request.tenantDb.select().from(aiCourseDraftLessons).where(eq(aiCourseDraftLessons.draftId, draft.id));
    const byKey = new Map(existing.map((row) => [row.lessonKey, row]));
    const missing = lessonsOf(outline).filter((lesson) => !byKey.has(lesson.key));
    if (missing.length > 0) {
      await request.tenantDb.insert(aiCourseDraftLessons).values(missing.map((lesson) => ({ tenantId: draft.tenantId, draftId: draft.id, lessonKey: lesson.key, status: "pending" })));
    }
    const toGenerate = lessonsOf(outline)
      .filter((lesson) => {
        const row = byKey.get(lesson.key);
        return !row || row.status === "pending" || row.status === "failed";
      })
      .map((lesson) => lesson.key);
    if (toGenerate.length === 0) return fail(reply, 409, "Every lesson has already been written.");

    await request.tenantDb
      .update(aiCourseDraftLessons)
      .set({ status: "generating", errorMessage: null, updatedAt: new Date() })
      .where(and(eq(aiCourseDraftLessons.draftId, draft.id), inArray(aiCourseDraftLessons.lessonKey, toGenerate)));
    await request.tenantDb.update(aiCourseDrafts).set({ status: "content_generating", failedStage: null, errorMessage: null, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));

    afterReply(reply, () => {
      void runContentJob(rt(), { draftId: draft.id, tenantId: draft.tenantId, lessonKeys: toGenerate, finishDraft: true });
    });
    reply.code(202).send({ success: true, data: { lessons: toGenerate.length } });
    return reply;
  });

  // GET /tenant/ai/course-drafts/:id/lessons/:key — one lesson's full generated content.
  fastify.get<{ Params: { id: string; key: string } }>("/tenant/ai/course-drafts/:id/lessons/:key", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    const [row] = await request.tenantDb.select().from(aiCourseDraftLessons).where(and(eq(aiCourseDraftLessons.draftId, draft.id), eq(aiCourseDraftLessons.lessonKey, request.params.key)));
    if (!row) return fail(reply, 404, "Not found");
    return { success: true, data: { key: row.lessonKey, status: row.status, content: row.content, errorMessage: row.errorMessage, scriptApproved: row.scriptApproved } };
  });

  // PATCH /tenant/ai/course-drafts/:id/lessons/:key — the user edits a lesson. Any edit withdraws a script approval.
  fastify.patch<{ Params: { id: string; key: string }; Body: { content?: unknown } }>("/tenant/ai/course-drafts/:id/lessons/:key", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft) return fail(reply, 404, "Not found");
    if ((draft.status !== "content_ready" && draft.status !== "content_generating") || !draft.outline) return fail(reply, 409, "Lessons can't be edited right now.");
    const lesson = lessonsOf(draft.outline as CourseOutline).find((l) => l.key === request.params.key);
    const [row] = await request.tenantDb.select().from(aiCourseDraftLessons).where(and(eq(aiCourseDraftLessons.draftId, draft.id), eq(aiCourseDraftLessons.lessonKey, request.params.key)));
    if (!lesson || !row) return fail(reply, 404, "Not found");
    if (row.status === "generating") return fail(reply, 409, "This lesson is being written right now.");

    const parsed = lessonContentSchema.safeParse(request.body?.content);
    if (!parsed.success) return fail(reply, 400, `That lesson isn't valid: ${parsed.error.issues[0]?.message ?? "check the content"}.`);
    const brief = briefSchema.parse(draft.brief);
    const expected = lesson.kind === "assessment" ? "assessment" : courseKindForFormat(brief.format);
    if (parsed.data.kind !== expected) return fail(reply, 400, "That content doesn't match this lesson's type.");

    let content: LessonContent = parsed.data;
    if (content.kind === "article" || content.kind === "interactive" || content.kind === "scenario") content = { ...content, body: sanitizeLessonHtml(content.body) };
    if (content.kind === "video") content = { kind: "video", script: cleanScript(content.script) };
    if (content.kind === "assessment") {
      const problem = validateQuestions(content.questions);
      if (problem) return fail(reply, 400, problem.replace(" Try again.", "."));
    }

    await request.tenantDb
      .update(aiCourseDraftLessons)
      .set({ content, status: "ready", errorMessage: null, scriptApproved: false, updatedAt: new Date() })
      .where(eq(aiCourseDraftLessons.id, row.id));
    return { success: true };
  });

  // POST /tenant/ai/course-drafts/:id/lessons/:key/approve — clears (or withdraws) one video script for rendering.
  fastify.post<{ Params: { id: string; key: string }; Body: { approved?: boolean } }>("/tenant/ai/course-drafts/:id/lessons/:key/approve", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft || !draft.outline) return fail(reply, 404, "Not found");
    if (draft.status !== "content_ready" && draft.status !== "content_generating") return fail(reply, 409, "Scripts can't be approved right now.");
    const brief = briefSchema.parse(draft.brief);
    const lesson = lessonsOf(draft.outline as CourseOutline).find((l) => l.key === request.params.key);
    if (courseKindForFormat(brief.format) !== "video" || !lesson || lesson.kind !== "content") return fail(reply, 400, "Only video scripts need approval.");
    const [row] = await request.tenantDb.select().from(aiCourseDraftLessons).where(and(eq(aiCourseDraftLessons.draftId, draft.id), eq(aiCourseDraftLessons.lessonKey, lesson.key)));
    if (!row || row.status !== "ready") return fail(reply, 409, "This script isn't ready to approve.");
    await request.tenantDb.update(aiCourseDraftLessons).set({ scriptApproved: request.body?.approved !== false, updatedAt: new Date() }).where(eq(aiCourseDraftLessons.id, row.id));
    return { success: true };
  });

  // POST /tenant/ai/course-drafts/:id/lessons/approve-all — approves every ready script in one explicit action.
  fastify.post<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id/lessons/approve-all", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft || !draft.outline) return fail(reply, 404, "Not found");
    if (draft.status !== "content_ready") return fail(reply, 409, "Scripts can't be approved right now.");
    const brief = briefSchema.parse(draft.brief);
    if (courseKindForFormat(brief.format) !== "video") return fail(reply, 400, "Only video scripts need approval.");
    const keys = lessonsOf(draft.outline as CourseOutline).filter((l) => l.kind === "content").map((l) => l.key);
    if (keys.length === 0) return { success: true, data: { approved: 0 } };
    const updated = await request.tenantDb
      .update(aiCourseDraftLessons)
      .set({ scriptApproved: true, updatedAt: new Date() })
      .where(and(eq(aiCourseDraftLessons.draftId, draft.id), inArray(aiCourseDraftLessons.lessonKey, keys), eq(aiCourseDraftLessons.status, "ready")))
      .returning({ id: aiCourseDraftLessons.id });
    return { success: true, data: { approved: updated.length } };
  });

  // POST /tenant/ai/course-drafts/:id/lessons/:key/regenerate — rewrites one lesson, optionally steered by a note.
  fastify.post<{ Params: { id: string; key: string }; Body: { note?: string } }>("/tenant/ai/course-drafts/:id/lessons/:key/regenerate", { preHandler: PREHANDLERS }, async (request, reply) => {
    const draft = await loadOwnDraft(request, request.params.id);
    if (!draft || !draft.outline) return fail(reply, 404, "Not found");
    if (draft.status !== "content_ready" && draft.status !== "content_generating") return fail(reply, 409, "Lessons can't be regenerated right now.");
    const lesson = lessonsOf(draft.outline as CourseOutline).find((l) => l.key === request.params.key);
    const [row] = await request.tenantDb.select().from(aiCourseDraftLessons).where(and(eq(aiCourseDraftLessons.draftId, draft.id), eq(aiCourseDraftLessons.lessonKey, request.params.key)));
    if (!lesson || !row) return fail(reply, 404, "Not found");
    if (row.status === "generating") return fail(reply, 409, "This lesson is already being written.");
    const note = (request.body?.note ?? "").trim().slice(0, 1000);

    await request.tenantDb.update(aiCourseDraftLessons).set({ status: "generating", errorMessage: null, scriptApproved: false, updatedAt: new Date() }).where(eq(aiCourseDraftLessons.id, row.id));
    afterReply(reply, () => {
      void runContentJob(rt(), { draftId: draft.id, tenantId: draft.tenantId, lessonKeys: [lesson.key], notes: note ? { [lesson.key]: note } : undefined, finishDraft: false });
    });
    reply.code(202).send({ success: true });
    return reply;
  });

  // POST /tenant/ai/course-drafts/:id/create-course — the only place the real course is written.
  // GET /tenant/ai/course-drafts/:id/video-estimate — what this video course will cost to render (provider
  // spend + the AI tokens used to plan scenes) and where it sits against the tenant's monthly video budget.
  // Counts every written script, approved or not, so the number is visible while the user is still reviewing.
  fastify.get<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id/video-estimate", { preHandler: PREHANDLERS }, async (request, reply) => {
    const { tenantId, id: userId } = request.user!;
    const [draft] = await request.tenantDb.select().from(aiCourseDrafts).where(and(eq(aiCourseDrafts.id, request.params.id), eq(aiCourseDrafts.userId, userId)));
    if (!draft) return fail(reply, 404, "Not found");
    const brief = briefSchema.parse(draft.brief);
    if (courseKindForFormat(brief.format) !== "video") return fail(reply, 409, "This isn't a video course.");
    const rows = await request.tenantDb.select().from(aiCourseDraftLessons).where(eq(aiCourseDraftLessons.draftId, draft.id));
    const scripts = rows.flatMap((row) => {
      const content = row.content as LessonContent | null;
      return row.status === "ready" && content?.kind === "video" ? [content.script] : [];
    });
    const model = await resolveVideoModel(request.tenantDb, tenantId);
    const estimate = await estimateVideoCost(request.tenantDb, { scripts, model });
    const budget = await getVideoBudgetStatus(request.tenantDb, tenantId);
    const wouldExceed = budget.budgetUsd !== null && budget.committedUsd + estimate.videoUsd > budget.budgetUsd;
    return { success: true, data: { estimate, budget, wouldExceed, lessonsCounted: scripts.length } };
  });

  fastify.post<{ Params: { id: string } }>("/tenant/ai/course-drafts/:id/create-course", { preHandler: PREHANDLERS }, async (request, reply) => {
    const { tenantId, id: userId } = request.user!;
    // Row lock: a double-click (or two tabs) serializes here, and the second request then sees `completed`.
    const [draft] = await request.tenantDb.select().from(aiCourseDrafts).where(and(eq(aiCourseDrafts.id, request.params.id), eq(aiCourseDrafts.userId, userId))).for("update");
    if (!draft) return fail(reply, 404, "Not found");
    if (draft.status === "completed" && draft.courseId) return reply.code(200).send({ success: true, data: { courseId: draft.courseId } });
    if (draft.status !== "content_ready" || !draft.outline) return fail(reply, 409, "This course isn't ready to be created yet.");

    const brief = briefSchema.parse(draft.brief);
    const outline = normalizeOutline(draft.outline as CourseOutline, brief);
    const kind = courseKindForFormat(brief.format);
    const problem = validateOutlineStructure(outline);
    if (problem) return fail(reply, 400, problem);

    const rows = await request.tenantDb.select().from(aiCourseDraftLessons).where(eq(aiCourseDraftLessons.draftId, draft.id));
    const byKey = new Map(rows.map((row) => [row.lessonKey, row]));
    const all = lessonsOf(outline);
    const notReady = all.filter((l) => byKey.get(l.key)?.status !== "ready");
    if (notReady.length > 0) {
      return fail(reply, 409, `${notReady.length} lesson${notReady.length === 1 ? " isn't" : "s aren't"} written yet — finish or remove ${notReady.length === 1 ? "it" : "them"} first (${notReady.slice(0, 3).map((l) => `"${l.title}"`).join(", ")}${notReady.length > 3 ? ", …" : ""}).`);
    }
    let videoLook: VideoLook | null = null;
    if (kind === "video") {
      const unapproved = all.filter((l) => l.kind === "content" && !byKey.get(l.key)?.scriptApproved);
      if (unapproved.length > 0) {
        return fail(reply, 409, `${unapproved.length} video script${unapproved.length === 1 ? " hasn't" : "s haven't"} been approved yet. Every script must be approved before any video is made.`);
      }
      if (!isVideoAvailable() || !draft.videoAvatarId || !draft.videoVoiceId) return fail(reply, 422, "Video generation isn't available right now.");
      // The look (art style + voice) was picked when the draft started; if the pool has since changed
      // that look may no longer exist, so choose a current one.
      if (videoLookIsInPool(draft.videoAvatarId, draft.videoVoiceId)) {
        videoLook = { styleId: draft.videoAvatarId, voiceId: draft.videoVoiceId };
      } else {
        videoLook = pickRandomVideoLook();
        if (!videoLook) return fail(reply, 503, "Video generation isn't configured with any visual styles right now.");
      }
      // Refuse before anything is created if this month's video budget can't cover the renders.
      const scripts = all.flatMap((l) => {
        const content = byKey.get(l.key)?.content as LessonContent | null | undefined;
        return l.kind === "content" && content?.kind === "video" ? [content.script] : [];
      });
      try {
        const model = await resolveVideoModel(request.tenantDb, tenantId);
        await assertWithinVideoBudget(request.tenantDb, tenantId, (await estimateVideoCost(request.tenantDb, { scripts, model })).videoUsd);
      } catch (err) {
        if (err instanceof VideoBudgetExceededError) return fail(reply, 422, err.message);
        throw err;
      }
    }

    const contentOf = (key: string) => byKey.get(key)!.content as LessonContent;
    const plan: GenerateCourseStructureInput = {
      title: outline.title,
      description: outline.description || null,
      category: outline.category,
      subcategory: outline.subcategory || null,
      deliveryMode: outline.deliveryMode,
      duration: outline.duration,
      learningObjectives: outline.learningObjectives,
      requirements: outline.requirements,
      modules: outline.modules.map((module) => ({
        title: module.title,
        description: module.description || null,
        lessons: module.lessons
          .filter((l) => l.kind === "content")
          .map((l) => {
            const content = contentOf(l.key);
            if (content.kind === "video") return { title: l.title, description: l.description || null, articleBody: content.script };
            if (content.kind === "interactive") return { title: l.title, description: l.description || null, articleBody: content.body, interactiveBlocks: content.blocks };
            if (content.kind === "scenario") return { title: l.title, description: l.description || null, articleBody: content.body, scenario: content.scenario };
            return { title: l.title, description: l.description || null, articleBody: content.kind === "article" ? content.body : "" };
          }),
      })),
    };

    const ctx = { tenantId, userId, db: request.tenantDb };
    const created = await CourseService.generateCourseStructure(ctx, plan, { videoMode: kind === "video", interactiveMode: kind === "interactive", scenarioMode: kind === "scenario" });
    if (!created.ok) return fail(reply, 422, created.error.message);
    const { course, modules } = created.data;

    // Quizzes: created after the structure (generateCourseStructure only knows about content lessons),
    // then every lesson is re-positioned to match the outline order the user arranged.
    const quizSettings: Record<string, number> = {};
    if (brief.assessments.passingScorePercent !== undefined) quizSettings.passingScorePercent = brief.assessments.passingScorePercent;
    if (brief.assessments.maxAttempts !== undefined) quizSettings.maxAttempts = brief.assessments.maxAttempts;
    const itemIdByKey = new Map<string, string>();
    for (let mi = 0; mi < outline.modules.length; mi++) {
      const contentLessons = outline.modules[mi].lessons.filter((l) => l.kind === "content");
      contentLessons.forEach((l, li) => itemIdByKey.set(l.key, modules[mi].lessons[li].id));
      for (const l of outline.modules[mi].lessons.filter((x) => x.kind === "assessment")) {
        const content = contentOf(l.key);
        if (content.kind !== "assessment") continue;
        const quiz = await CourseService.createLesson(ctx, { courseId: course.id, moduleId: modules[mi].id }, {
          type: "test",
          title: l.title,
          description: l.description || null,
          payload: { questions: content.questions, ...(Object.keys(quizSettings).length > 0 ? { settings: quizSettings } : {}) },
        });
        if (!quiz.ok) return fail(reply, 422, `Couldn't create the quiz "${l.title}": ${quiz.error.message}`);
        itemIdByKey.set(l.key, quiz.data.id);
      }
      for (const [position, l] of outline.modules[mi].lessons.entries()) {
        await request.tenantDb.update(contentItems).set({ position }).where(eq(contentItems.id, itemIdByKey.get(l.key)!));
      }
    }

    // The image the user picked on the Overview tab wins; the automatic stock-photo cover is only the
    // fallback for a draft where none was chosen.
    const cover = draft.cover as DraftCover | null;
    const attachedCover = cover ? await attachDraftCover(request, tenantId, userId, course.id, cover) : false;
    if (!attachedCover) await applyCoverImage(ctx, course, course.category?.name ?? null, request.log);

    const videoLessons: { contentItemId: string; script: string }[] = [];
    if (kind === "video" && videoLook) {
      for (const l of all.filter((x) => x.kind === "content")) {
        const content = contentOf(l.key);
        if (content.kind !== "video") continue;
        videoLessons.push({ contentItemId: itemIdByKey.get(l.key)!, script: content.script });
      }
    }
    // Only queues the jobs; the video worker renders them after this reply, resumably.
    const videoJobs = videoLook ? await createVideoJobs(request.tenantDb, { tenantId, userId, look: videoLook, lessons: videoLessons }) : [];

    await request.tenantDb.update(aiCourseDrafts).set({ status: "completed", courseId: course.id, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draft.id));

    reply.code(201).send({ success: true, data: { courseId: course.id, videoLessons: videoJobs.length } });
    return reply;
  });
};

/** Makes the draft's chosen cover the new course's image. A course has one current image, so any prior
 * row is cleared first (none exist for a brand-new course, but the helper stays correct if reused). The
 * attachment points at the same storage key the draft held — the shared-key pattern the existing
 * "reuse a file" routes already rely on — so no copy is made. Best-effort: a missing object means the
 * course is still created, just without that image. */
async function attachDraftCover(request: FastifyRequest, tenantId: string, userId: string, courseId: string, cover: DraftCover): Promise<boolean> {
  try {
    const head = await storage.headObject(cover.storageKey);
    if (!head.exists) {
      request.log.warn({ courseId, storageKey: cover.storageKey }, "AI course draft: the chosen cover image no longer exists — falling back");
      return false;
    }
    await request.tenantDb.insert(fileAttachments).values({
      tenantId,
      entityType: "course",
      entityId: courseId,
      kind: "file",
      fileName: cover.fileName,
      contentType: cover.contentType,
      sizeBytes: cover.sizeBytes,
      storageKey: cover.storageKey,
      status: "ready",
      createdByUserId: userId,
    });
    return true;
  } catch (err) {
    request.log.warn({ err, courseId }, "AI course draft: couldn't attach the chosen cover image — falling back");
    return false;
  }
}

/** Turns a Zod issue path like `modules.1.lessons.2.title` into "Module 2, lesson 3: title can't be
 * empty" — the raw path and message mean nothing to someone editing an outline. */
function describeOutlineIssue(issue: { path: (string | number)[]; message: string } | undefined): string {
  if (!issue) return "The outline isn't valid.";
  const [root, moduleIndex, , lessonIndex, field] = issue.path;
  const isEmpty = issue.message.includes("at least 1") || issue.message.toLowerCase().includes("required");
  const problem = (name: string) => (isEmpty ? `${name} can't be empty` : `${name}: ${issue.message}`);

  if (root === "modules" && typeof moduleIndex === "number") {
    if (typeof lessonIndex === "number") return `Module ${moduleIndex + 1}, lesson ${lessonIndex + 1}: ${problem(String(field ?? "lesson"))}`;
    return `Module ${moduleIndex + 1}: ${issue.path[2] === "lessons" ? issue.message : problem(String(issue.path[2] ?? "module"))}`;
  }
  return problem(String(root ?? "outline")).replace(/^./, (c) => c.toUpperCase());
}

/** Rules the outline must satisfy before content is generated or a course is created. */
export function validateOutlineStructure(outline: CourseOutline): string | null {
  const moduleTitles = new Set<string>();
  for (const module of outline.modules) {
    const name = module.title.trim().toLowerCase();
    if (moduleTitles.has(name)) return `Two modules are both called "${module.title}". Give each module its own title.`;
    moduleTitles.add(name);
    const content = module.lessons.filter((l) => l.kind === "content");
    if (content.length < GENERATION_LIMITS.minLessonsPerModule) return `Module "${module.title}" needs at least one lesson besides quizzes.`;
    if (content.length > GENERATION_LIMITS.maxLessonsPerModule) return `Module "${module.title}" has more than ${GENERATION_LIMITS.maxLessonsPerModule} lessons. Split it into two modules.`;
    const lessonTitles = new Set<string>();
    for (const lesson of module.lessons) {
      const lessonName = lesson.title.trim().toLowerCase();
      if (lessonTitles.has(lessonName)) return `Module "${module.title}" has two lessons called "${lesson.title}".`;
      lessonTitles.add(lessonName);
    }
  }
  return null;
}

export default courseDraftRoutes;
