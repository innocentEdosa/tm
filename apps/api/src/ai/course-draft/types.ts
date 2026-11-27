import { z } from "zod";
import { interactiveBlock } from "../../scorm/interactive-block-schema";
import { scenario } from "../../scorm/scenario-schema";
import { assessmentQuestionInput } from "../tools/assessment-schema";
import { DELIVERY_MODES, DURATION_UNITS, GENERATION_LIMITS, type DeliveryMode, type DurationUnit } from "../../courses/course-service";

/** The wizard's format pills, exactly as the web app sends them. "Blended" is no longer offered (it was
 * identical to Standard) but stays accepted so drafts saved with it still open. */
export const FORMAT_LABELS = ["Microlearning", "Standard e-learning", "Video-based course", "Interactive course", "Scenario-based course", "Blended"] as const;

/** What a lesson in the finished course actually is. Microlearning and Blended are *styles* of
 * written lesson (short vs. standard), not a separate content type. */
export type CourseKind = "article" | "video" | "interactive" | "scenario";

export function courseKindForFormat(format: (typeof FORMAT_LABELS)[number]): CourseKind {
  if (format === "Video-based course") return "video";
  if (format === "Interactive course") return "interactive";
  if (format === "Scenario-based course") return "scenario";
  return "article";
}

export const DURATION_LABELS = ["5 – 15 minutes", "15 – 30 minutes", "30 – 60 minutes", "1 – 2 hours", "2+ hours"] as const;

/** The wizard's duration pill, as a real course duration + a minutes range the outline is sized to. */
export const DURATION_PLANS: Record<(typeof DURATION_LABELS)[number], { value: number; unit: "minutes" | "hours"; minMinutes: number; maxMinutes: number }> = {
  "5 – 15 minutes": { value: 10, unit: "minutes", minMinutes: 5, maxMinutes: 15 },
  "15 – 30 minutes": { value: 25, unit: "minutes", minMinutes: 15, maxMinutes: 30 },
  "30 – 60 minutes": { value: 45, unit: "minutes", minMinutes: 30, maxMinutes: 60 },
  "1 – 2 hours": { value: 90, unit: "minutes", minMinutes: 60, maxMinutes: 120 },
  "2+ hours": { value: 3, unit: "hours", minMinutes: 120, maxMinutes: 240 },
};

export const briefSchema = z.object({
  topic: z.string().trim().min(1).max(1000),
  audience: z.string().trim().min(1).max(1000),
  objectives: z.string().trim().min(1).max(2000),
  duration: z.enum(DURATION_LABELS),
  format: z.enum(FORMAT_LABELS),
  assessments: z
    .object({
      mode: z.enum(["none", "module", "final"]),
      questionTypes: z.array(z.enum(["multiple_choice", "true_false", "scenario"])).max(3).default([]),
      questionCount: z.number().int().min(1).max(30).default(4),
      passingScorePercent: z.number().min(0).max(100).optional(),
      maxAttempts: z.number().int().min(1).max(50).optional(),
    })
    .default({ mode: "none", questionTypes: [], questionCount: 4 }),
  aiCreativity: z.array(z.string().max(200)).max(5).default([]),
  additionalInstructions: z.string().max(3000).default(""),
  tone: z.string().max(60).nullable().default(null),
  contentDensity: z.enum(["Light", "Moderate", "Detailed"]).default("Moderate"),
});
export type CourseBrief = z.infer<typeof briefSchema>;

/** One lesson in the outline the user edits. `kind: "assessment"` rows are quizzes the outline
 * adds from the brief's assessment settings (they get their questions generated from the lessons
 * before them); every other lesson takes the course's own kind. */
export interface OutlineLesson {
  key: string;
  title: string;
  description: string;
  kind: "content" | "assessment";
}
export interface OutlineModule {
  key: string;
  title: string;
  description: string;
  lessons: OutlineLesson[];
}
export interface CourseOutline {
  title: string;
  description: string;
  category: string;
  /** Course-information fields the manual Overview tab has. Optional only so a draft saved before they
   * existed still loads — `normalizeOutline` fills them in everywhere an outline is read. */
  subcategory?: string;
  deliveryMode?: DeliveryMode;
  duration?: { value: number; unit: DurationUnit };
  learningObjectives: string[];
  requirements: string[];
  modules: OutlineModule[];
}

function dropBlanks(items: string[]): string[] {
  return items.map((item) => item.trim()).filter((item) => item !== "");
}

/** What the user can send back when editing the outline — keys are optional so a newly added module
 * or lesson gets one assigned server-side. */
export const outlineEditSchema = z.object({
  title: z.string().trim().min(1).max(200),
  // Rich text from the Overview editor (HTML), so well over the plain-text length the AI writes.
  description: z.string().max(8000).default(""),
  category: z.string().trim().min(1).max(200),
  subcategory: z.string().trim().max(200).default(""),
  deliveryMode: z.enum(DELIVERY_MODES).default("self_paced"),
  duration: z.object({ value: z.number().positive().max(100000), unit: z.enum(DURATION_UNITS) }).optional(),
  // Both lists are optional, so a blank row (an "Add" the user hasn't typed into yet) is dropped, not an error.
  learningObjectives: z.array(z.string().max(300)).transform(dropBlanks).pipe(z.array(z.string()).max(GENERATION_LIMITS.maxLearningObjectives)).default([]),
  requirements: z.array(z.string().max(300)).transform(dropBlanks).pipe(z.array(z.string()).max(GENERATION_LIMITS.maxRequirements)).default([]),
  modules: z
    .array(
      z.object({
        key: z.string().max(100).optional(),
        title: z.string().trim().min(1).max(150),
        description: z.string().max(500).default(""),
        lessons: z
          .array(
            z.object({
              key: z.string().max(100).optional(),
              title: z.string().trim().min(1).max(150),
              description: z.string().max(500).default(""),
              kind: z.enum(["content", "assessment"]).default("content"),
            }),
          )
          .min(1, "Every module needs at least one lesson")
          .max(GENERATION_LIMITS.maxLessonsPerModule + 1),
      }),
    )
    .min(GENERATION_LIMITS.minModules)
    .max(GENERATION_LIMITS.maxModules),
});

/** The tool schema the model fills in to propose an outline (a subset of `outlineEditSchema` — the
 * model never picks keys, kinds, delivery mode or duration; the server owns those). */
export const outlineToolInput = z.object({
  title: z.string().max(200).describe("The course's title."),
  description: z.string().max(2000).describe("A short description (2-4 sentences) of what the course covers and who it is for."),
  category: z.string().max(200).describe("The course's category name, e.g. \"Compliance\" or \"Soft Skills\"."),
  learningObjectives: z.array(z.string().max(300)).max(GENERATION_LIMITS.maxLearningObjectives).describe("What a learner should be able to do after completing this course."),
  requirements: z
    .array(z.string().max(300))
    .max(GENERATION_LIMITS.maxRequirements)
    .describe("2-4 short, practical things a learner needs before starting: prior knowledge or skills (or \"No prior experience needed\" for a beginner audience), any access, tools or equipment, and the time to set aside. Only leave empty if the brief gives no basis for any."),
  modules: z
    .array(
      z.object({
        title: z.string().max(150),
        description: z.string().max(500).describe("One or two sentences on what this module covers."),
        lessons: z
          .array(
            z.object({
              title: z.string().max(150),
              description: z.string().max(500).describe("One sentence on what this lesson teaches — used later as the brief for writing it."),
            }),
          )
          .min(GENERATION_LIMITS.minLessonsPerModule)
          .max(GENERATION_LIMITS.maxLessonsPerModule),
      }),
    )
    .min(GENERATION_LIMITS.minModules)
    .max(GENERATION_LIMITS.maxModules),
});

/** A lesson's generated content. `kind` is the lesson's own content shape, not the course's —
 * assessment lessons are `assessment` in every course. */
export const lessonContentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("article"), body: z.string().trim().min(1).max(20000) }),
  z.object({ kind: z.literal("video"), script: z.string().trim().min(1).max(6000) }),
  z.object({ kind: z.literal("interactive"), body: z.string().trim().min(1).max(20000), blocks: z.array(interactiveBlock).max(6) }),
  z.object({ kind: z.literal("scenario"), body: z.string().trim().min(1).max(20000), scenario }),
  z.object({ kind: z.literal("assessment"), questions: z.array(assessmentQuestionInput).min(1).max(30) }),
]);
export type LessonContent = z.infer<typeof lessonContentSchema>;

export const DRAFT_STATUSES = ["outline_generating", "outline_ready", "content_generating", "content_ready", "creating", "completed", "failed"] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/** An outline with every course-information field present: older drafts and the model's own output
 * (which never picks these) get the same defaults the questionnaire implies. */
export function normalizeOutline(outline: CourseOutline, brief: CourseBrief): Required<Pick<CourseOutline, "subcategory" | "deliveryMode" | "duration">> & CourseOutline {
  const plan = DURATION_PLANS[brief.duration];
  return {
    ...outline,
    subcategory: outline.subcategory ?? "",
    deliveryMode: outline.deliveryMode ?? "self_paced",
    duration: outline.duration ?? { value: plan.value, unit: plan.unit },
  };
}

/** Total lessons across the outline (content + assessment). */
export function countOutlineLessons(outline: Pick<CourseOutline, "modules">): number {
  return outline.modules.reduce((sum, module) => sum + module.lessons.length, 0);
}
