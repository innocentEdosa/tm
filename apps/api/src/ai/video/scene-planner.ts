import { z } from "zod";
import type { Pool } from "pg";
import { invokeAi } from "../provider/invoke-ai";
import { zodToJsonSchema } from "../provider/zod-to-json-schema";
import { fallbackVisualPrompt, type ScenePlan } from "./fal-pipeline";

/**
 * Art direction for a lesson: given the narration already split into scenes, asks the AI for what each
 * scene should SHOW. The AI never touches the narration — it only writes visual prompts — so the
 * approved script is what gets spoken, word for word. Any failure (AI off, quota, bad output) degrades
 * to a plain prompt derived from the narration, so planning can never block a lesson.
 */
const TOOL_NAME = "plan_video_scenes";

const planSchema = z.object({
  scenes: z.array(z.object({ index: z.number().int().min(1), visualPrompt: z.string().min(5).max(600) })).min(1),
});

const SYSTEM = `You are the art director of a narrated educational explainer video made of illustrated, animated scenes.
You will receive the narration split into numbered scenes. For EACH scene write one visual prompt: a single clear illustrated scene that helps a learner picture what is being said — concrete subjects, setting, composition, and one gentle motion (e.g. "slow push-in", "papers drifting", "character nods").
Rules:
- Describe only what is visible. Never ask for on-screen text, captions, labels, numbers, logos or UI screenshots; image models render those badly.
- Do not show a person speaking to camera or a presenter/avatar. Show the subject matter: people in situations, objects, places, diagrams-as-pictures, metaphors.
- Keep recurring characters and settings consistent: describe a recurring character the same way every time (age, clothing, hair).
- Do not depict real, named people or brands.
- One scene per numbered narration segment, same order, 1-3 sentences each. Do not mention the art style; it is added separately.
Always respond by calling ${TOOL_NAME}.`;

export function makeScenePlanner(params: { pool: Pool; tenantId: string; userId: string; workflowId: string }): (segments: string[]) => Promise<ScenePlan> {
  return async (segments) => {
    const fallback = { visualPrompts: segments.map(fallbackVisualPrompt) };
    try {
      const result = await invokeAi(
        {
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: segments.map((s, i) => `Scene ${i + 1} narration:\n${s}`).join("\n\n") },
          ],
          tools: [{ name: TOOL_NAME, description: "Return a visual prompt for every narration scene.", inputSchema: zodToJsonSchema(planSchema) }],
          maxTokens: Math.min(8000, 400 + segments.length * 220),
        },
        { tenantId: params.tenantId, userId: params.userId, feature: "video_scene_planning", workflowId: params.workflowId, pool: params.pool },
        { timeoutMs: 60_000 },
      );
      const call = result.toolCalls.find((c) => c.name === TOOL_NAME);
      const parsed = planSchema.safeParse(call?.arguments);
      if (!parsed.success) return fallback;
      const byIndex = new Map(parsed.data.scenes.map((s) => [s.index, s.visualPrompt]));
      return { visualPrompts: segments.map((text, i) => byIndex.get(i + 1) ?? fallbackVisualPrompt(text)) };
    } catch {
      return fallback;
    }
  };
}
