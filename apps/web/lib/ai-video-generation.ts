import { tenantFetch } from "./tenant-api-client";

/**
 * Client-side counterpart of `apps/api/src/ai/video-generation-routes.ts` — used by the AI course
 * wizard (`ai-course-wizard-modal.tsx`, to decide whether "Video-based course" should even be
 * offered) and the course editor's `external-import-form.tsx` (to show "Generating video…"/failed
 * states on a lesson created in video mode, instead of the plain SCORM-anchor URL editor a manually
 * created placeholder would show).
 */
export type VideoGenerationJobStatus = "pending" | "succeeded" | "failed";

export interface VideoGenerationJobSummary {
  id: string;
  status: VideoGenerationJobStatus;
  errorMessage: string | null;
  createdAt: string;
}

/** `GET /tenant/ai/video-generation/status` — whether a video provider is configured server-side.
 * Checked once (e.g. when the wizard opens) so "Video-based course" can be hidden outright rather
 * than shown and then failing at submit time — this feature's own "hide, don't silently substitute"
 * requirement. */
export async function fetchVideoGenerationConfigured(subdomain: string): Promise<boolean> {
  const { data } = await tenantFetch<{ data: { configured: boolean } }>("/ai/video-generation/status", { subdomain });
  return data.configured;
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
