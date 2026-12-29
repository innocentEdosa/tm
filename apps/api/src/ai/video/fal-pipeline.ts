import type { FalClient, FalRequestRef } from "./fal-client";
import { FAL_IMAGE, FAL_MERGE, FAL_MUX, FAL_TTS, buildScenePrompt, getVideoStyle, type FalVideoModel } from "./fal-models";
import { estimateSpeechSeconds, splitScriptIntoSegments } from "./script-segments";

/**
 * The illustrated-video pipeline as a resumable state machine. A lesson becomes a list of narrated
 * SCENES; each scene goes through (depending on the model's recipe):
 *
 *   voice the narration → [draw the still illustration] → animate a clip → [lay the narration over it]
 *
 * and finally all scene clips are merged into the lesson video.
 *
 * `advanceFalJob` does one bounded round of work against that state and returns the new state. It never
 * waits for fal: it submits what can be submitted, checks what is in flight, and reports when to look
 * again. Everything needed to continue lives in the returned state (including each request's URLs), so
 * the worker can stop at any point — a deploy, a crash, a webhook arriving — and pick up exactly where
 * the job was without submitting (and paying for) any step twice.
 */

/** One call to a fal endpoint. `ref` is set once submitted; `outputUrl` once finished. */
export interface FalStep {
  ref?: FalRequestRef;
  outputUrl?: string;
  /** Set when the request failed for good. Retrying the job clears it so only this step runs again. */
  failed?: string;
  /** Consecutive transient errors (network blips) talking to fal for this step. */
  transientErrors?: number;
}

export interface FalScene {
  /** What the narrator says — always a slice of the approved script, never rewritten by the AI. */
  text: string;
  /** What the scene shows (without the shared art style, which is added at submit time). */
  visualPrompt: string;
  tts: FalStep;
  audioSeconds?: number;
  /** Still illustration — image-to-video models only. */
  image: FalStep;
  /** The animated clip. */
  clip: FalStep;
  /** Narration laid over the clip — image-to-video models only. */
  mux: FalStep;
}

export interface FalPipelineState {
  version: 2;
  startedAt: string;
  scenes?: FalScene[];
  merge?: FalStep;
  /** The finished, merged video — set once, then the worker downloads it. */
  finalVideoUrl?: string;
  /** Times a narration segment turned out too long and was split again. */
  resplits?: number;
  downloadFailures?: number;
}

export interface ScenePlan {
  /** One visual prompt per narration segment, in order. */
  visualPrompts: string[];
}

export interface FalAdvanceInput {
  script: string;
  /** Art style preset id (`VIDEO_STYLES`). */
  styleId: string;
  /** Text-to-speech voice (a preset name or provider voice id). */
  voice: string;
  /** Fixed per job so every scene is rendered with the same seed. */
  seed: number;
  state: FalPipelineState | null;
  model: FalVideoModel;
  client: FalClient;
  /** Public URL fal should call when a request completes; omitted when the API isn't publicly reachable. */
  webhookUrl?: string;
  maxParallelClips: number;
  /** Writes a visual prompt for each narration segment. May throw — the pipeline falls back to a plain
   * prompt derived from the narration so a planning hiccup never blocks a lesson. */
  planScenes: (narrationSegments: string[]) => Promise<ScenePlan>;
  /** Length of an audio file in seconds, or null if it couldn't be measured. Injected for tests. */
  measureAudioSeconds: (audioUrl: string) => Promise<number | null>;
  now?: Date;
}

export interface FalAdvanceOutcome {
  state: FalPipelineState;
  /** List-price estimate of what this round newly submitted. */
  costDeltaUsd: number;
  /** When the worker should look at this job again. */
  nextCheckInMs: number;
  result?: { kind: "finished"; videoUrl: string } | { kind: "failed"; message: string };
}

const MAX_TRANSIENT_ERRORS = 6;
const MAX_NOT_YET_VISIBLE_ERRORS = 40;
const MAX_RESPLITS = 20;
/** Scenes are sized to this fraction of the model's clip limit, leaving room for the speech model
 * reading slower than the words-per-second estimate; real audio length is measured after voicing. */
const SEGMENT_HEADROOM = 0.8;
const MAX_PARALLEL_IMAGES = 6;
const WEBHOOK_FALLBACK_POLL_MS = 60_000;
const POLL_MS = 10_000;
const QUICK_FOLLOW_UP_MS = 1_000;

export function newFalState(now: Date = new Date()): FalPipelineState {
  return { version: 2, startedAt: now.toISOString() };
}

/** Used when the AI can't write visual prompts: describe the scene from the narration itself. */
export function fallbackVisualPrompt(narration: string): string {
  const gist = narration.split(/\s+/).slice(0, 30).join(" ");
  return `An illustrated scene that visualizes this idea: ${gist}`;
}

/** Clears only what failed, so a retry re-does failed steps and re-checks anything still in flight —
 * completed scenes are kept and never rendered (or billed) again. */
export function prepareFalRetry(state: FalPipelineState | null, now: Date = new Date()): FalPipelineState {
  const next: FalPipelineState = state ? structuredClone(state) : newFalState(now);
  next.startedAt = now.toISOString();
  const reset = (step: FalStep | undefined) => {
    if (step?.failed) {
      delete step.failed;
      delete step.ref;
      delete step.transientErrors;
    }
  };
  for (const scene of next.scenes ?? []) {
    reset(scene.tts);
    reset(scene.image);
    reset(scene.clip);
    reset(scene.mux);
  }
  reset(next.merge);
  // The video was merged but couldn't be downloaded twice running: assume the link has gone stale and
  // redo the clips rather than failing the same download forever. Voice and stills are kept.
  if ((next.downloadFailures ?? 0) >= 2) {
    delete next.finalVideoUrl;
    delete next.merge;
    for (const scene of next.scenes ?? []) {
      scene.clip = {};
      scene.mux = {};
    }
    next.downloadFailures = 0;
  }
  // Otherwise a download-only failure keeps the merged video and simply tries fetching it again.
  return next;
}

type StepStatus = "idle" | "inflight" | "done" | "failed";

interface Ctx {
  input: FalAdvanceInput;
  cost: number;
  progressed: boolean;
}

async function driveStep(
  ctx: Ctx,
  step: FalStep,
  spec: { endpoint: string; buildInput: () => Record<string, unknown>; costUsd: () => number; extractUrl: (output: unknown) => string | null; canSubmit?: boolean },
): Promise<StepStatus> {
  if (step.outputUrl) return "done";
  if (step.failed) return "failed";
  const { client } = ctx.input;

  if (!step.ref) {
    if (spec.canSubmit === false) return "idle";
    try {
      step.ref = await client.submit(spec.endpoint, spec.buildInput(), { webhookUrl: ctx.input.webhookUrl });
      step.transientErrors = 0;
      ctx.cost += spec.costUsd();
      ctx.progressed = true;
      return "inflight";
    } catch (err) {
      step.transientErrors = (step.transientErrors ?? 0) + 1;
      // Submit errors are mostly request problems (bad input, blocked content), so give up sooner.
      if (step.transientErrors >= 3) step.failed = err instanceof Error ? err.message : String(err);
      return step.failed ? "failed" : "idle";
    }
  }

  try {
    const status = await client.status(step.ref);
    step.transientErrors = 0;
    if (status.state !== "completed") return "inflight";
    const result = await client.result(step.ref);
    if (!result.ok) {
      if (result.retryable && (step.transientErrors ?? 0) < MAX_TRANSIENT_ERRORS) {
        step.transientErrors = (step.transientErrors ?? 0) + 1;
        delete step.ref; // resubmit
        return "idle";
      }
      step.failed = result.message;
      return "failed";
    }
    const url = spec.extractUrl(result.output);
    if (!url) {
      step.failed = `fal returned a response without the expected file (${spec.endpoint}).`;
      return "failed";
    }
    step.outputUrl = url;
    ctx.progressed = true;
    return "done";
  } catch (err) {
    step.transientErrors = (step.transientErrors ?? 0) + 1;
    // fal answers 401/403/404 to status checks on a request it accepted moments ago (seen against the
    // live API: the same URL returns 200 shortly after), so those get a much longer grace than a blip.
    const message = err instanceof Error ? err.message : String(err);
    const limit = /status (401|403|404)\b/.test(message) ? MAX_NOT_YET_VISIBLE_ERRORS : MAX_TRANSIENT_ERRORS;
    if (step.transientErrors >= limit) step.failed = message;
    return step.failed ? "failed" : "inflight";
  }
}

function neighbourText(scenes: FalScene[], index: number): { previousText?: string; nextText?: string } {
  const clip = (s: string | undefined, fromEnd: boolean) => (s ? (fromEnd ? s.slice(-300) : s.slice(0, 300)) : undefined);
  return { previousText: clip(scenes[index - 1]?.text, true), nextText: clip(scenes[index + 1]?.text, false) };
}

const stepInflight = (s: FalStep) => Boolean(s.ref && !s.outputUrl && !s.failed);
const emptyScene = (text: string, visualPrompt: string): FalScene => ({ text, visualPrompt, tts: {}, image: {}, clip: {}, mux: {} });

/** The finished video for one scene, once every step the model's recipe needs is done. */
function sceneVideoUrl(scene: FalScene, model: FalVideoModel): string | undefined {
  return model.recipe === "image-to-video" ? scene.mux.outputUrl : scene.clip.outputUrl;
}

export async function advanceFalJob(input: FalAdvanceInput): Promise<FalAdvanceOutcome> {
  const state: FalPipelineState = input.state?.version === 2 ? structuredClone(input.state) : newFalState(input.now);
  const ctx: Ctx = { input, cost: 0, progressed: false };
  const { model } = input;
  const style = getVideoStyle(input.styleId);
  const fail = (message: string): FalAdvanceOutcome => ({ state, costDeltaUsd: ctx.cost, nextCheckInMs: POLL_MS, result: { kind: "failed", message } });
  if (!style) return fail(`Unknown video style "${input.styleId}".`);

  if (state.finalVideoUrl) {
    return { state, costDeltaUsd: 0, nextCheckInMs: 0, result: { kind: "finished", videoUrl: state.finalVideoUrl } };
  }

  // 0. Plan the scenes: split the narration, then ask for a visual prompt per scene.
  if (!state.scenes) {
    const texts = splitScriptIntoSegments(input.script, model.maxSegmentSeconds * SEGMENT_HEADROOM);
    if (texts.length === 0) return fail("This lesson's script has nothing to read aloud.");
    let prompts: string[] = [];
    try {
      prompts = (await input.planScenes(texts)).visualPrompts;
    } catch {
      prompts = [];
    }
    state.scenes = texts.map((text, i) => emptyScene(text, prompts[i]?.trim() || fallbackVisualPrompt(text)));
    ctx.progressed = true;
  }
  const scenes = state.scenes;
  const imageToVideo = model.recipe === "image-to-video";
  const promptFor = (scene: FalScene) => buildScenePrompt(style, scene.visualPrompt);

  // 1. Voice every scene (cheap, fast, independent).
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const status = await driveStep(ctx, scene.tts, {
      endpoint: FAL_TTS.endpoint,
      buildInput: () => FAL_TTS.buildInput(scene.text, input.voice, neighbourText(scenes, i)),
      costUsd: () => (scene.text.length / 1000) * FAL_TTS.costPer1000Chars,
      extractUrl: FAL_TTS.extractAudioUrl,
    });
    if (status === "done" && scene.audioSeconds === undefined) {
      const measured = await input.measureAudioSeconds(scene.tts.outputUrl!).catch(() => null);
      const seconds = measured ?? estimateSpeechSeconds(scene.text);
      if (seconds > model.maxSegmentSeconds) {
        // Longer than this model's longest clip: split the narration in two and voice the halves instead.
        const halves = splitScriptIntoSegments(scene.text, Math.max(3, estimateSpeechSeconds(scene.text) / 2));
        state.resplits = (state.resplits ?? 0) + 1;
        if (halves.length < 2 || state.resplits > MAX_RESPLITS) {
          scene.tts.failed = `A scene's narration runs ${Math.round(seconds)}s, longer than ${model.label} can animate (${model.maxSegmentSeconds}s), and can't be split further.`;
        } else {
          scenes.splice(i, 1, ...halves.map((text) => emptyScene(text, scene.visualPrompt)));
          ctx.progressed = true;
          i--; // re-run this index for the first half
          continue;
        }
      } else {
        scene.audioSeconds = seconds;
        ctx.progressed = true;
      }
    }
  }

  // 2. Draw a still for each scene (image-to-video models only; cheap, so only loosely limited).
  if (imageToVideo) {
    let inflightImages = scenes.filter((s) => stepInflight(s.image)).length;
    for (const scene of scenes) {
      const hadRef = Boolean(scene.image.ref);
      const status = await driveStep(ctx, scene.image, {
        endpoint: FAL_IMAGE.endpoint,
        buildInput: () => FAL_IMAGE.buildInput(promptFor(scene), input.seed),
        costUsd: () => FAL_IMAGE.costPerImageUsd,
        extractUrl: FAL_IMAGE.extractImageUrl,
        canSubmit: inflightImages < MAX_PARALLEL_IMAGES,
      });
      if (!hadRef && scene.image.ref && status === "inflight") inflightImages++;
    }
  }

  // 3. Animate a clip per scene, a few at a time (the expensive step).
  let inflightClips = scenes.filter((s) => stepInflight(s.clip)).length;
  for (const scene of scenes) {
    if (scene.audioSeconds === undefined || !scene.tts.outputUrl) continue;
    if (imageToVideo && !scene.image.outputUrl) continue;
    const hadRef = Boolean(scene.clip.ref);
    const status = await driveStep(ctx, scene.clip, {
      endpoint: model.endpoint,
      buildInput: () => model.buildClipInput({ prompt: promptFor(scene), imageUrl: scene.image.outputUrl, audioUrl: scene.tts.outputUrl!, audioSeconds: scene.audioSeconds!, seed: input.seed }),
      costUsd: () => model.estimateClipCostUsd(scene.audioSeconds!),
      extractUrl: model.extractVideoUrl,
      canSubmit: inflightClips < input.maxParallelClips,
    });
    if (!hadRef && scene.clip.ref && status === "inflight") inflightClips++;
  }

  // 4. Lay the narration over each silent clip (image-to-video models only).
  if (imageToVideo) {
    for (const scene of scenes) {
      if (!scene.clip.outputUrl || !scene.tts.outputUrl) continue;
      await driveStep(ctx, scene.mux, {
        endpoint: FAL_MUX.endpoint,
        buildInput: () => FAL_MUX.buildInput(scene.clip.outputUrl!, scene.tts.outputUrl!),
        costUsd: () => FAL_MUX.costUsd(scene.audioSeconds ?? 5),
        extractUrl: FAL_MUX.extractVideoUrl,
      });
    }
  }

  const steps = (s: FalScene) => [s.tts, s.image, s.clip, s.mux];
  const anyFailed = scenes.some((s) => steps(s).some((x) => x.failed));
  const anyInflight = scenes.some((s) => steps(s).some(stepInflight));
  const allSceneVideos = scenes.every((s) => sceneVideoUrl(s, model));

  // A failed step stops the job, but only once everything already in flight has landed — so a retry
  // keeps every scene that did succeed.
  if (anyFailed && !anyInflight) {
    const failure = scenes.flatMap(steps).map((x) => x.failed).find(Boolean)!;
    return fail(failure);
  }

  // 5. Merge.
  if (allSceneVideos) {
    if (scenes.length === 1) {
      state.finalVideoUrl = sceneVideoUrl(scenes[0], model)!;
      return { state, costDeltaUsd: ctx.cost, nextCheckInMs: 0, result: { kind: "finished", videoUrl: state.finalVideoUrl } };
    }
    state.merge ??= {};
    const status = await driveStep(ctx, state.merge, {
      endpoint: FAL_MERGE.endpoint,
      buildInput: () => FAL_MERGE.buildInput(scenes.map((s) => sceneVideoUrl(s, model)!)),
      costUsd: () => 0.02,
      extractUrl: FAL_MERGE.extractVideoUrl,
    });
    if (status === "done") {
      state.finalVideoUrl = state.merge.outputUrl!;
      return { state, costDeltaUsd: ctx.cost, nextCheckInMs: 0, result: { kind: "finished", videoUrl: state.finalVideoUrl } };
    }
    if (status === "failed") return fail(state.merge.failed!);
  }

  const delay = ctx.progressed ? QUICK_FOLLOW_UP_MS : input.webhookUrl ? WEBHOOK_FALLBACK_POLL_MS : POLL_MS;
  return { state, costDeltaUsd: ctx.cost, nextCheckInMs: delay };
}
