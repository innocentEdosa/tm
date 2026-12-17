/** Response shapes for the real course-authoring API (apps/api/src/courses, course-content,
 * attachments, progress) — mirrors each route's own response-row builder exactly, the same role
 * `mock-course-data.ts`'s types played for the mock store this replaces. */

export type DeliveryMode = "in_person" | "virtual" | "self_paced" | "blended";
export type DurationUnit = "minutes" | "hours" | "days";
export type CourseStatus = "draft" | "active" | "archived";
/** `archived` (Course Organization AI Phase 1, backend migration 0123) mirrors `CourseStatus`'s own
 * draft/active/archived pattern one level down — non-destructive, freely reversible, reachable from
 * (and back to) any other status. Today the only way a module/lesson actually reaches `archived` is
 * via the AI's `archive_course_module`/`archive_course_lesson` tools (no manual "Archive" action
 * exists in the course editor UI) — every UI that renders or mutates this value must still treat it
 * as a first-class state, not an unexpected one. */
export type ContentStatus = "draft" | "published" | "archived";
export type ContentItemType =
  | "video"
  | "article"
  | "live_class"
  | "test"
  | "assignment"
  | "external_import"
  | "interactive"
  | "scenario";

export interface CourseCategory {
  id: string;
  name: string;
}

export interface UserRef {
  id: string;
  fullName: string;
}

export interface Course {
  id: string;
  title: string;
  description: string | null;
  category: CourseCategory | null;
  deliveryMode: DeliveryMode;
  duration: { value: number; unit: DurationUnit };
  provider: string | null;
  cost: number | null;
  subcategory: string | null;
  learningObjectives: string[];
  requirements: string[];
  courseImageUrl: string | null;
  moduleCount: number;
  /** Course Marketplace Updates — true when this course was cloned from a platform-marketplace
   * course whose Super Admin source has since been edited past the version this clone reflects, and
   * the tenant hasn't already dismissed that specific version. Always false for a tenant-authored
   * course. */
  updateAvailable: boolean;
  /** Marketplace list only: tenants that adopted this course / have a request awaiting action. */
  tenantsUsing?: number;
  tenantsPending?: number;
  /** Course Assignment Deadlines — the *current caller's own* resolved dates for this course
   * (`YYYY-MM-DD`, or `null` if none applies to them), never course-level properties: a course has no
   * single date, only its assignments do (Course Settings' Assignment tab). `myStartsAt` is when the
   * caller's access begins; `myCompletionDeadline` is when the course is due for them. Each is
   * resolved server-side independently, as the earliest date among every assignment path that reaches
   * this caller (their department, their role, an individual assignment, or "Everyone"). */
  myStartsAt: string | null;
  myCompletionDeadline: string | null;
  status: CourseStatus;
  createdBy: UserRef | null;
  createdAt: string;
  updatedBy: UserRef | null;
  updatedAt: string;
}

/** Quiz & Assessment Module — mirrors `AssessmentQuestion`
 * (apps/api/src/course-content/content-item-payload-validation.ts) exactly. `id`/`points` are
 * populated server-side (`normalizeAssessmentQuestions`) on every save, so the frontend can treat
 * them as always-present for any question round-tripped through the API; only ever `undefined` for
 * a question object being freshly authored client-side and not yet saved. */
export type AssessmentQuestionType = "multiple_choice" | "true_false" | "scenario" | "fill_in_blank";

/** The literal token marking one blank inside a `fill_in_blank` question's `text` — each occurrence
 * is one blank, in left-to-right order, matched positionally against `correctAnswers`. */
export const FILL_IN_BLANK_TOKEN = "___";

export interface AssessmentQuestion {
  id?: string;
  type: AssessmentQuestionType;
  /** Defaults to `true` when absent. An optional (`false`) question left unanswered is excluded
   * entirely from scoring. */
  required?: boolean;
  /** For `fill_in_blank`, contains one `FILL_IN_BLANK_TOKEN` per blank, in order. */
  text: string;
  /** `multiple_choice`/`scenario`: the answer choices. `fill_in_blank`: the full word bank shown to
   * the learner (every `correctAnswers` entry plus any extra distractors), shuffled at play time. */
  choices?: string[];
  /** "Answer with image" — parallel to `choices` (same index). `multiple_choice`/`scenario` only. */
  choiceImageAttachmentIds?: (string | null)[];
  /** "Multiple answer" — accepts more than one correct choice, graded via `correctAnswers`. */
  allowMultipleAnswers?: boolean;
  /** Shuffles choice/word-bank order per learner. */
  randomizeChoices?: boolean;
  /** Admin-facing time estimate for this question, in minutes — informational only. */
  estimatedMinutes?: number;
  imageAttachmentId?: string;
  videoAttachmentId?: string;
  audioAttachmentId?: string;
  correctAnswer: string;
  /** The answer key for `allowMultipleAnswers` (a subset of `choices`, order-independent) and
   * `fill_in_blank` (one entry per blank, order matters) questions. */
  correctAnswers?: string[];
  explanation?: string;
  points?: number;
}

/** `type: "test"` only — see `QuizSettings` (content-item-payload-validation.ts). */
export interface QuizSettings {
  passingScorePercent?: number;
  timeLimitMinutes?: number;
  maxAttempts?: number;
  /** Result Screen — custom learner-facing messages shown after submit; either left unset falls back
   * to a built-in default. */
  resultMessages?: { passed?: string; failed?: string };
}

/** Mirrors the backend's `interactiveBlock` schema (`apps/api/src/scorm/interactive-block-schema.ts`)
 * — the six interactive elements a lesson can mix and match, shared by both AI generation and manual
 * authoring (`interactive-content-form.tsx`). Plain text only, matching the backend's own
 * DOM-rendered-never-innerHTML contract. */
export type InteractiveBlock =
  | { type: "reveal"; prompt: string; content: string }
  | { type: "matching"; instructions: string; pairs: { left: string; right: string }[] }
  | { type: "drag_drop"; instructions: string; items: { label: string; targetLabel: string }[] }
  | { type: "poll"; question: string; options: string[] }
  | { type: "knowledge_check"; question: string; options: string[]; correctOptionIndex: number; explanation?: string }
  | { type: "reflection"; prompt: string };

/** Mirrors the backend's `scenario` schema (`apps/api/src/scorm/scenario-schema.ts`) — a branching
 * decision tree, shared by both AI generation and manual authoring (`scenario-content-form.tsx`).
 * Plain text only, matching the backend's own DOM-rendered-never-innerHTML contract. */
export interface ScenarioOption {
  id: string;
  label: string;
  consequence: string;
  outcomeTier: "best" | "acceptable" | "poor";
  nextNodeId?: string;
}
export interface ScenarioNode {
  id: string;
  situation: string;
  options: ScenarioOption[];
}
export interface Scenario {
  startNodeId: string;
  nodes: ScenarioNode[];
  passingScorePercent?: number;
}

export interface ContentItemPayload {
  url?: string;
  body?: string;
  externalUrl?: string;
  scheduledAt?: string;
  sourceType?: string;
  /** Video Lesson Upload — an uploaded video (a durable `file_attachments.id`), the alternative to
   * `url` (an external video link) for `type: "video"` content items. Never a presigned URL. */
  videoAttachmentId?: string;
  /** `type: "video"` only — a real upload is in progress (or was abandoned) and no real content
   * exists yet. A valid DRAFT-only placeholder; the backend refuses to let a lesson in this state be
   * published (`course-service.ts`'s `updateLesson`). */
  uploadPending?: boolean;
  /** Interactive blocks for `type: "interactive"` content — see `body` above for the prose that goes
   * alongside them. */
  blocks?: InteractiveBlock[];
  /** Branching tree for `type: "scenario"` content — see `body` above for the intro prose. */
  scenario?: Scenario;
  /** `type: "test"` (and, unstructured/legacy, `"assignment"`) only. */
  questions?: AssessmentQuestion[];
  /** `type: "test"` only. */
  settings?: QuizSettings;
}

export interface ContentItem {
  id: string;
  type: ContentItemType;
  title: string;
  description: string | null;
  payload: ContentItemPayload;
  status: ContentStatus;
  /** Quiz & Assessment Module — optional link to a Business Objective; only ever set for `type: "test"`. */
  businessObjectiveId: string | null;
  createdBy: UserRef | null;
  createdAt: string;
  updatedBy: UserRef | null;
  updatedAt: string;
}

export interface CourseModule {
  id: string;
  title: string;
  description: string | null;
  status: ContentStatus;
  contentItems?: ContentItem[];
  createdBy: UserRef | null;
  createdAt: string;
  updatedBy: UserRef | null;
  updatedAt: string;
}

/** Where a new content item is being added — a specific module, or standalone (course-level, no
 * module). Mirrors the shape both the module-scoped and course-scoped content-item POST endpoints
 * expect. */
export type ContentItemTarget = { moduleId: string } | { courseId: string };

export interface Curriculum {
  modules: CourseModule[];
  standaloneContentItems: ContentItem[];
  outlineOrder: string[];
}

/** One entry in a course's top-level outline — a module or a standalone lesson, resolved from
 * `Curriculum.outlineOrder` against `modules`/`standaloneContentItems`. Mirrors the mock UI's own
 * `CourseOutlineEntry`. */
export type CourseOutlineEntry = { id: string; kind: "module"; module: CourseModule } | { id: string; kind: "lesson"; item: ContentItem };

export function buildCourseOutline(curriculum: Curriculum): CourseOutlineEntry[] {
  const modulesById = new Map(curriculum.modules.map((m) => [m.id, m]));
  const itemsById = new Map(curriculum.standaloneContentItems.map((c) => [c.id, c]));
  const entries: CourseOutlineEntry[] = [];
  for (const id of curriculum.outlineOrder) {
    const mod = modulesById.get(id);
    if (mod) {
      entries.push({ id, kind: "module", module: mod });
      continue;
    }
    const item = itemsById.get(id);
    if (item) entries.push({ id, kind: "lesson", item });
  }
  return entries;
}

/** Flattens a curriculum's modules + standalone lessons into one ordered `ContentItem[]` — the same
 * real display/playback order `buildCourseOutline` produces, just with each module's own children
 * expanded inline instead of left nested. Shared by the My Courses card (progress %, "next lesson")
 * and the course player (curriculum sidebar, prev/next navigation) — anywhere that needs a single
 * flat sequence of every content item a learner will encounter. */
export function flattenCourseOutline(curriculum: Curriculum): ContentItem[] {
  const outline = buildCourseOutline(curriculum);
  const items: ContentItem[] = [];
  for (const entry of outline) {
    if (entry.kind === "lesson") {
      items.push(entry.item);
    } else {
      items.push(...(entry.module.contentItems ?? []));
    }
  }
  return items;
}

/** One section of the Standard Course Preview's curriculum accordion (`CoursePreviewLayout`,
 * app/_shared/course-preview) — a module (`title` set) or a standalone lesson (`title: null`,
 * rendered as a single flat row with no accordion header). Structurally identical to that
 * component's own `CoursePreviewSection` prop type, kept separate so this pure transform stays a
 * `lib` concern testable without any component-rendering harness. */
export interface CoursePreviewSection {
  id: string;
  title: string | null;
  contentItems: { id: string; type: string; title: string }[];
}

/** Maps a course's real curriculum into the shape the Standard Course Preview renders — the same
 * `outlineOrder` (module vs. standalone lesson, in display order) `buildCourseOutline` already
 * resolves, just projected into `CoursePreviewSection[]` instead of `CourseOutlineEntry[]`. */
export function buildCoursePreviewSections(curriculum: Curriculum): CoursePreviewSection[] {
  return buildCourseOutline(curriculum).map((entry) =>
    entry.kind === "module"
      ? {
          id: entry.id,
          title: entry.module.title,
          contentItems: (entry.module.contentItems ?? []).map((item) => ({ id: item.id, type: item.type, title: item.title })),
        }
      : { id: entry.id, title: null, contentItems: [{ id: entry.item.id, type: entry.item.type, title: entry.item.title }] },
  );
}

export interface Attachment {
  id: string;
  kind: "file" | "link";
  fileName: string;
  contentType: string | null;
  sizeBytes: number | null;
  url: string | null;
  status: "pending" | "ready";
  createdBy: UserRef | null;
  createdAt: string;
}

/** `GET /tenant/files`'s response row (Course Creation File Manager / course-image picker) — every
 * tenant file, deduped by underlying storage object, each carrying a presigned `thumbnailUrl` when
 * it's an image (null otherwise, e.g. a PDF lesson resource). */
export interface TenantFile extends Attachment {
  thumbnailUrl: string | null;
}

/** `POST .../video/upload`'s response — which strategy the server chose (purely a function of file
 * size, `apps/api/src/storage/multipart-config.ts`) and exactly what that strategy needs next. The
 * client branches on `strategy` once, in `uploadVideoFile()`; nothing else in the UI needs to know
 * which one is in play. */
export type VideoUploadStart =
  | { id: string; strategy: "single"; uploadUrl: string }
  | { id: string; strategy: "multipart"; partSize: number; partCount: number };

export interface CourseAuthor {
  id: string;
  name: string;
  email: string;
  roleOrDescription: string | null;
  profileImageUrl: string | null;
  addedBy: UserRef | null;
  createdAt: string;
}

export interface CourseLearnerProgressRow {
  learner: { id: string; fullName: string; email: string };
  contentItemId: string;
  status: "not_started" | "in_progress" | "completed" | "failed";
  totalTimeSeconds: number;
  enteredAt: string | null;
  exitedAt: string | null;
  updatedAt: string | null;
}

/** A course-level "learner + overall progress" row, aggregated client-side from
 * `CourseLearnerProgressRow[]` — spec 026 deliberately has no server-side course-level rollup. */
export interface CourseLearnerSummary {
  id: string;
  name: string;
  email: string;
  progressPercent: number;
  enrolledAt: string;
}

export function aggregateLearnerProgress(rows: CourseLearnerProgressRow[], totalContentItems: number): CourseLearnerSummary[] {
  const byLearner = new Map<string, { name: string; email: string; completed: number; enteredAts: string[] }>();
  for (const row of rows) {
    const entry = byLearner.get(row.learner.id) ?? { name: row.learner.fullName, email: row.learner.email, completed: 0, enteredAts: [] };
    if (row.status === "completed") entry.completed += 1;
    if (row.enteredAt) entry.enteredAts.push(row.enteredAt);
    byLearner.set(row.learner.id, entry);
  }
  return Array.from(byLearner.entries()).map(([id, entry]) => ({
    id,
    name: entry.name,
    email: entry.email,
    progressPercent: totalContentItems > 0 ? Math.round((entry.completed / totalContentItems) * 100) : 0,
    enrolledAt: entry.enteredAts.sort()[0] ?? "",
  }));
}

export interface CourseReviewResponse {
  text: string;
  authorName: string | null;
  publishedAt: string | null;
}

export interface CourseReview {
  id: string;
  learnerName: string;
  learnerEmail: string;
  rating: number;
  reviewText: string | null;
  status: "published" | "updated";
  flagged: boolean;
  response: CourseReviewResponse | null;
  createdAt: string;
}
