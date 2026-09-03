import type { AssessmentQuestionType } from "./course-api-types";

/**
 * Shared by every place that shows an assessment question's type to an admin — the manual question
 * editor's own type picker (`quiz-question-editor.tsx`) and the "Generate from document" AI modal's
 * preferred-question-types chips (`create-assessment-menu.tsx`) — so the label strings stay in sync
 * in one place instead of drifting across two hand-typed copies.
 */
export const QUESTION_TYPE_LABELS: Record<AssessmentQuestionType, string> = {
  multiple_choice: "Multiple choice",
  true_false: "True or false",
  scenario: "Scenario-based",
  fill_in_blank: "Fill in the Blank",
};

/**
 * The subset of `AssessmentQuestionType` the AI can actually generate — mirrors the backend's own
 * `assessmentQuestionInput` Zod schema (`apps/api/src/ai/tools/assessment-schema.ts`), which has no
 * `fill_in_blank` case. Used to render the "Generate from document" modal's preferred-type chips —
 * offering a type the AI can never produce would just be a dead end for the admin.
 */
export const AI_GENERATABLE_QUESTION_TYPES: AssessmentQuestionType[] = ["multiple_choice", "true_false", "scenario"];
