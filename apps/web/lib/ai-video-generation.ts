import { tenantFetch } from "./tenant-api-client";

/**
 * Client-side counterpart of `apps/api/src/ai/video-generation-routes.ts` — used by the course
 * editor's `external-import-form.tsx` to show "Generating video…"/failed states on a lesson created
 * in video mode, instead of the plain SCORM-anchor URL editor a manually created placeholder would
 * show. (Whether video is offered at all is `fetchDraftStatus` in `ai-course-drafts.ts`.)
 */
export type VideoGenerationJobStatus = "pending" | "succeeded" | "failed";

export interface VideoGenerationJobSummary {
  id: string;
  status: VideoGenerationJobStatus;
  errorMessage: string | null;
  createdAt: string;
}

/** The most recent jobs for one video lesson (a course can have many, one per lesson) — newest
 * first, so index 0 is always the one that matters for display. */
export async function fetchVideoGenerationJobs(subdomain: string, contentItemId: string): Promise<VideoGenerationJobSummary[]> {
  const { data } = await tenantFetch<{ data: VideoGenerationJobSummary[] }>(`/ai/video-generation/jobs?contentItemId=${encodeURIComponent(contentItemId)}`, {
    subdomain,
  });
  return data;
}

/** Re-submits a failed job with its exact same stored script/avatar/voice (never a fresh random
 * avatar) so a retried render stays visually consistent with the rest of the course. */
export async function retryVideoGenerationJob(subdomain: string, jobId: string): Promise<{ jobId: string }> {
  const { data } = await tenantFetch<{ data: { jobId: string } }>(`/ai/video-generation/jobs/${jobId}/retry`, { method: "POST", subdomain });
  return data;
}
