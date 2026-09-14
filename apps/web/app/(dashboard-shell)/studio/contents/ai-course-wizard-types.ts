/**
 * Structured answers collected by the "AI-Assisted Generation" wizard (`ai-course-wizard-modal.tsx`).
 * The backend (`apps/api/src/ai/course-generation-routes.ts`) only accepts a free-text `prompt` today
 * — these answers are flattened into one via `buildPromptFromAnswers` (`ai-course-wizard-prompt.ts`)
 * until a follow-up backend task accepts this structure directly.
 */

export const DURATION_OPTIONS = ["5 – 15 minutes", "15 – 30 minutes", "30 – 60 minutes", "1 – 2 hours", "2+ hours"] as const;

export const FORMAT_OPTIONS = [
  "Microlearning",
  "Standard e-learning",
  "Video-based course",
  "Interactive course",
  "Scenario-based course",
  "Blended",
] as const;

export const ASSESSMENT_OPTIONS = ["No", "Knowledge checks after modules", "Final assessment"] as const;

export const QUESTION_TYPE_OPTIONS = ["Multiple choice", "True/False", "Fill in the blank", "Scenario-based questions"] as const;

export const QUESTION_COUNT_PRESETS = ["1 - 3", "4 - 7", "Custom"] as const;

export const ATTEMPTS_PRESETS = ["Unlimited", "Custom"] as const;

export const FEEDBACK_OPTIONS = ["Feedback after submission", "Feedback only for incorrect answers", "No feedback"] as const;

export const CERTIFICATION_OPTIONS = ["Certificate upon completion", "Certificate only after passing assessment", "No certificate"] as const;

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
  feedback: (typeof FEEDBACK_OPTIONS)[number];
  certification: (typeof CERTIFICATION_OPTIONS)[number];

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
    questionCountPreset: "1 - 3",
    questionCountCustom: "",
    passingScore: "",
    attemptsPreset: "Unlimited",
    attemptsCustom: "",
    feedback: "Feedback after submission",
    certification: "No certificate",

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
 * each individual field (`ai-course-wizard-modal.tsx`), not as one combined banner at the top of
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
