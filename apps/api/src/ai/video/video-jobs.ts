import type { Db } from "../../db/client";
import { videoGenerationJobs } from "../../db/schema/video-generation";
import { resolveVideoModel, type VideoLook } from "./video-settings";
import { initialJobState } from "./video-worker";
import { assertWithinVideoBudget } from "./video-budget";
import { estimateVideoCost } from "./video-estimate";

/**
 * Queues one render per video lesson. This only writes the job rows — the video worker
 * (`video-worker.ts`) picks them up within seconds and does the rendering, so a course's lessons are
 * paced by the worker's own limits instead of by a batch loop that dies with the request. Refuses (before
 * writing anything) when the tenant's monthly video budget can't cover it.
 */
export async function createVideoJobs(
  tenantDb: Db,
  params: { tenantId: string; userId: string; look: VideoLook; lessons: { contentItemId: string; script: string }[] },
): Promise<{ jobId: string; contentItemId: string }[]> {
  if (params.lessons.length === 0) return [];
  const model = await resolveVideoModel(tenantDb, params.tenantId);
  // Priced per lesson, so each job carries its own projection; refused up front if the tenant's
  // monthly video budget can't cover the lot (throws `VideoBudgetExceededError`).
  const estimates = await Promise.all(params.lessons.map((lesson) => estimateVideoCost(tenantDb, { scripts: [lesson.script], model })));
  await assertWithinVideoBudget(tenantDb, params.tenantId, estimates.reduce((sum, e) => sum + e.videoUsd, 0));
  const now = new Date();
  const rows = await tenantDb
    .insert(videoGenerationJobs)
    .values(
      params.lessons.map((lesson, index) => ({
        tenantId: params.tenantId,
        userId: params.userId,
        contentItemId: lesson.contentItemId,
        script: lesson.script,
        // The look's art style and narrator voice (the columns predate illustrated video and keep
        // their old names).
        avatarId: params.look.styleId,
        voiceId: params.look.voiceId,
        status: "pending",
        provider: "fal",
        modelId: model.id,
        state: initialJobState(now),
        estimatedTotalUsd: estimates[index].videoUsd,
        nextCheckAt: now,
      })),
    )
    .returning({ jobId: videoGenerationJobs.id, contentItemId: videoGenerationJobs.contentItemId });
  return rows;
}
