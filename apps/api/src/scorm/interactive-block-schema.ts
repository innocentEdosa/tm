import { z } from "zod";

/**
 * The six hands-on interactive block shapes a lesson can mix and match — shared by AI generation
 * (`ai/tools/courses.ts`'s `interactiveBlocks` field, which validates the AI's own tool call) and
 * the native `interactive` content type's learner-facing player, so both entry points agree on one
 * shape. Manual authoring (`interactive-content-form.tsx`) autosaves this same shape into
 * `content_items.payload.blocks`, validated loosely/structurally at that layer
 * (`content-item-payload-validation.ts`) rather than against this schema's own strict min/max rules,
 * which stay reserved for AI-generation-quality gating.
 *
 * Deliberately **plain text only** (unlike article `body`'s limited-HTML) — every field here is
 * rendered via real DOM/React, never `dangerouslySetInnerHTML`, in the native player, so there's no
 * HTML-tag vocabulary to constrain or sanitize in the first place. Knowledge checks are deliberately
 * ungraded (this feature's own scoping decision) — `correctOptionIndex` only drives local,
 * in-browser right/wrong feedback, never a scored/tracked progress write.
 */
export const interactiveBlock = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reveal"),
    prompt: z.string().max(200).describe("The short prompt/question shown before the learner reveals the answer, e.g. \"What should you do first?\""),
    content: z.string().max(600).describe("Plain text revealed when the learner clicks — no HTML."),
  }),
  z.object({
    type: z.literal("matching"),
    instructions: z.string().max(200).describe("Plain text instructions for the matching exercise."),
    pairs: z.array(z.object({ left: z.string().max(100), right: z.string().max(200) })).min(3).max(6).describe("3-6 term/definition (or similar) pairs to match, plain text."),
  }),
  z.object({
    type: z.literal("drag_drop"),
    instructions: z.string().max(200).describe("Plain text instructions for the drag-and-drop exercise."),
    items: z.array(z.object({ label: z.string().max(100), targetLabel: z.string().max(100) })).min(3).max(6).describe("3-6 draggable items, each with the target/category label it belongs in."),
  }),
  z.object({
    type: z.literal("poll"),
    question: z.string().max(200),
    options: z.array(z.string().max(150)).min(2).max(5).describe("2-5 answer options — an ungraded opinion poll, no correct answer."),
  }),
  z.object({
    type: z.literal("knowledge_check"),
    question: z.string().max(300),
    options: z.array(z.string().max(200)).min(2).max(5),
    correctOptionIndex: z.number().int().min(0).describe("Index into options — drives local right/wrong feedback only, never scored or tracked."),
    explanation: z.string().max(300).optional().describe("Shown after answering, regardless of whether the learner got it right."),
  }),
  z.object({
    type: z.literal("reflection"),
    prompt: z.string().max(300).describe("An open-ended prompt the learner writes about — never submitted or persisted anywhere."),
  }),
]);

export type InteractiveBlock = z.infer<typeof interactiveBlock>;
