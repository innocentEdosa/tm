import { z } from "zod";

/**
 * One question in an AI-generated (or AI-modified) assessment — shared by every AI entry point that
 * produces a question set: the course-scoped `generate_assessment`/`update_assessment` tools
 * (`ai/tools/courses.ts`), the courseless `generate_standalone_assessment` tool below it in that same
 * file, and `ai/assessment-generation-routes.ts`'s one-shot standalone-assessment HTTP route. Kept as
 * one definition rather than several near-identical copies drifting apart — the same "shared, not
 * duplicated" reasoning as `packages/ui`'s `ContentTypeCard` extraction.
 */
export const assessmentQuestionInput = z.object({
  type: z.enum(["multiple_choice", "true_false", "scenario"]),
  text: z.string().max(1000).describe("The question itself. For a scenario question, include the situational context here."),
  choices: z.array(z.string().max(300)).max(6).optional().describe("Required (at least 2) for multiple_choice/scenario; omit for true_false."),
  correctAnswer: z.string().max(300).describe("Must exactly match one entry in choices (for multiple_choice/scenario), or be exactly \"true\"/\"false\" (for true_false)."),
  explanation: z.string().max(500).optional().describe("Why this is the correct answer — shown to a learner after answering, if the course player supports it."),
});
