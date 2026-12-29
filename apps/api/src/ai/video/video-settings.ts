import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { tenantAiConfigs } from "../../db/schema/ai-usage";
import { getFalClient } from "./fal-client";
import { DEFAULT_FAL_MODEL_ID, FAL_VIDEO_MODELS, VIDEO_STYLES, getFalVideoModel, getVideoStyle, type FalVideoModel } from "./fal-models";

/**
 * Which model renders a tenant's video lessons, and which "look" (art style + narrator voice) a course
 * gets. Model resolution order: the tenant's own pin (set by a platform admin in `tenant_ai_configs`) →
 * the platform default (`VIDEO_MODEL`) → MiniMax H3 Max Turbo.
 */
export interface VideoLook {
  /** Art style preset id (`VIDEO_STYLES`). Stored on jobs/drafts in the `avatarId` column. */
  styleId: string;
  /** Narrator voice: an ElevenLabs preset name or voice id. Stored in the `voiceId` column. */
  voiceId: string;
}

/** `VIDEO_PROVIDER_AVATAR_POOL` — `styleId:voice,styleId:voice,…`, e.g. `flat-vector:Rachel,watercolor:George`.
 * (The variable keeps its old name so existing deployments don't need a rename.) One look is chosen at
 * random per course and reused for every lesson in it. Entries naming an unknown style are ignored, so
 * a leftover pool from the old talking-head setup simply counts as "not configured". */
export function parseVideoLookPool(raw: string | undefined): VideoLook[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const cut = entry.indexOf(":");
      if (cut <= 0) return null;
      const styleId = entry.slice(0, cut).trim();
      const voiceId = entry.slice(cut + 1).trim();
      return getVideoStyle(styleId) && voiceId ? { styleId, voiceId } : null;
    })
    .filter((look): look is VideoLook => look !== null);
}

export function pickRandomVideoLook(): VideoLook | null {
  const pool = parseVideoLookPool(process.env.VIDEO_PROVIDER_AVATAR_POOL);
  return pool.length === 0 ? null : pool[Math.floor(Math.random() * pool.length)];
}

export function videoLookIsInPool(styleId: string, voiceId: string): boolean {
  return parseVideoLookPool(process.env.VIDEO_PROVIDER_AVATAR_POOL).some((p) => p.styleId === styleId && p.voiceId === voiceId);
}

/** Whether the platform can render video at all (ignoring the look pool and any tenant pin). */
export function isVideoAvailable(): boolean {
  return getFalClient().isConfigured();
}

export async function resolveVideoModel(tenantDb: Db, tenantId: string): Promise<FalVideoModel> {
  const [config] = await tenantDb.select({ videoModel: tenantAiConfigs.videoModel }).from(tenantAiConfigs).where(eq(tenantAiConfigs.tenantId, tenantId));
  return getFalVideoModel(config?.videoModel) ?? getFalVideoModel(process.env.VIDEO_MODEL?.trim()) ?? getFalVideoModel(DEFAULT_FAL_MODEL_ID)!;
}

export function listSelectableVideoModels(): { id: string; label: string; note: string; experimental: boolean }[] {
  return FAL_VIDEO_MODELS.map((m) => ({ id: m.id, label: m.label, note: m.note, experimental: m.experimental === true }));
}

export function listVideoStyles(): { id: string; label: string }[] {
  return VIDEO_STYLES.map((s) => ({ id: s.id, label: s.label }));
}

export function isKnownVideoModel(id: string): boolean {
  return getFalVideoModel(id) !== null;
}
