import type { Db } from "../../db/client";
import { activeAiModelInfo } from "../provider/invoke-ai";
import { computeCostUsd, getActivePriceForReservation } from "../usage/model-pricing";
import { FAL_IMAGE, FAL_MUX, FAL_TTS, type FalVideoModel } from "./fal-models";
import { estimateSpeechSeconds, splitScriptIntoSegments, toSpokenText } from "./script-segments";

/**
 * What a set of video lessons will cost BEFORE anything is rendered, so a person can decide (and the
 * tenant budget can be checked) up front. Built from the same pieces the pipeline will actually run —
 * the same scene splitter, the same per-model clip pricing — so it tracks reality rather than a flat
 * per-minute guess. Everything is a list-price estimate: real scene counts shift slightly once the
 * narration has been voiced and measured.
 */
export interface VideoCostEstimate {
  model: { id: string; label: string };
  lessons: number;
  scenes: number;
  narrationSeconds: number;
  narrationCharacters: number;
  /** Itemized provider spend in USD (list prices). */
  breakdown: { voiceUsd: number; clipsUsd: number; stillsUsd: number; narrationMixUsd: number; mergeUsd: number };
  /** Sum of `breakdown` — what fal will bill. */
  videoUsd: number;
  /** The AI call that writes each scene's visual prompt, counted against the tenant's token allowance. */
  planning: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number | null };
  /** `videoUsd` + the planning cost when it's priced; `null` planning cost counts as unknown, not zero. */
  totalUsd: number;
}

const CHARS_PER_TOKEN = 4;
/** Mirrors `scene-planner.ts`: its system prompt is ~1,000 characters, and it replies with ~70 tokens per scene. */
const PLANNER_SYSTEM_CHARS = 1500;
const PLANNER_OUTPUT_TOKENS_PER_SCENE = 70;
const PLANNER_CALL_OVERHEAD_TOKENS = 40;
const MERGE_COST_USD = 0.02;
const SEGMENT_HEADROOM = 0.8;
/** The "Scene N narration:" label the planner prepends to each scene. */
const SCENE_LABEL_CHARS = 24;

const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;

export async function estimateVideoCost(db: Db, params: { scripts: string[]; model: FalVideoModel }): Promise<VideoCostEstimate> {
  const { model } = params;
  let scenes = 0;
  let seconds = 0;
  let characters = 0;
  let voiceUsd = 0;
  let clipsUsd = 0;
  let stillsUsd = 0;
  let mixUsd = 0;
  let mergeUsd = 0;
  let planningInput = 0;
  let planningOutput = 0;
  let lessons = 0;

  for (const script of params.scripts) {
    const segments = splitScriptIntoSegments(script, model.maxSegmentSeconds * SEGMENT_HEADROOM);
    if (segments.length === 0) continue;
    lessons++;
    scenes += segments.length;
    const spoken = toSpokenText(script);
    characters += spoken.length;
    voiceUsd += (spoken.length / 1000) * FAL_TTS.costPer1000Chars;
    for (const segment of segments) {
      const s = estimateSpeechSeconds(segment);
      seconds += s;
      clipsUsd += model.estimateClipCostUsd(s);
      if (model.recipe === "image-to-video") {
        stillsUsd += FAL_IMAGE.costPerImageUsd;
        mixUsd += FAL_MUX.costUsd(s);
      }
    }
    if (segments.length > 1) mergeUsd += MERGE_COST_USD;
    // One planning call per lesson: the narration goes in, a visual prompt per scene comes out.
    planningInput += Math.ceil((PLANNER_SYSTEM_CHARS + spoken.length + segments.length * SCENE_LABEL_CHARS) / CHARS_PER_TOKEN) + PLANNER_CALL_OVERHEAD_TOKENS;
    planningOutput += segments.length * PLANNER_OUTPUT_TOKENS_PER_SCENE + PLANNER_CALL_OVERHEAD_TOKENS;
  }

  const { provider, model: aiModel } = activeAiModelInfo();
  const price = await getActivePriceForReservation(db, provider, aiModel, new Date());
  const planningCostUsd = price ? computeCostUsd(price, planningInput, planningOutput) : null;

  const videoUsd = voiceUsd + clipsUsd + stillsUsd + mixUsd + mergeUsd;
  return {
    model: { id: model.id, label: model.label },
    lessons,
    scenes,
    narrationSeconds: Math.round(seconds),
    narrationCharacters: characters,
    breakdown: { voiceUsd: round(voiceUsd), clipsUsd: round(clipsUsd), stillsUsd: round(stillsUsd), narrationMixUsd: round(mixUsd), mergeUsd: round(mergeUsd) },
    videoUsd: round(videoUsd),
    planning: { inputTokens: planningInput, outputTokens: planningOutput, totalTokens: planningInput + planningOutput, costUsd: planningCostUsd === null ? null : round(planningCostUsd, 6) },
    totalUsd: round(videoUsd + (planningCostUsd ?? 0)),
  };
}
