import type { GenerateVideoInput, VideoProvider, VideoStatusResult, VideoJobStatus } from "./video-provider";

/**
 * HeyGen v3 adapter (`developers.heygen.com`) — the first real `VideoProvider` implementation. Built
 * against v3 deliberately, not the older v1/v2 endpoints most existing tutorials reference: HeyGen
 * has announced v1/v2 sunset for October 31, 2026, and v3 is where webhooks/voices/avatars are
 * actively maintained going forward.
 */
const BASE_URL = "https://api.heygen.com";

interface HeyGenCreateVideoResponse {
  data?: { video_id?: string };
  error?: { message?: string } | null;
}

interface HeyGenVideoStatusResponse {
  data?: {
    status?: string;
    video_url?: string;
    error?: { message?: string } | null;
  };
  error?: { message?: string } | null;
}

/** HeyGen's `pending`/`processing`/`completed`/`failed` map 1:1 onto our normalized enum — kept as
 * an explicit function (not a raw cast) so an unrecognized/future status value fails loudly instead
 * of silently masquerading as one of the four we handle. */
function normalizeStatus(raw: string | undefined): VideoJobStatus {
  if (raw === "pending") return "queued";
  if (raw === "processing" || raw === "waiting") return "processing";
  if (raw === "completed") return "completed";
  if (raw === "failed") return "failed";
  throw new Error(`HeyGen returned an unrecognized video status: "${raw}"`);
}

export class HeyGenVideoProvider implements VideoProvider {
  isConfigured(): boolean {
    return Boolean(process.env.VIDEO_PROVIDER_API_KEY);
  }

  private authHeaders(): Record<string, string> {
    return { "x-api-key": process.env.VIDEO_PROVIDER_API_KEY ?? "", "content-type": "application/json" };
  }

  async generateVideo(input: GenerateVideoInput): Promise<{ providerJobId: string }> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}/v3/videos`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({
          type: "avatar",
          avatar_id: input.avatarId,
          voice_id: input.voiceId,
          script: input.script,
          output_format: "mp4",
        }),
      });
    } catch (err) {
      throw new Error(`HeyGen create-video request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    let body: HeyGenCreateVideoResponse;
    try {
      body = (await response.json()) as HeyGenCreateVideoResponse;
    } catch {
      throw new Error("HeyGen returned a response that could not be parsed as JSON");
    }
    if (!response.ok) {
      throw new Error(`HeyGen create-video failed with status ${response.status}: ${body.error?.message ?? "unknown error"}`);
    }
    const videoId = body.data?.video_id;
    if (!videoId) {
      throw new Error("HeyGen create-video response did not include a video_id");
    }
    return { providerJobId: videoId };
  }

  async getStatus(providerJobId: string): Promise<VideoStatusResult> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}/v3/videos/${encodeURIComponent(providerJobId)}`, {
        method: "GET",
        headers: this.authHeaders(),
      });
    } catch (err) {
      throw new Error(`HeyGen get-video request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    let body: HeyGenVideoStatusResponse;
    try {
      body = (await response.json()) as HeyGenVideoStatusResponse;
    } catch {
      throw new Error("HeyGen returned a response that could not be parsed as JSON");
    }
    if (!response.ok) {
      throw new Error(`HeyGen get-video failed with status ${response.status}: ${body.error?.message ?? "unknown error"}`);
    }

    const status = normalizeStatus(body.data?.status);
    return {
      status,
      videoUrl: status === "completed" ? body.data?.video_url : undefined,
      errorMessage: status === "failed" ? (body.data?.error?.message ?? "HeyGen reported the render failed.") : undefined,
    };
  }
}
