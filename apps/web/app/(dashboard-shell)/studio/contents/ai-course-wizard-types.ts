import type { DraftBrief } from "@/lib/ai-course-drafts";

/**
 * Structured answers collected by the AI course questionnaire (`create/ai/ai-questionnaire-client.tsx`).
 * They are sent to the API as a structured brief (`buildBriefFromAnswers`), not flattened into a
 * prompt, so every option below has a real effect on what gets generated.
 */

export const DURATION_OPTIONS = ["5 – 15 minutes", "15 – 30 minutes", "30 – 60 minutes", "1 – 2 hours", "2+ hours"] as const;

export const FORMAT_OPTIONS = [
  "Microlearning",
  "Standard e-learning",
  "Video-based course",
  "Interactive course",
  "Scenario-based course",
] as const;

export const ASSESSMENT_OPTIONS = ["No", "Knowledge checks after modules", "Final assessment"] as const;

export const QUESTION_TYPE_OPTIONS = ["Multiple choice", "True/False", "Scenario-based questions"] as const;

export const QUESTION_COUNT_PRESETS = ["3", "5", "10", "Custom"] as const;

export const ATTEMPTS_PRESETS = ["Unlimited", "Custom"] as const;

export const AI_CREATIVITY_OPTIONS = ["Restrict AI to only supplied materials", "AI should use storytelling to introduce concepts"] as const;

export const TONE_OPTIONS = ["Professional", "Conversational", "Formal", "Friendly", "Inspirational", "Serious", "Energetic", "Technical", "Storytelling"] as const;

export const DENSITY_OPTIONS = ["Light", "Moderate", "Detailed"] as const;

export interface AiCourseWizardAnswers {
  // Step 1 — Essentials
  topic: string;
  audience: string;
  objectives: string;
  duration: (typeof DURATION_OPTIONS)[number] | null;

  // Step 2 — Experience Design
  format: (typeof FORMAT_OPTIONS)[number] | null;
  assessments: (typeof ASSESSMENT_OPTIONS)[number];
  questionTypes: string[];
  questionCountPreset: (typeof QUESTION_COUNT_PRESETS)[number];
  questionCountCustom: string;
  passingScore: string;
  attemptsPreset: (typeof ATTEMPTS_PRESETS)[number];
  attemptsCustom: string;

  // Step 3 — Advanced Controls
  aiCreativity: string[];
  /** Free text for anything not covered by `aiCreativity`'s own fixed options — surfaced as its own
   * "Additional instructions" field right below them. */
  additionalInstructions: string;
  tone: (typeof TONE_OPTIONS)[number] | null;
  contentDensity: (typeof DENSITY_OPTIONS)[number];
}

export function createDefaultAnswers(): AiCourseWizardAnswers {
  return {
    topic: "",
    audience: "",
    objectives: "",
    duration: null,

    format: null,
    assessments: "No",
    questionTypes: [],
    questionCountPreset: "5",
    questionCountCustom: "",
    passingScore: "",
    attemptsPreset: "Unlimited",
    attemptsCustom: "",

    aiCreativity: [],
    additionalInstructions: "",
    tone: null,
    contentDensity: "Moderate",
  };
}

export interface EssentialsFieldErrors {
  topic?: string;
  audience?: string;
  objectives?: string;
  duration?: string;
}

/** Per-field messages for whichever of Step 1's required fields are still blank — rendered under
 * each individual field (`ai-course-wizard-steps.tsx`), not as one combined banner at the top of
 * the step. */
export function getEssentialsErrors(answers: AiCourseWizardAnswers): EssentialsFieldErrors {
  const errors: EssentialsFieldErrors = {};
  if (!answers.topic.trim()) errors.topic = "Tell us what the course is about.";
  if (!answers.audience.trim()) errors.audience = "Tell us who this course is for.";
  if (!answers.objectives.trim()) errors.objectives = "Tell us what learners should be able to do after the course.";
  if (!answers.duration) errors.duration = "Choose a target duration.";
  return errors;
}

export function essentialsComplete(answers: AiCourseWizardAnswers): boolean {
  return Object.keys(getEssentialsErrors(answers)).length === 0;
}

export interface ExperienceDesignFieldErrors {
  format?: string;
}

/** Same per-field-message shape as `getEssentialsErrors`, for Step 2's one required field. */
export function getExperienceDesignErrors(answers: AiCourseWizardAnswers): ExperienceDesignFieldErrors {
  const errors: ExperienceDesignFieldErrors = {};
  if (!answers.format) errors.format = "Choose a course format.";
  return errors;
}

export function experienceDesignComplete(answers: AiCourseWizardAnswers): boolean {
  return Object.keys(getExperienceDesignErrors(answers)).length === 0;
}

/** Gates the final "Generate course" action — every step's required fields, not just the current one,
 * since an admin can reach step 3 via "Back" navigation after clearing an earlier required field. */
export function canGenerate(answers: AiCourseWizardAnswers): boolean {
  return essentialsComplete(answers) && experienceDesignComplete(answers);
}

const QUESTION_TYPE_VALUES: Record<string, "multiple_choice" | "true_false" | "scenario"> = {
  "Multiple choice": "multiple_choice",
  "True/False": "true_false",
  "Scenario-based questions": "scenario",
};

/** The questionnaire's answers as the API's brief — assessment pills become real quiz settings. */
export function buildBriefFromAnswers(answers: AiCourseWizardAnswers): DraftBrief {
  const mode = answers.assessments === "No" ? "none" : answers.assessments === "Final assessment" ? "final" : "module";
  const count = Number(answers.questionCountPreset === "Custom" ? answers.questionCountCustom : answers.questionCountPreset);
  const passing = answers.passingScore.trim() === "" ? undefined : Number(answers.passingScore);
  const attempts = answers.attemptsPreset === "Custom" && answers.attemptsCustom.trim() !== "" ? Number(answers.attemptsCustom) : undefined;
  const types = answers.questionTypes.map((t) => QUESTION_TYPE_VALUES[t]).filter((t): t is "multiple_choice" | "true_false" | "scenario" => Boolean(t));
  return {
    topic: answers.topic.trim(),
    audience: answers.audience.trim(),
    objectives: answers.objectives.trim(),
    duration: answers.duration ?? DURATION_OPTIONS[0],
    format: answers.format ?? "Standard e-learning",
    assessments: {
      mode,
      questionTypes: types,
      questionCount: Number.isFinite(count) && count >= 1 ? Math.min(30, Math.round(count)) : 5,
      passingScorePercent: passing !== undefined && Number.isFinite(passing) ? Math.min(100, Math.max(0, passing)) : undefined,
      maxAttempts: attempts !== undefined && Number.isFinite(attempts) && attempts >= 1 ? Math.round(attempts) : undefined,
    },
    aiCreativity: answers.aiCreativity,
    additionalInstructions: answers.additionalInstructions.trim(),
    tone: answers.tone,
    contentDensity: answers.contentDensity,
  };
}
