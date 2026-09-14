import { z } from "zod";

/**
 * AI Scenario-Based Course Generation — a real branching decision tree for one lesson. Shared by AI
 * generation (`ai/tools/courses.ts`'s `generateLessonInput.scenario`, which validates the AI's own
 * tool call) and the native `scenario` content type's learner-facing player (which only needs the
 * data shape, imported as a type). Bounded to a small tree (2-7 nodes, 2-3 options each) so it's
 * generatable coherently in one AI response and stays a real branching scenario rather than a maze —
 * same proportionate-cap precedent `interactive-block-schema.ts`'s `interactiveBlock` array cap set.
 * Manual authoring (`scenario-content-form.tsx`) autosaves this same shape into
 * `content_items.payload.scenario`, validated loosely/structurally at that layer
 * (`content-item-payload-validation.ts`) rather than against this schema's own strict cross-field
 * `.superRefine()` rules below, which stay reserved for AI-generation-quality gating.
 *
 * Deliberately **plain text only** (unlike article `body`'s limited-HTML) — every field is rendered
 * via real DOM/React, never `dangerouslySetInnerHTML`, in the native player.
 *
 * Graded (unlike `interactiveBlock`'s deliberately-ungraded knowledge checks — this feature's own
 * scoping decision): each option's `outcomeTier` drives a real score, computed client-side over
 * whichever path the learner actually walked and reported through the generic
 * `PUT /tenant/content-items/:contentItemId/progress` route (`scoreRaw`/`scoreMin`/`scoreMax`).
 */
export const scenarioOption = z.object({
  id: z.string().max(40).describe("Stable short id for this option, unique within its node, e.g. \"a\"/\"escalate\" — referenced by other nodes' nextNodeId and reported as the SCORM interaction's student_response."),
  label: z.string().max(150).describe("The choice text the learner picks between, e.g. \"Escalate to your manager immediately\"."),
  consequence: z.string().max(400).describe("Plain text shown immediately after picking this option — what happens as a direct result of this specific choice."),
  outcomeTier: z.enum(["best", "acceptable", "poor"]).describe("How good this choice is in context — drives scoring. Every node should have exactly one clearly \"best\" option; avoid making every option equally good."),
  nextNodeId: z.string().max(40).optional().describe("The id of the node this option leads to, if the scenario continues from here. Omit to end the scenario at this option — a real, distinct ending with its own consequence text, not a generic \"the end\"."),
});

export const scenarioNode = z.object({
  id: z.string().max(40).describe("Stable short id for this node, unique within the scenario — referenced by startNodeId and by other nodes' option nextNodeId."),
  situation: z.string().max(600).describe("The narrative/situation text shown at this step — plain text, no HTML."),
  options: z.array(scenarioOption).min(2).max(3).describe("2-3 choices the learner picks between at this step."),
});

export const scenario = z
  .object({
    startNodeId: z.string().max(40).describe("The id of the node the scenario opens on."),
    nodes: z
      .array(scenarioNode)
      .min(2)
      .max(7)
      .describe(
        "Every node reachable in this scenario's branching tree, 2-7 total. Build REAL branching: different choices should lead toward meaningfully different subsequent situations or distinct endings, not everything converging back to one path immediately. Multiple options (even across different nodes) MAY point to the same nextNodeId to keep the tree bounded, but at least one node besides the start must be reachable only through a specific earlier choice.",
      ),
    passingScorePercent: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Minimum percent of best/acceptable-weighted choices to mark this scenario \"passed\" rather than \"failed\" once the learner finishes. Omit to use the default (70)."),
  })
  .superRefine((data, ctx) => {
    const ids = new Set(data.nodes.map((n) => n.id));
    if (ids.size !== data.nodes.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "scenario.nodes ids must be unique", path: ["nodes"] });
    }
    if (!ids.has(data.startNodeId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "scenario.startNodeId must reference a real node id", path: ["startNodeId"] });
    }
    data.nodes.forEach((node, nodeIndex) => {
      const optionIds = new Set<string>();
      node.options.forEach((option, optionIndex) => {
        if (optionIds.has(option.id)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate option id "${option.id}" within node "${node.id}"`, path: ["nodes", nodeIndex, "options", optionIndex, "id"] });
        }
        optionIds.add(option.id);
        if (option.nextNodeId && !ids.has(option.nextNodeId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Option "${option.id}" in node "${node.id}" references unknown nextNodeId "${option.nextNodeId}"`,
            path: ["nodes", nodeIndex, "options", optionIndex, "nextNodeId"],
          });
        }
      });
      if (!node.options.some((o) => o.outcomeTier === "best")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Node "${node.id}" must have at least one "best" option`, path: ["nodes", nodeIndex, "options"] });
      }
    });
  });

export type ScenarioOption = z.infer<typeof scenarioOption>;
export type ScenarioNode = z.infer<typeof scenarioNode>;
export type Scenario = z.infer<typeof scenario>;
