import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { and, eq, inArray } from "drizzle-orm";
import { aiCourseDraftLessons, aiCourseDrafts } from "../../db/schema/ai-course-drafts";
import { withTenantConnection } from "../../db/with-tenant-connection";
import { AiNotConfiguredError, AiProviderError, AiTimeoutError, invokeAi, type AiUsageContext } from "../provider/invoke-ai";
import { AiUsageDisabledError, AiQuotaExceededError, AiMonetaryLimitExceededError, AiWorkflowBudgetExceededError } from "../usage/errors";
import { DraftGenerationError, generateLessonContent, generateOutline } from "./generate";
import { briefSchema, type CourseOutline, type LessonContent } from "./types";

/**
 * The slow, AI-calling half of the draft workflow, run detached after the HTTP request that started
 * it has already replied (same shape as `video-generation-routes.ts`'s `runVideoGenerationJob` and
 * `assessment-generation-routes.ts`'s `runGenerationJob`).
 *
 * One deliberate difference from those: every database write here is its OWN short transaction
 * (`withTenantConnection` per step), never one transaction wrapped around the whole job. The AI calls
 * take tens of seconds each; holding a pooled connection and an open transaction across them would
 * both starve the pool and make progress invisible to the polling UI until the very end.
 */

export interface JobRuntime {
  pool: Pool;
  logger: FastifyBaseLogger;
}

const LESSON_CONCURRENCY = 3;

/** A draft stuck in a `*_generating` status whose heartbeat (`updated_at`) hasn't moved this long was
 * interrupted — a deploy or restart killed the in-process job — and is failed on the next read. */
export const STALE_AFTER_MS = 6 * 60 * 1000;

export function describeJobError(err: unknown): string {
  if (err instanceof DraftGenerationError) return err.message;
  if (err instanceof AiUsageDisabledError) return "Your organization's AI features are currently disabled. Contact your administrator for details.";
  if (err instanceof AiQuotaExceededError) return "Your organization has reached its monthly AI usage limit. Please contact your administrator or try again when your allowance renews.";
  if (err instanceof AiMonetaryLimitExceededError) return "Your organization has reached its monthly AI usage limit. Please contact your administrator or try again when your allowance renews.";
  if (err instanceof AiWorkflowBudgetExceededError) return "This course generation used more AI resources than allowed and was stopped. Try a shorter course or fewer lessons.";
  if (err instanceof AiNotConfiguredError) return "AI isn't available right now. Try again later.";
  if (err instanceof AiTimeoutError) return "The AI took too long to respond. Try again.";
  if (err instanceof AiProviderError) return "Something went wrong. Try again in a moment.";
  return "Something went wrong while generating. Try again.";
}

async function extractImageText(image: { base64: string; mediaType: string }, usage: AiUsageContext): Promise<string | null> {
  const result = await invokeAi(
    {
      messages: [
        { role: "system", content: "Transcribe all the readable text in this image exactly as written, preserving headings and list structure as plain text. If it is a diagram or photo, describe the information it conveys. Output only the text." },
        { role: "user", content: "Transcribe this document.", images: [image] },
      ],
      maxTokens: 3000,
    },
    usage,
    { timeoutMs: 90_000 },
  );
  const text = result.content?.trim();
  return text ? text.slice(0, 20_000) : null;
}

/** Generates (or regenerates) the draft's outline, then saves it and moves the draft to
 * `outline_ready`. Any failure is recorded on the draft rather than thrown. */
export async function runOutlineJob(
  rt: JobRuntime,
  args: { draftId: string; tenantId: string; revisionNote?: string | null; documentImage?: { base64: string; mediaType: string } | null },
): Promise<void> {
  const { draftId, tenantId } = args;
  try {
    const draft = await withTenantConnection(rt.pool, tenantId, async (db) => {
      const [row] = await db.select().from(aiCourseDrafts).where(eq(aiCourseDrafts.id, draftId));
      return row;
    });
    if (!draft || draft.status !== "outline_generating") return;
    const brief = briefSchema.parse(draft.brief);

    // Every AI call this job makes — the image transcription step and the outline call itself —
    // shares this draft's own id as `workflowId`, so the tenant AI Usage view can group them as one
    // "course draft" operation even though each is its own `invokeAi` call/reservation.
    const usageBase = { tenantId, userId: draft.userId, workflowId: draftId, pool: rt.pool };

    let sourceText = draft.sourceText;
    if (args.documentImage) {
      sourceText = await extractImageText(args.documentImage, { ...usageBase, feature: "course_draft_document_extraction" });
      if (sourceText) {
        await withTenantConnection(rt.pool, tenantId, (db) => db.update(aiCourseDrafts).set({ sourceText, updatedAt: new Date() }).where(eq(aiCourseDrafts.id, draftId)));
      }
    }

    const outline = await generateOutline({
      brief,
      sourceText,
      sourceTruncated: draft.sourceTruncated,
      previousOutline: (draft.outline as CourseOutline | null) ?? null,
      revisionNote: args.revisionNote,
      usage: { ...usageBase, feature: "course_draft_outline" },
    });

    await withTenantConnection(rt.pool, tenantId, (db) =>
      db
        .update(aiCourseDrafts)
        .set({ outline, title: outline.title, status: "outline_ready", failedStage: null, errorMessage: null, updatedAt: new Date() })
        .where(and(eq(aiCourseDrafts.id, draftId), eq(aiCourseDrafts.status, "outline_generating"))),
    );
  } catch (err) {
    if (!(err instanceof DraftGenerationError)) rt.logger.error({ err, draftId }, "AI course draft: outline generation failed");
    await withTenantConnection(rt.pool, tenantId, (db) =>
      db
        .update(aiCourseDrafts)
        .set({ status: "failed", failedStage: "outline", errorMessage: describeJobError(err), updatedAt: new Date() })
        .where(and(eq(aiCourseDrafts.id, draftId), eq(aiCourseDrafts.status, "outline_generating"))),
    ).catch((err2) => rt.logger.error({ err: err2, draftId }, "AI course draft: couldn't record outline failure"));
  }
}

async function runPool<T>(items: T[], size: number, worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(size, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        await worker(item);
      }
    }),
  );
}

/** Generates content for the given lessons (already flagged `generating` by the route) with limited
 * parallelism. A lesson that fails is recorded on its own row and never stops the others. When the
 * whole-draft run finishes, the draft moves from `content_generating` to `content_ready`. */
export async function runContentJob(
  rt: JobRuntime,
  args: { draftId: string; tenantId: string; lessonKeys: string[]; notes?: Record<string, string>; finishDraft: boolean },
): Promise<void> {
  const { draftId, tenantId } = args;
  try {
    const draft = await withTenantConnection(rt.pool, tenantId, async (db) => {
      const [row] = await db.select().from(aiCourseDrafts).where(eq(aiCourseDrafts.id, draftId));
      return row;
    });
    if (!draft?.outline) return;
    const brief = briefSchema.parse(draft.brief);
    const outline = draft.outline as CourseOutline;
    // Shares this draft's own id as `workflowId` with the outline call above and every other
    // lesson generated for it — each lesson is still its own `invokeAi` call/reservation (its own
    // `operationId`, defaulted inside `invokeAi` itself).
    const usage = { tenantId, userId: draft.userId, workflowId: draftId, feature: "course_draft_lesson", pool: rt.pool };

    const current = await withTenantConnection(rt.pool, tenantId, (db) =>
      db.select({ lessonKey: aiCourseDraftLessons.lessonKey, content: aiCourseDraftLessons.content }).from(aiCourseDraftLessons).where(and(eq(aiCourseDraftLessons.draftId, draftId), inArray(aiCourseDraftLessons.lessonKey, args.lessonKeys))),
    );
    const currentByKey = new Map(current.map((row) => [row.lessonKey, row.content as LessonContent | null]));

    await runPool(args.lessonKeys, LESSON_CONCURRENCY, async (lessonKey) => {
      let content: LessonContent | null = null;
      let error: string | null = null;
      try {
        const note = args.notes?.[lessonKey];
        content = await generateLessonContent({
          brief,
          outline,
          lessonKey,
          sourceText: draft.sourceText,
          sourceTruncated: draft.sourceTruncated,
          note,
          currentContent: note ? (currentByKey.get(lessonKey) ?? null) : null,
          usage,
        });
      } catch (err) {
        if (!(err instanceof DraftGenerationError)) rt.logger.error({ err, draftId, lessonKey }, "AI course draft: lesson generation failed");
        error = describeJobError(err);
      }
      await withTenantConnection(rt.pool, tenantId, async (db) => {
        const now = new Date();
        await db
          .update(aiCourseDraftLessons)
          .set(content ? { status: "ready", content, errorMessage: null, scriptApproved: false, updatedAt: now } : { status: "failed", errorMessage: error, updatedAt: now })
          .where(and(eq(aiCourseDraftLessons.draftId, draftId), eq(aiCourseDraftLessons.lessonKey, lessonKey), eq(aiCourseDraftLessons.status, "generating")));
        // Heartbeat — keeps the stale-job check from failing a healthy run.
        await db.update(aiCourseDrafts).set({ updatedAt: now }).where(eq(aiCourseDrafts.id, draftId));
      });
    });
  } catch (err) {
    rt.logger.error({ err, draftId }, "AI course draft: content job failed unexpectedly");
    await withTenantConnection(rt.pool, tenantId, (db) =>
      db
        .update(aiCourseDraftLessons)
        .set({ status: "failed", errorMessage: "Something went wrong while generating. Try again.", updatedAt: new Date() })
        .where(and(eq(aiCourseDraftLessons.draftId, draftId), inArray(aiCourseDraftLessons.lessonKey, args.lessonKeys), eq(aiCourseDraftLessons.status, "generating"))),
    ).catch((err2) => rt.logger.error({ err: err2, draftId }, "AI course draft: couldn't record content failure"));
  } finally {
    if (args.finishDraft) {
      await withTenantConnection(rt.pool, tenantId, (db) =>
        db
          .update(aiCourseDrafts)
          .set({ status: "content_ready", updatedAt: new Date() })
          .where(and(eq(aiCourseDrafts.id, draftId), eq(aiCourseDrafts.status, "content_generating"))),
      ).catch((err) => rt.logger.error({ err, draftId }, "AI course draft: couldn't move draft to content_ready"));
    }
  }
}
