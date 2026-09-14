import type { GenerateVideoInput, VideoProvider, VideoStatusResult } from "./video-provider";

/**
 * Synthesia adapter — deliberately NOT implemented yet. This class exists to prove `VideoProvider`
 * is genuinely provider-agnostic (swapping `VIDEO_PROVIDER=synthesia` in requires no change to
 * `invoke-video.ts` or any call site), not to be used in production today.
 *
 * `isConfigured()` returns `false` unconditionally so `invoke-video.ts` throws a clear
 * `VideoNotConfiguredError` rather than reaching `generateVideo`/`getStatus` and failing there with a
 * confusing "not implemented" error deep in a background job.
 *
 * Left unimplemented because several of Synthesia's v2 API details couldn't be confirmed from public
 * docs alone during scoping (exact `Authorization` header format — raw key vs. `Bearer` prefix — and
 * real rate limits) and need a hands-on check against a real Synthesia account before this can be
 * built and trusted with production traffic. When that adapter is built, mirror
 * `heygen-video-provider.ts`'s shape: `POST /v2/videos` (note Synthesia's request body is a
 * multi-clip `input[]` array, not a flat script/avatar/voice — this wrapper's `GenerateVideoInput`
 * would map onto a single one-clip `input[]` entry, leaving Synthesia's native multi-scene capability
 * unused, a deliberate v1 scope-cut) and `GET /v2/videos/{id}` for status (`in_progress`/`complete`/
 * `error`/`rejected`/`approved`/`deleted` — note the richer, moderation-inclusive enum vs. HeyGen's).
 */
export class SynthesiaVideoProvider implements VideoProvider {
  isConfigured(): boolean {
    return false;
  }

  async generateVideo(_input: GenerateVideoInput): Promise<{ providerJobId: string }> {
    throw new Error("Synthesia video generation is not implemented yet.");
  }

  async getStatus(_providerJobId: string): Promise<VideoStatusResult> {
    throw new Error("Synthesia video generation is not implemented yet.");
  }
}
