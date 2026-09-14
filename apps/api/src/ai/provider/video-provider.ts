/**
 * The provider-agnostic contract every AI avatar-video adapter implements — the video-generation
 * counterpart of `ai-provider.ts`'s `AiProvider`. A future provider swap (e.g. HeyGen → Synthesia)
 * means adding one new implementation of `VideoProvider` and changing which one `invoke-video.ts`
 * wires in, never touching a call site (`video-generation-routes.ts`).
 *
 * Unlike `AiProvider.chat()` (one bounded request/response round trip), avatar-video rendering is
 * necessarily a submit-now-poll-later operation — minutes, not seconds — so this contract splits
 * into a `generateVideo` submit call and a separate `getStatus` poll call rather than one method a
 * caller could naively await to completion. See `video-generation-routes.ts`'s `runVideoGenerationJob`
 * for the poll loop that ties them together.
 */

export interface GenerateVideoInput {
  /** The spoken narration text — reused verbatim from the AI course-generation tool's own
   * `articleBody` field (`ai/tools/courses.ts`) when a lesson is generated in video mode, so the
   * script is grounded in the same course/module context every written lesson already is. */
  script: string;
  /** Provider-specific avatar id — one of the small curated pool in `VIDEO_PROVIDER_AVATAR_POOL`,
   * picked once per course generation and reused for every lesson in that course. */
  avatarId: string;
  /** Provider-specific voice id, paired with `avatarId` in the same pool entry. */
  voiceId: string;
}

export type VideoJobStatus = "queued" | "processing" | "completed" | "failed";

export interface VideoStatusResult {
  status: VideoJobStatus;
  /** Only set once `status` is `"completed"`. Providers describe this as a time-limited/presigned
   * URL — callers MUST download it promptly rather than persisting it for later use. */
  videoUrl?: string;
  /** Only meaningful when `status` is `"failed"`. */
  errorMessage?: string;
}

export interface VideoProvider {
  /** MUST return `false` whenever any credential this provider needs is missing/empty, and MUST
   * NOT perform a network call to determine this — same contract as `AiProvider.isConfigured()`. */
  isConfigured(): boolean;
  /** Submits a render job. Resolves once the provider has accepted the request, NOT once the video
   * is ready — the returned `providerJobId` is what `getStatus` polls. MAY throw/reject for any
   * provider failure — the caller owns catching it. */
  generateVideo(input: GenerateVideoInput): Promise<{ providerJobId: string }>;
  /** One status check. MAY throw/reject for any provider failure (including a transient network
   * error while polling) — the caller's poll loop owns deciding whether to retry or give up. */
  getStatus(providerJobId: string): Promise<VideoStatusResult>;
}
