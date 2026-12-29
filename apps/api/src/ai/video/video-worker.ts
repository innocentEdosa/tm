import { createWriteStream } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { withTenantConnection } from "../../db/with-tenant-connection";
import { videoGenerationJobs } from "../../db/schema/video-generation";
import { contentItems } from "../../db/schema/course-content";
import { buildVideoLessonScormPackage } from "../../scorm/video-lesson-package-builder";
import { importPackage } from "../../scorm/package-importer";
import { getFalClient } from "./fal-client";
import { getFalVideoModel } from "./fal-models";
import { makeScenePlanner } from "./scene-planner";
import { advanceFalJob, newFalState, prepareFalRetry, type FalPipelineState } from "./fal-pipeline";
import { mp3DurationSeconds } from "./mp3-duration";

/**
 * The video job worker. Every video render is a row in `video_generation_jobs` carrying its own
 * progress, and this worker advances any row whose `next_check_at` has passed. Nothing about a render
 * lives only in memory, so:
 *   - a deploy/restart loses nothing — the next tick resumes each job where it was;
 *   - several API instances can run it at once — a short lease per job keeps two from advancing (and
 *     billing) the same step;
 *   - a webhook from fal just pulls a job's `next_check_at` forward, so renders are noticed in seconds
 *     while the poll interval stays long.
 */
const LEASE_MS = 3 * 60 * 1000;
const TICK_MS = 5_000;
const CLAIM_PER_TENANT = 10;
const PARALLEL_JOBS = 5;
const DEFAULT_JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;

type JobRow = typeof videoGenerationJobs.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------------------------
type AudioMeasurer = (audioUrl: string) => Promise<number | null>;
const defaultMeasureAudio: AudioMeasurer = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) return null;
  return mp3DurationSeconds(Buffer.from(await response.arrayBuffer()));
};
let measureAudio: AudioMeasurer = defaultMeasureAudio;
export function __setAudioMeasurerForTesting(fn: AudioMeasurer | null): void {
  measureAudio = fn ?? defaultMeasureAudio;
}

/** Streams a finished video to a temp file (not into memory) and returns its bytes. */
export type VideoDownloader = (url: string, destinationPath: string) => Promise<void>;
const MAX_DOWNLOAD_BYTES = () => Number(process.env.VIDEO_MAX_DOWNLOAD_MB ?? 500) * 1024 * 1024;
const defaultDownload: VideoDownloader = async (url, destinationPath) => {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`download failed with status ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_DOWNLOAD_BYTES()) throw new Error(`the video is ${Math.round(declared / 1024 / 1024)} MB, over the ${Math.round(MAX_DOWNLOAD_BYTES() / 1024 / 1024)} MB limit`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(destinationPath));
};
let downloadVideo: VideoDownloader = defaultDownload;
export function __setVideoDownloaderForTesting(fn: VideoDownloader | null): void {
  downloadVideo = fn ?? defaultDownload;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function jobTimeoutMs(): number {
  return Number(process.env.VIDEO_JOB_TIMEOUT_MS ?? DEFAULT_JOB_TIMEOUT_MS);
}

/** Where fal should report completion, or undefined when the API has no public address configured
 * (then the worker simply polls). The tenant and job ids are in the path because the webhook arrives
 * outside any tenant session. */
export function falWebhookUrl(tenantId: string, jobId: string): string | undefined {
  const base = process.env.API_PUBLIC_URL?.trim().replace(/\/+$/, "");
  return base ? `${base}/webhooks/fal/video/${tenantId}/${jobId}` : undefined;
}

type Advance =
  | { kind: "continue"; state: unknown; costDeltaUsd: number; nextCheckInMs: number }
  | { kind: "finished"; state: unknown; costDeltaUsd: number; videoUrl: string }
  | { kind: "failed"; state: unknown; costDeltaUsd: number; message: string };

/** Stable per-job seed (so every scene of a lesson shares one), derived from the job id. */
function seedFor(jobId: string): number {
  return parseInt(jobId.replace(/-/g, "").slice(0, 7), 16);
}

async function advanceJob(pool: Pool, job: JobRow): Promise<Advance> {
  if (job.provider !== "fal") {
    return { kind: "failed", state: job.state, costDeltaUsd: 0, message: "This video was queued for talking-head generation, which is no longer supported. Regenerate the lesson to create an illustrated video." };
  }
  const model = getFalVideoModel(job.modelId);
  if (!model) return { kind: "failed", state: job.state, costDeltaUsd: 0, message: `Unknown video model "${job.modelId}".` };
  const outcome = await advanceFalJob({
    script: job.script,
    styleId: job.avatarId,
    voice: job.voiceId,
    seed: seedFor(job.id),
    state: job.state as FalPipelineState | null,
    model,
    client: getFalClient(),
    webhookUrl: falWebhookUrl(job.tenantId, job.id),
    maxParallelClips: Number(process.env.VIDEO_MAX_PARALLEL_RENDERS ?? 3),
    planScenes: makeScenePlanner({ pool, tenantId: job.tenantId, userId: job.userId, workflowId: job.id }),
    measureAudioSeconds: measureAudio,
  });
  if (outcome.result?.kind === "finished") return { kind: "finished", state: outcome.state, costDeltaUsd: outcome.costDeltaUsd, videoUrl: outcome.result.videoUrl };
  if (outcome.result?.kind === "failed") return { kind: "failed", state: outcome.state, costDeltaUsd: outcome.costDeltaUsd, message: outcome.result.message };
  return { kind: "continue", state: outcome.state, costDeltaUsd: outcome.costDeltaUsd, nextCheckInMs: outcome.nextCheckInMs };
}

function startedAtOf(job: JobRow): number {
  const startedAt = (job.state as { startedAt?: string } | null)?.startedAt;
  return startedAt ? Date.parse(startedAt) : job.createdAt.getTime();
}

// ---------------------------------------------------------------------------------------------
// Persisting results
// ---------------------------------------------------------------------------------------------
async function saveProgress(pool: Pool, job: JobRow, values: { state: unknown; costDeltaUsd: number; nextCheckAt?: Date }): Promise<void> {
  await withTenantConnection(pool, job.tenantId, (db) =>
    db
      .update(videoGenerationJobs)
      .set({
        state: values.state,
        nextCheckAt: values.nextCheckAt ?? new Date(),
        leaseUntil: null,
        estimatedCostUsd: sql`${videoGenerationJobs.estimatedCostUsd} + ${values.costDeltaUsd}`,
        updatedAt: new Date(),
      })
      .where(eq(videoGenerationJobs.id, job.id)),
  );
}

async function markFailed(pool: Pool, job: JobRow, message: string, values: { state?: unknown; costDeltaUsd?: number } = {}): Promise<void> {
  await withTenantConnection(pool, job.tenantId, (db) =>
    db
      .update(videoGenerationJobs)
      .set({
        status: "failed",
        errorMessage: message,
        leaseUntil: null,
        ...(values.state !== undefined ? { state: values.state } : {}),
        ...(values.costDeltaUsd ? { estimatedCostUsd: sql`${videoGenerationJobs.estimatedCostUsd} + ${values.costDeltaUsd}` } : {}),
        updatedAt: new Date(),
      })
      .where(eq(videoGenerationJobs.id, job.id)),
  );
}

class VideoPackagingError extends Error {}

/** Downloads the finished render to disk (never the whole file into a response buffer), packages it as
 * a SCORM lesson, and imports it — the one step that must be atomic, since it writes the lesson and the
 * success marker together. */
async function finalize(pool: Pool, job: JobRow, videoUrl: string, state: unknown, costDeltaUsd: number): Promise<void> {
  const path = join(tmpdir(), `video-lesson-${job.id}.mp4`);
  try {
    try {
      await downloadVideo(videoUrl, path);
    } catch (err) {
      const next = { ...(state as FalPipelineState), downloadFailures: ((state as FalPipelineState).downloadFailures ?? 0) + 1 };
      await markFailed(pool, job, `Couldn't download the rendered video: ${err instanceof Error ? err.message : String(err)}`, { state: next, costDeltaUsd });
      return;
    }
    if ((await stat(path)).size > MAX_DOWNLOAD_BYTES()) {
      await markFailed(pool, job, "The rendered video is too large to package.", { state, costDeltaUsd });
      return;
    }
    const videoBuffer = await readFile(path);
    await withTenantConnection(pool, job.tenantId, async (db: Db) => {
      const [anchor] = await db.select({ title: contentItems.title }).from(contentItems).where(eq(contentItems.id, job.contentItemId));
      const zipBuffer = buildVideoLessonScormPackage({ title: anchor?.title ?? "Video lesson", videoBuffer });
      const imported = await importPackage(db, job.tenantId, job.contentItemId, job.userId, zipBuffer);
      if ("error" in imported) throw new VideoPackagingError(imported.error);
      await db
        .update(videoGenerationJobs)
        .set({
          status: "succeeded",
          state,
          leaseUntil: null,
          estimatedCostUsd: sql`${videoGenerationJobs.estimatedCostUsd} + ${costDeltaUsd}`,
          updatedAt: new Date(),
        })
        .where(eq(videoGenerationJobs.id, job.id));
    });
  } catch (err) {
    if (err instanceof VideoPackagingError) {
      await markFailed(pool, job, `Couldn't package the rendered video: ${err.message}`, { state, costDeltaUsd });
      return;
    }
    throw err;
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------------------------
async function tenantsWithDueJobs(pool: Pool, now: Date): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)");
    await client.query("SELECT set_config('app.is_super_admin', 'true', true)");
    const result = await client.query<{ tenant_id: string }>(
      "SELECT DISTINCT tenant_id FROM video_generation_jobs WHERE status = 'pending' AND next_check_at <= $1 AND (lease_until IS NULL OR lease_until < $1)",
      [now],
    );
    await client.query("COMMIT");
    return result.rows.map((r) => r.tenant_id);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function claimDueJobs(pool: Pool, tenantId: string, now: Date): Promise<JobRow[]> {
  return withTenantConnection(pool, tenantId, async (db) => {
    const due = await db
      .select()
      .from(videoGenerationJobs)
      .where(and(eq(videoGenerationJobs.status, "pending"), lte(videoGenerationJobs.nextCheckAt, now), or(isNull(videoGenerationJobs.leaseUntil), lt(videoGenerationJobs.leaseUntil, now))))
      .orderBy(asc(videoGenerationJobs.nextCheckAt))
      .limit(CLAIM_PER_TENANT)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    await db
      .update(videoGenerationJobs)
      .set({ leaseUntil: new Date(now.getTime() + LEASE_MS) })
      .where(inArray(videoGenerationJobs.id, due.map((j) => j.id)));
    return due;
  });
}

async function processJob(pool: Pool, logger: FastifyBaseLogger, job: JobRow, now: Date): Promise<void> {
  try {
    if (now.getTime() - startedAtOf(job) > jobTimeoutMs()) {
      await markFailed(pool, job, "Video generation timed out. Retry to pick it up again.");
      return;
    }
    const advance = await advanceJob(pool, job);
    if (advance.kind === "failed") {
      await markFailed(pool, job, advance.message, { state: advance.state, costDeltaUsd: advance.costDeltaUsd });
    } else if (advance.kind === "finished") {
      await finalize(pool, job, advance.videoUrl, advance.state, advance.costDeltaUsd);
    } else {
      await saveProgress(pool, job, {
        state: advance.state,
        costDeltaUsd: advance.costDeltaUsd,
        nextCheckAt: new Date(now.getTime() + advance.nextCheckInMs),
      });
    }
  } catch (err) {
    // Unexpected (e.g. the database blipped mid-step). Leave the job pending: its lease lapses and the
    // next tick resumes it from the last saved state, rather than failing a render that may be fine.
    logger.error({ err, jobId: job.id }, "AI video generation: worker step failed unexpectedly; the job will be resumed");
  }
}

/** One pass of the worker. Exported so tests (and the webhook route) can drive it directly. */
export async function runVideoWorkerTick(pool: Pool, logger: FastifyBaseLogger, options: { now?: Date; tenantIds?: string[] } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const tenantIds = options.tenantIds ?? (await tenantsWithDueJobs(pool, now));
  let processed = 0;
  for (const tenantId of tenantIds) {
    let jobs: JobRow[];
    try {
      jobs = await claimDueJobs(pool, tenantId, now);
    } catch (err) {
      logger.error({ err, tenantId }, "AI video generation: claiming jobs failed");
      continue;
    }
    for (let i = 0; i < jobs.length; i += PARALLEL_JOBS) {
      await Promise.all(jobs.slice(i, i + PARALLEL_JOBS).map((job) => processJob(pool, logger, job, now)));
    }
    processed += jobs.length;
  }
  return processed;
}

/** Starts the in-process worker. `VIDEO_WORKER_ENABLED=false` turns it off (e.g. an instance that
 * should only serve requests). Safe to run on every instance — jobs are leased. */
export function startVideoWorker(server: FastifyInstance): void {
  if (process.env.VIDEO_WORKER_ENABLED === "false") return;
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runVideoWorkerTick(server.pg.pool, server.log)
      .catch((err) => server.log.error({ err }, "AI video generation: worker tick failed"))
      .finally(() => {
        running = false;
      });
  };
  const interval = setInterval(tick, Number(process.env.VIDEO_WORKER_INTERVAL_MS ?? TICK_MS));
  interval.unref();
  server.server.once("close", () => clearInterval(interval));
}

// ---------------------------------------------------------------------------------------------
// Used by the routes
// ---------------------------------------------------------------------------------------------
/** Initial state for a newly created job. */
export function initialJobState(now: Date = new Date()): unknown {
  return newFalState(now);
}

/** What a retry does to a failed job's state: resume, don't restart. */
export function stateForRetry(job: Pick<JobRow, "state">, now: Date = new Date()): unknown {
  return prepareFalRetry(job.state as FalPipelineState | null, now);
}
