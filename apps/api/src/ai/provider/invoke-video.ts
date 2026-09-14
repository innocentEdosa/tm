import type { VideoProvider, GenerateVideoInput, VideoStatusResult } from "./video-provider";
import { HeyGenVideoProvider } from "./heygen-video-provider";
import { SynthesiaVideoProvider } from "./synthesia-video-provider";

/** `VIDEO_PROVIDER` picks which `VideoProvider` implementation is active — "heygen" (default, for
 * unset/unrecognized values) or "synthesia". Both read credentials from the same
 * `VIDEO_PROVIDER_API_KEY` var since only one provider is ever active at a time, same convention
 * `invoke-ai.ts`'s `AI_PROVIDER`/`AI_PROVIDER_API_KEY` already established; see apps/api/.env.example. */
function createProvider(): VideoProvider {
  return process.env.VIDEO_PROVIDER === "synthesia" ? new SynthesiaVideoProvider() : new HeyGenVideoProvider();
}

let activeProvider: VideoProvider = createProvider();

/** Test-only seam, same shape as `invoke-ai.ts`'s `__setAiProviderForTesting`. */
export function __setVideoProviderForTesting(provider: VideoProvider): void {
  activeProvider = provider;
}

export class VideoNotConfiguredError extends Error {
  constructor() {
    super("Video generation is not configured — set VIDEO_PROVIDER_API_KEY.");
    this.name = "VideoNotConfiguredError";
  }
}

export class VideoProviderError extends Error {
  constructor(cause: unknown) {
    super(`Video provider request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "VideoProviderError";
  }
}

/** Whether a video provider is configured, without making a network call — used by
 * `GET /tenant/ai/video-generation/status` to let the wizard hide "Video-based course" outright
 * when unconfigured, per this feature's own "hide, don't silently substitute" requirement. */
export function isVideoConfigured(): boolean {
  return activeProvider.isConfigured();
}

/** Submits a render job. Throws `VideoNotConfiguredError` if no provider is configured — mirrors
 * `invokeAi`'s "never a silent no-op" contract — and wraps any other provider failure in
 * `VideoProviderError`. No timeout wrapper here (unlike `invokeAi`'s bounded `chat()` call): a
 * submit call is expected to be fast, but if a provider's own network call hangs, the caller
 * (`runVideoGenerationJob`'s own poll-loop timeout) is what bounds the job's total lifetime, not
 * this one call. */
export async function invokeVideoGenerate(input: GenerateVideoInput): Promise<{ providerJobId: string }> {
  if (!activeProvider.isConfigured()) {
    throw new VideoNotConfiguredError();
  }
  try {
    return await activeProvider.generateVideo(input);
  } catch (err) {
    throw new VideoProviderError(err);
  }
}

/** One status poll. Same not-configured/error-wrapping guarantees as `invokeVideoGenerate`. */
export async function invokeVideoStatus(providerJobId: string): Promise<VideoStatusResult> {
  if (!activeProvider.isConfigured()) {
    throw new VideoNotConfiguredError();
  }
  try {
    return await activeProvider.getStatus(providerJobId);
  } catch (err) {
    throw new VideoProviderError(err);
  }
}
