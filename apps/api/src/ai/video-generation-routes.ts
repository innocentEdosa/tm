import type { FastifyPluginAsync, FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { and, desc, eq, lt } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requirePermission } from "../permissions/require-permission";
import { videoGenerationJobs } from "../db/schema/video-generation";
import { contentItems } from "../db/schema/course-content";
import { withTenantConnection } from "../db/with-tenant-connection";
import type { Db } from "../db/client";
import { invokeVideoGenerate, invokeVideoStatus, isVideoConfigured, VideoNotConfiguredError, VideoProviderError } from "./provider/invoke-video";
import { buildVideoLessonScormPackage } from "../scorm/video-lesson-package-builder";
import { importPackage } from "../scorm/package-importer";

const POLL_INTERVAL_MS = 15000;
const MIN_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const WORDS_PER_MINUTE = 130;
/** HeyGen's own guidance: roughly 10 min of processing per 1 min of rendered video, "often much
 * faster" — this multiplier converts an estimated spoken-video length into a generous poll deadline
 * rather than a tight one, since a timeout here means a failed lesson the admin has to retry. */
const PROCESSING_MINUTES_PER_VIDEO_MINUTE = 12;

function estimateTimeoutMs(script: string): number {
  const wordCount = script.trim().split(/\s+/).filter(Boolean).length;
  const estimatedVideoMinutes = wordCount / WORDS_PER_MINUTE;
  const scaledMs = estimatedVideoMinutes * PROCESSING_MINUTES_PER_VIDEO_MINUTE * 60 * 1000;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, scaledMs));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeVideoError(err: unknown): string {
  if (err instanceof VideoNotConfiguredError) return "Video generation is not available right now.";
  if (err instanceof VideoProviderError) return err.message;
  return err instanceof Error ? err.message : "Something went wrong while generating this video.";
}

/**
 * AI Video-Lesson Generation — the polling/status surface for jobs kicked off by
 * `course-generation-routes.ts`'s video-mode branch, plus a retry route for a failed job. Mirrors
 * `assessment-generation-routes.ts`'s job-polling routes exactly (submit-then-202 happens in
 * `course-generation-routes.ts` itself, not here, since a whole course's worth of video jobs are
 * kicked off alongside course creation, not as this file's own standalone "generate" endpoint).
 */
/** A job still `pending` long after its last heartbeat was abandoned by a restart (the render runs
 * in-process) — mark it failed so the editor offers "Retry" instead of spinning forever. The poll loop
 * touches `updated_at` every 15 s, so anything silent for this long is not running. */
const STALE_JOB_MS = 10 * 60 * 1000;
async function failStaleJobs(tenantDb: Db, contentItemId: string): Promise<void> {
  await tenantDb
    .update(videoGenerationJobs)
    .set({ status: "failed", errorMessage: "This video was interrupted. Retry to generate it again.", updatedAt: new Date() })
    .where(and(eq(videoGenerationJobs.contentItemId, contentItemId), eq(videoGenerationJobs.status, "pending"), lt(videoGenerationJobs.updatedAt, new Date(Date.now() - STALE_JOB_MS))));
}

const videoGenerationRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/ai/video-generation/status — lets the wizard hide "Video-based course" outright
  // when no provider is configured, per this feature's own "hide, don't silently substitute"
  // requirement (as opposed to text generation's own AI_PROVIDER_API_KEY, which is never checked
  // client-side and just fails loudly at submit time instead).
  fastify.get("/tenant/ai/video-generation/status", { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] }, async () => {
    return { success: true, data: { configured: isVideoConfigured() } };
  });

  // GET /tenant/ai/video-generation/jobs?contentItemId= — the course editor's own "is this lesson
  // still generating, or did it fail" check, scoped to one lesson (a course can have many video
  // lessons, each with its own job). Newest first so a retried job's fresh row always wins over a
  // stale failed one for display purposes.
  fastify.get<{ Querystring: { contentItemId?: string } }>(
    "/tenant/ai/video-generation/jobs",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      if (!request.query.contentItemId?.trim()) {
        return reply.code(400).send({ success: false, message: "contentItemId is required" });
      }
      await failStaleJobs(request.tenantDb, request.query.contentItemId);
      const rows = await request.tenantDb
        .select({ id: videoGenerationJobs.id, status: videoGenerationJobs.status, errorMessage: videoGenerationJobs.errorMessage, createdAt: videoGenerationJobs.createdAt })
        .from(videoGenerationJobs)
        .where(eq(videoGenerationJobs.contentItemId, request.query.contentItemId))
        .orderBy(desc(videoGenerationJobs.createdAt))
        .limit(5);
      return { success: true, data: rows };
    },
  );

  // GET /tenant/ai/video-generation/jobs/:jobId — the polling target while a specific job is known
  // to be in flight. No explicit tenant check needed — same "RLS does the scoping" reasoning
  // `assessment-generation-routes.ts`'s identical route already relies on.
  fastify.get<{ Params: { jobId: string } }>(
    "/tenant/ai/video-generation/jobs/:jobId",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const [job] = await request.tenantDb
        .select({ status: videoGenerationJobs.status, errorMessage: videoGenerationJobs.errorMessage })
        .from(videoGenerationJobs)
        .where(eq(videoGenerationJobs.id, request.params.jobId));
      if (!job) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      return { success: true, data: job };
    },
  );

  // POST /tenant/ai/video-generation/jobs/:jobId/retry — the course editor's "Retry generation"
  // action on a failed lesson. Re-submits the exact same script/avatar/voice already recorded on the
  // failed job (never re-rolls a new random avatar) so the retried render stays visually consistent
  // with any other video lessons already generated for the same course.
  fastify.post<{ Params: { jobId: string } }>(
    "/tenant/ai/video-generation/jobs/:jobId/retry",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const [job] = await request.tenantDb.select().from(videoGenerationJobs).where(eq(videoGenerationJobs.id, request.params.jobId));
      if (!job) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (job.status !== "failed") {
        return reply.code(400).send({ success: false, message: "Only a failed job can be retried." });
      }

      const [newJob] = await request.tenantDb
        .insert(videoGenerationJobs)
        .values({
          tenantId: job.tenantId,
          userId: request.user!.id,
          contentItemId: job.contentItemId,
          script: job.script,
          avatarId: job.avatarId,
          voiceId: job.voiceId,
          status: "pending",
        })
        .returning({ id: videoGenerationJobs.id });

      reply.code(202).send({ success: true, data: { jobId: newJob.id } });

      runVideoGenerationJob({
        pool: fastify.pg.pool,
        logger: fastify.log,
        jobId: newJob.id,
        tenantId: job.tenantId,
        userId: request.user!.id,
        contentItemId: job.contentItemId,
        script: job.script,
        avatarId: job.avatarId,
        voiceId: job.voiceId,
      }).catch((err) => fastify.log.error({ err, jobId: newJob.id }, "AI video generation: retry background job rejected unexpectedly"));
      // The handler already called `reply.send(...)` above, so it must hand the reply back — otherwise
      // Fastify treats the undefined return value as a second send once an `onSend` hook is async
      // (the tenant-context plugin commits the request's transaction there).
      return reply;
    },
  );
};

/**
 * The slow part of video-lesson generation — a detached background continuation, same shape as
 * `assessment-generation-routes.ts`'s `runGenerationJob`: submit → poll → (on completion) download
 * + SCORM-package + import, with every branch that can end the job explicitly recording
 * `status: 'failed'` + a human-readable `errorMessage` rather than ever leaving it stuck `'pending'`
 * forever. Opens its own `withTenantConnection` (never `request.tenantDb`) since this runs after the
 * request that kicked it off has already replied.
 *
 * Unlike `runGenerationJob` (one bounded `invokeAi` call), this includes its own poll loop — a video
 * render is a submit-now-poll-later external operation lasting minutes, not one round trip.
 */
export async function runVideoGenerationJob({
  pool,
  logger,
  jobId,
  tenantId,
  userId,
  contentItemId,
  script,
  avatarId,
  voiceId,
}: {
  pool: Pool;
  logger: FastifyBaseLogger;
  jobId: string;
  tenantId: string;
  userId: string;
  contentItemId: string;
  script: string;
  avatarId: string;
  voiceId: string;
}): Promise<void> {
  // Every database touch is its own short transaction. The old shape wrapped the whole job — including
  // up to 30 minutes of polling — in ONE transaction, which pinned a pooled connection idle-in-
  // transaction for the duration and hid every status change from the editor's polling until the end.
  const db = <T>(fn: (tenantDb: Db) => Promise<T>): Promise<T> => withTenantConnection(pool, tenantId, fn);
  const fail = (message: string) =>
    db((tenantDb) => tenantDb.update(videoGenerationJobs).set({ status: "failed", errorMessage: message, updatedAt: new Date() }).where(eq(videoGenerationJobs.id, jobId)));
  const touch = (values: Partial<typeof videoGenerationJobs.$inferInsert>) =>
    db((tenantDb) => tenantDb.update(videoGenerationJobs).set({ ...values, updatedAt: new Date() }).where(eq(videoGenerationJobs.id, jobId)));

  try {
    let providerJobId: string;
    try {
      const submitted = await invokeVideoGenerate({ script, avatarId, voiceId });
      providerJobId = submitted.providerJobId;
      await touch({ providerJobId });
    } catch (err) {
      await fail(describeVideoError(err));
      return;
    }

    const deadline = Date.now() + estimateTimeoutMs(script);
    let videoUrl: string | undefined;
    for (;;) {
      if (Date.now() > deadline) {
        await fail("Video generation timed out.");
        return;
      }
      await sleep(POLL_INTERVAL_MS);

      let statusResult;
      try {
        statusResult = await invokeVideoStatus(providerJobId);
      } catch (err) {
        // A single transient poll failure (network blip, momentary provider 5xx) shouldn't fail an
        // otherwise-healthy render — keep polling until the deadline instead.
        logger.warn({ err, jobId }, "AI video generation: status poll failed, will retry");
        continue;
      }
      // Heartbeat — lets the stale-job check tell a live render from one a restart abandoned.
      await touch({}).catch((err) => logger.warn({ err, jobId }, "AI video generation: heartbeat failed"));

      if (statusResult.status === "completed") {
        videoUrl = statusResult.videoUrl;
        break;
      }
      if (statusResult.status === "failed") {
        await fail(statusResult.errorMessage || "The video provider reported the render failed.");
        return;
      }
      // "queued" / "processing" — keep polling.
    }

    if (!videoUrl) {
      await fail("The video provider reported completion without a video URL.");
      return;
    }

    let videoBuffer: Buffer;
    try {
      const response = await fetch(videoUrl);
      if (!response.ok) throw new Error(`download failed with status ${response.status}`);
      videoBuffer = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      await fail(`Couldn't download the rendered video: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    // Packaging + import is the one step that must be atomic (it writes the lesson's payload and the
    // success marker together), so it alone shares a transaction.
    await db(async (tenantDb) => {
      const [anchor] = await tenantDb.select({ title: contentItems.title }).from(contentItems).where(eq(contentItems.id, contentItemId));
      const zipBuffer = buildVideoLessonScormPackage({ title: anchor?.title ?? "Video lesson", videoBuffer });
      const importResult = await importPackage(tenantDb, tenantId, contentItemId, userId, zipBuffer);
      if ("error" in importResult) throw new VideoPackagingError(importResult.error);
      await tenantDb.update(videoGenerationJobs).set({ status: "succeeded", updatedAt: new Date() }).where(eq(videoGenerationJobs.id, jobId));
    });
  } catch (err) {
    if (err instanceof VideoPackagingError) {
      await fail(`Couldn't package the rendered video: ${err.message}`).catch((err2) => logger.error({ err: err2, jobId }, "AI video generation: failed to record packaging failure"));
      return;
    }
    logger.error({ err, jobId }, "AI video generation: background job failed unexpectedly");
    await fail("Something went wrong while generating this video.").catch((err2) => logger.error({ err: err2, jobId }, "AI video generation: failed to record job failure after an unexpected error"));
  }
}

class VideoPackagingError extends Error {}

export default videoGenerationRoutes;
