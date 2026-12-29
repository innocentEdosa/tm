/**
 * The fal.ai models behind illustrated / animated video lessons. A lesson is a sequence of narrated
 * SCENES, each: a visual prompt written for that stretch of narration → the narration voiced by
 * text-to-speech → an illustrated, animated clip that lasts as long as the narration → all clips merged.
 *
 * There are two ways a model can produce a scene clip, so each catalog entry declares its `recipe`:
 *   - `text-to-video-with-audio`: one call turns the prompt into a clip with the narration pinned as its
 *     soundtrack (MiniMax H3).
 *   - `image-to-video`: first generate a still illustration from the prompt, animate it into a silent
 *     clip, then lay the narration over it (Kling, Hailuo).
 *
 * Adding a model is one entry here. Nothing else in the pipeline knows about specific models.
 */
export type SceneRecipe = "text-to-video-with-audio" | "image-to-video";

export interface SceneClipArgs {
  /** The full prompt: shared art style + this scene's description + guard rails. */
  prompt: string;
  /** The scene's still illustration (image-to-video recipe only). */
  imageUrl?: string;
  /** The scene's narration (used by the text-to-video-with-audio recipe). */
  audioUrl: string;
  audioSeconds: number;
  /** Fixed per job so every scene of a lesson is rendered with the same seed. */
  seed: number;
}

export interface FalVideoModel {
  /** Stable key stored on jobs and in tenant config — never the endpoint itself, so an endpoint can be
   * upgraded later without rewriting history. */
  id: string;
  label: string;
  recipe: SceneRecipe;
  /** fal endpoint that produces the scene clip. */
  endpoint: string;
  /** Longest narration (seconds) a single scene may have: the longest clip this model can make. */
  maxSegmentSeconds: number;
  /** One-line guidance shown wherever an admin picks a model. */
  note: string;
  experimental?: boolean;
  buildClipInput(args: SceneClipArgs): Record<string, unknown>;
  extractVideoUrl(output: unknown): string | null;
  /** List-price estimate in USD for one scene clip whose narration is `audioSeconds` long. */
  estimateClipCostUsd(audioSeconds: number): number;
}

function videoUrlOf(output: unknown): string | null {
  const url = (output as { video?: { url?: unknown } } | null)?.video?.url;
  return typeof url === "string" && url ? url : null;
}

function h3MaxTurbo(o: { id: string; label: string; resolution: "480P" | "768P" | "1080P"; perSecondUsd: number; note: string }): FalVideoModel {
  const clipSeconds = (s: number) => Math.min(15, Math.max(2, Math.ceil(s)));
  return {
    id: o.id,
    label: o.label,
    recipe: "text-to-video-with-audio",
    endpoint: "minimax/h3-max-turbo/text-to-video",
    // Clips are at most 15 s and may run ~0.7 s over the requested length.
    maxSegmentSeconds: 13,
    note: o.note,
    buildClipInput: ({ prompt, audioUrl, audioSeconds, seed }) => ({
      prompt,
      duration: clipSeconds(audioSeconds),
      resolution: o.resolution,
      aspect_ratio: "16:9",
      target_audio_url: audioUrl,
      generate_audio: true,
      prompt_expansion_mode: "disabled",
      seed,
    }),
    extractVideoUrl: videoUrlOf,
    estimateClipCostUsd: (s) => clipSeconds(s) * o.perSecondUsd,
  };
}

export const FAL_VIDEO_MODELS: FalVideoModel[] = [
  h3MaxTurbo({
    id: "minimax-h3-max-turbo",
    label: "MiniMax H3 Max Turbo — 768p",
    resolution: "768P",
    perSecondUsd: 0.04,
    note: "Default. One step per scene: animated scene with the narration built in. $0.04/s of video.",
  }),
  h3MaxTurbo({
    id: "minimax-h3-max-turbo-480p",
    label: "MiniMax H3 Max Turbo — 480p (cheapest)",
    resolution: "480P",
    perSecondUsd: 0.025,
    note: "Same model at 480p: about 37% cheaper than 768p, softer picture. $0.025/s of video.",
  }),
  {
    id: "kling-2.5-turbo",
    label: "Kling 2.5 Turbo Pro (image-to-video)",
    recipe: "image-to-video",
    endpoint: "fal-ai/kling-video/v2.5-turbo/pro/image-to-video",
    maxSegmentSeconds: 9, // clips are 5 s or 10 s
    note: "Smooth, polished motion from illustrated stills. Mid cost.",
    buildClipInput: ({ prompt, imageUrl, audioSeconds }) => ({
      prompt,
      image_url: imageUrl,
      duration: audioSeconds <= 5 ? "5" : "10",
      negative_prompt: "text, captions, letters, logos, watermark, blur, distortion, low quality",
    }),
    extractVideoUrl: videoUrlOf,
    estimateClipCostUsd: (s) => (s <= 5 ? 0.35 : 0.35 + 5 * 0.07),
  },
  {
    id: "hailuo-2.3",
    label: "MiniMax Hailuo 2.3 Standard (image-to-video)",
    recipe: "image-to-video",
    endpoint: "fal-ai/minimax/hailuo-2.3/standard/image-to-video",
    maxSegmentSeconds: 9, // clips are 6 s or 10 s
    note: "Expressive animation from illustrated stills. Mid cost.",
    buildClipInput: ({ prompt, imageUrl, audioSeconds }) => ({
      prompt,
      image_url: imageUrl,
      duration: audioSeconds <= 6 ? "6" : "10",
      prompt_optimizer: false,
    }),
    extractVideoUrl: videoUrlOf,
    estimateClipCostUsd: (s) => (s <= 6 ? 0.28 : 0.56),
  },
];

export const DEFAULT_FAL_MODEL_ID = "minimax-h3-max-turbo";

export function getFalVideoModel(id: string | null | undefined): FalVideoModel | null {
  return FAL_VIDEO_MODELS.find((m) => m.id === id) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Visual styles — the "look" of a course. One is chosen per course and applied to every scene of every
// lesson, which is what keeps the whole course visually consistent.
// ---------------------------------------------------------------------------------------------
export interface VideoStyle {
  id: string;
  label: string;
  prompt: string;
}

export const VIDEO_STYLES: VideoStyle[] = [
  { id: "flat-vector", label: "Flat vector illustration", prompt: "Flat vector illustration, clean shapes, bold solid colors, soft gradients, friendly modern explainer-video style" },
  { id: "watercolor", label: "Watercolor", prompt: "Soft watercolor illustration, gentle washes of color, paper texture, warm and calm storybook feel" },
  { id: "whiteboard", label: "Whiteboard sketch", prompt: "Hand-drawn whiteboard sketch animation style, black marker line art with a few accent colors on a clean white background" },
  { id: "paper-cut", label: "Paper cut-out", prompt: "Layered paper cut-out animation style, stop-motion feel, depth and soft shadows between paper layers, vivid colors" },
  { id: "isometric", label: "Isometric 3D", prompt: "Clean isometric 3D illustration, soft lighting, pastel palette, tidy diorama-like scenes" },
  { id: "cartoon", label: "Cartoon", prompt: "Playful 2D cartoon animation style, expressive characters, thick outlines, bright cheerful colors" },
];

export function getVideoStyle(id: string | null | undefined): VideoStyle | null {
  return VIDEO_STYLES.find((s) => s.id === id) ?? null;
}

/** Appended to every scene so models don't paint unreadable pseudo-text or add overlays. */
const PROMPT_GUARD = "No text, no captions, no letters, no logos, no watermarks. Calm, steady camera with gentle motion.";

export function buildScenePrompt(style: VideoStyle, visualPrompt: string): string {
  return `${style.prompt}. ${visualPrompt.trim().replace(/\.*$/, ".")} ${PROMPT_GUARD}`.slice(0, 1900);
}

// ---------------------------------------------------------------------------------------------
// Supporting endpoints used by every model
// ---------------------------------------------------------------------------------------------
export const FAL_TTS = {
  endpoint: "fal-ai/elevenlabs/tts/turbo-v2.5",
  costPer1000Chars: 0.05,
  buildInput: (text: string, voice: string, context: { previousText?: string; nextText?: string }) => ({
    text,
    voice,
    previous_text: context.previousText || undefined,
    next_text: context.nextText || undefined,
  }),
  extractAudioUrl(output: unknown): string | null {
    const url = (output as { audio?: { url?: unknown } } | null)?.audio?.url;
    return typeof url === "string" && url ? url : null;
  },
};

/** Still illustration for the image-to-video recipe. */
export const FAL_IMAGE = {
  endpoint: "fal-ai/flux/schnell",
  costPerImageUsd: 0.003,
  buildInput: (prompt: string, seed: number) => ({ prompt, image_size: "landscape_16_9", num_images: 1, output_format: "jpeg", num_inference_steps: 4, seed }),
  extractImageUrl(output: unknown): string | null {
    const url = (output as { images?: { url?: unknown }[] } | null)?.images?.[0]?.url;
    return typeof url === "string" && url ? url : null;
  },
};

/** Lays the narration over a silent clip. If the narration is longer than the clip the last frame is
 * held; if the clip is longer it is cut to the narration. */
export const FAL_MUX = {
  endpoint: "fal-ai/ffmpeg-api/merge-audio-video",
  buildInput: (videoUrl: string, audioUrl: string) => ({ video_url: videoUrl, audio_url: audioUrl, video_fill: "freeze" }),
  extractVideoUrl: videoUrlOf,
  costUsd: (audioSeconds: number) => Math.max(0.001, audioSeconds * 0.0002),
};

export const FAL_MERGE = {
  endpoint: "fal-ai/ffmpeg-api/merge-videos",
  buildInput: (videoUrls: string[]) => ({ video_urls: videoUrls }),
  extractVideoUrl: videoUrlOf,
};
