export type ContentItemType =
  | "video"
  | "article"
  | "live_class"
  | "test"
  | "assignment"
  | "external_import"
  | "interactive"
  | "scenario";

/**
 * AI Lesson Content & Assessment Generation phase — a real, structured shape for `test`/`assignment`
 * questions, living in the SAME `content_items.payload` jsonb column that already existed (no
 * database migration; validated here in the application layer, the exact same "payload shape
 * depends on a type value looked up elsewhere" precedent this file's own module doc comment already
 * documents for `video`/`article`/`live_class`/`external_import`).
 *
 * Audited before adding this: `test`/`assignment` previously had NO question/answer model
 * whatsoever — the existing manual course editor (`test-assignment-form.tsx`) is an explicit
 * "placeholder-shell," always saving `payload: {}`, with real content meant to be attached as a
 * File Attachment (an unstructured document) instead. That remains fully supported — `{}` is still
 * completely valid below, unchanged. `questions` is purely additive: only validated when present,
 * so no existing test/assignment content item is invalidated by this change. The existing manual
 * editor does not yet render or let a human edit `payload.questions` — an AI-ahead-of-manual-UI gap,
 * documented rather than silently left unmentioned, matching this project's own precedent for the
 * same situation with `archived` status in an earlier phase.
 */
export type AssessmentQuestionType = "multiple_choice" | "true_false" | "scenario" | "fill_in_blank";

/** The literal token marking one blank inside a `fill_in_blank` question's `text` — each occurrence
 * is one blank, in left-to-right order, matched positionally against `correctAnswers`. */
export const FILL_IN_BLANK_TOKEN = "___";

export interface AssessmentQuestion {
  /** Quiz & Assessment Module — a stable identifier a `quiz_attempts` response can reference across
   * question reordering (`position` in the array is never itself the identity). Optional only for
   * backward compatibility with the AI-authoring-era rows that predate this field (see
   * `assignQuestionIds` below, which backfills one at every write so it's never actually missing for
   * new/edited content); genuinely absent only on an old, never-touched-since row. */
  id?: string;
  type: AssessmentQuestionType;
  /** Defaults to `true` when absent (every pre-existing question). An optional (`false`) question left
   * unanswered is excluded entirely from scoring (not counted against the learner) — see
   * `quiz-scoring.ts`. */
  required?: boolean;
  /** For `fill_in_blank`, contains one `FILL_IN_BLANK_TOKEN` per blank, in order. */
  text: string;
  /** Required (min 2) for `multiple_choice`/`scenario` — the answer choices. For `fill_in_blank`, the
   * full word bank shown to the learner (every `correctAnswers` entry plus any extra distractors) —
   * shuffled at play time, never in stored/authored order. Not used for `true_false`. */
  choices?: string[];
  /** "Answer with image" — parallel to `choices` (same index), an optional per-choice image. `null`/
   * absent entries mean that choice has no image. `multiple_choice`/`scenario` only. */
  choiceImageAttachmentIds?: (string | null)[];
  /** "Multiple answer" — lets a `multiple_choice`/`scenario` question accept more than one correct
   * choice, graded via `correctAnswers` (a set, order-independent) instead of `correctAnswer`. */
  allowMultipleAnswers?: boolean;
  /** Shuffles `choices`' (or, for `fill_in_blank`, the word bank's) order for each learner, rather
   * than always showing the authored order. */
  randomizeChoices?: boolean;
  /** Admin-facing time estimate for this question, in minutes — informational only, never enforced
   * as a hard per-question timer (the quiz-level `QuizSettings.timeLimitMinutes` already covers the
   * one real deadline). */
  estimatedMinutes?: number;
  /** An image shown alongside the question text. */
  imageAttachmentId?: string;
  /** A short video shown alongside the question text. */
  videoAttachmentId?: string;
  /** A short audio clip attached to the question. */
  audioAttachmentId?: string;
  /** For `multiple_choice`/`scenario` without `allowMultipleAnswers`: must exactly match one entry in
   * `choices` (the actual answer text, not an index — simpler for a human reviewing the proposal to
   * verify at a glance, and avoids an off-by-one/0-vs-1-indexed ambiguity a generated index could
   * introduce). For `true_false`: must be exactly `"true"` or `"false"`. Always required (even when
   * `correctAnswers` is the field actually used for grading) so every existing reader of this
   * long-standing field keeps working unchanged — for `allowMultipleAnswers`/`fill_in_blank`
   * questions it's derived from `correctAnswers` purely for display, and ignored by scoring. */
  correctAnswer: string;
  /** The actual answer key for `allowMultipleAnswers` questions (a subset of `choices`, order-
   * independent) and for `fill_in_blank` questions (one entry per blank, in `text` order — order
   * DOES matter here). Unused otherwise. */
  correctAnswers?: string[];
  explanation?: string;
  /** Quiz & Assessment Module — point value this question contributes to the quiz's total; defaults
   * to 1 when absent (every pre-existing question, and any question a caller doesn't bother setting
   * a value for) so scoring never has to special-case a missing value. */
  points?: number;
}

/** Quiz & Assessment Module — `payload.settings` for `type: "test"` items only (never `assignment`,
 * which stays the unstructured placeholder it always was). Every field optional and independently
 * meaningful when absent: no passing score means the attempt is always `completed` (never `failed`)
 * regardless of percentage; no time limit means untimed; no max attempts means unlimited retakes.
 * Deliberately no `shuffleQuestions` — grading keys off `questionId`, not array position, so shuffling
 * would be safe to add later, but nothing in this feature's scope asked for it. */
export interface QuizSettings {
  passingScorePercent?: number;
  timeLimitMinutes?: number;
  maxAttempts?: number;
  /** Result Screen — custom learner-facing messages shown after submit. Either field left unset falls
   * back to a built-in default (`quiz-player.tsx`'s own copy) — an admin never has to fill these in
   * for a quiz to have a sensible result screen. */
  resultMessages?: { passed?: string; failed?: string };
}

const RESULT_MESSAGE_MAX_LENGTH = 500;

function validateQuizSettings(settings: unknown): string | null {
  if (settings === undefined || settings === null) return null;
  if (typeof settings !== "object" || Array.isArray(settings)) {
    return "payload.settings must be an object";
  }
  const s = settings as Partial<QuizSettings>;
  if (s.passingScorePercent !== undefined) {
    if (typeof s.passingScorePercent !== "number" || !Number.isFinite(s.passingScorePercent) || s.passingScorePercent < 0 || s.passingScorePercent > 100) {
      return "settings.passingScorePercent must be a number between 0 and 100";
    }
  }
  if (s.timeLimitMinutes !== undefined) {
    if (typeof s.timeLimitMinutes !== "number" || !Number.isInteger(s.timeLimitMinutes) || s.timeLimitMinutes < 1) {
      return "settings.timeLimitMinutes must be a positive integer";
    }
  }
  if (s.maxAttempts !== undefined) {
    if (typeof s.maxAttempts !== "number" || !Number.isInteger(s.maxAttempts) || s.maxAttempts < 1) {
      return "settings.maxAttempts must be a positive integer";
    }
  }
  if (s.resultMessages !== undefined) {
    if (typeof s.resultMessages !== "object" || s.resultMessages === null || Array.isArray(s.resultMessages)) {
      return "settings.resultMessages must be an object";
    }
    const { passed, failed } = s.resultMessages;
    if (passed !== undefined && (typeof passed !== "string" || passed.length > RESULT_MESSAGE_MAX_LENGTH)) {
      return `settings.resultMessages.passed must be a string of at most ${RESULT_MESSAGE_MAX_LENGTH} characters`;
    }
    if (failed !== undefined && (typeof failed !== "string" || failed.length > RESULT_MESSAGE_MAX_LENGTH)) {
      return `settings.resultMessages.failed must be a string of at most ${RESULT_MESSAGE_MAX_LENGTH} characters`;
    }
  }
  return null;
}

/** Assigns a stable `id` to every question missing one (new questions, or old rows written before
 * this field existed) — called by `CourseService.createLesson`/`updateLesson` on every write to
 * `test`/`assignment` payloads so a caller never has to generate ids client-side, and so `id` is
 * effectively always present by the time anything reads it back. Existing ids are left untouched;
 * `points` is likewise defaulted to 1 when absent, for the same "never missing by the time scoring
 * reads it" reason. Pure function, no randomness leakage beyond `randomUUID` itself, so re-running it
 * on an already-normalized array is a no-op. */
export function normalizeAssessmentQuestions(questions: unknown, randomUUID: () => string): unknown {
  if (!Array.isArray(questions)) return questions;
  return questions.map((q) => {
    if (!q || typeof q !== "object") return q;
    const question = q as Partial<AssessmentQuestion>;
    return {
      ...question,
      id: typeof question.id === "string" && question.id.trim() ? question.id : randomUUID(),
      points: typeof question.points === "number" && Number.isFinite(question.points) && question.points > 0 ? question.points : 1,
    };
  });
}

/** Structural validation only (shape, required fields, `correctAnswer` actually references a real
 * choice) — never a judgment on question QUALITY. Returns `null` for a valid array; a
 * human-readable reason otherwise. Exported so both the AI tool's own Zod `.superRefine()` (rejects
 * a malformed set before a proposal is even created) and `validateContentItemPayload` below
 * (defense-in-depth at confirm time) share one implementation — the same two-entry-point
 * relationship every other generated-content validator in this codebase already has.
 *
 * An empty array is valid (no questions yet is a legitimate in-progress draft state — the manual
 * quiz-builder autosaves `payload.questions: []` from the moment a brand-new quiz gets a title,
 * before its first question is even added). The AI tool's own Zod schema separately enforces
 * `.min(1)` before ever calling this, so generated content still can't be created empty.
 *
 * A question's own content fields (`text`, `correctAnswer`, individual `choices` entries) are
 * likewise allowed to be blank — a question the manual quiz-builder just added via "+" is a
 * legitimate in-progress draft too (blank until the admin fills it in), and every autosave resends
 * the complete `questions` array on every keystroke. Rejecting a blank-but-otherwise-well-shaped
 * question here previously meant the *entire* array failed to save the instant a new question was
 * added, silently discarding it on reload. Only the actual SHAPE (type is one of the four known
 * values, `choices`/`correctAnswers` are arrays of strings, lengths line up) is still enforced,
 * and only a *non-blank* `correctAnswer`/`correctAnswers` entry is checked against `choices`. */
export function validateAssessmentQuestions(questions: unknown): string | null {
  if (!Array.isArray(questions)) {
    return "payload.questions must be an array";
  }
  if (questions.length === 0) return null;
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i] as Partial<AssessmentQuestion> | null;
    const label = `Question ${i + 1}`;
    if (!q || typeof q !== "object") {
      return `${label}: must be an object`;
    }
    if (q.type !== "multiple_choice" && q.type !== "true_false" && q.type !== "scenario" && q.type !== "fill_in_blank") {
      return `${label}: type must be "multiple_choice", "true_false", "scenario", or "fill_in_blank"`;
    }
    if (typeof q.text !== "string") {
      return `${label}: text must be a string`;
    }
    if (typeof q.correctAnswer !== "string") {
      return `${label}: correctAnswer must be a string`;
    }
    if (q.points !== undefined && (typeof q.points !== "number" || !Number.isFinite(q.points) || q.points <= 0)) {
      return `${label}: points must be a positive number`;
    }
    if (q.estimatedMinutes !== undefined && (typeof q.estimatedMinutes !== "number" || !Number.isFinite(q.estimatedMinutes) || q.estimatedMinutes <= 0)) {
      return `${label}: estimatedMinutes must be a positive number`;
    }
    if (q.randomizeChoices !== undefined && typeof q.randomizeChoices !== "boolean") {
      return `${label}: randomizeChoices must be a boolean`;
    }
    if (q.required !== undefined && typeof q.required !== "boolean") {
      return `${label}: required must be a boolean`;
    }
    for (const field of ["imageAttachmentId", "videoAttachmentId", "audioAttachmentId"] as const) {
      const value = q[field];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        return `${label}: ${field} must be a non-blank string`;
      }
    }

    if (q.type === "true_false") {
      if (q.correctAnswer.trim() && q.correctAnswer !== "true" && q.correctAnswer !== "false") {
        return `${label}: a true_false question's correctAnswer must be exactly "true" or "false"`;
      }
      continue;
    }

    if (q.type === "fill_in_blank") {
      const blankCount = q.text.split(FILL_IN_BLANK_TOKEN).length - 1;
      if (q.correctAnswers !== undefined && (!Array.isArray(q.correctAnswers) || q.correctAnswers.some((a) => typeof a !== "string"))) {
        return `${label}: correctAnswers must be an array of strings`;
      }
      if (q.choices !== undefined && (!Array.isArray(q.choices) || q.choices.some((c) => typeof c !== "string"))) {
        return `${label}: choices (the answer word bank) must be an array of strings`;
      }
      // Once the admin has actually written blanks and filled in a matching answer key, keep the
      // real shape checks — only a still-blank/in-progress question skips them.
      if (blankCount > 0 && q.correctAnswers?.length && q.correctAnswers.every((a) => a.trim())) {
        if (q.correctAnswers.length !== blankCount) {
          return `${label}: correctAnswers must have exactly one non-blank entry per blank (${blankCount})`;
        }
        if (!q.choices || q.choices.length < blankCount || !q.correctAnswers.every((a) => q.choices!.includes(a))) {
          return `${label}: every correctAnswers entry must appear in choices`;
        }
      }
      continue;
    }

    // multiple_choice / scenario
    if (!Array.isArray(q.choices) || q.choices.length < 2 || q.choices.some((c) => typeof c !== "string")) {
      return `${label}: choices must be an array of at least 2 strings`;
    }
    if (q.choiceImageAttachmentIds !== undefined) {
      if (!Array.isArray(q.choiceImageAttachmentIds) || q.choiceImageAttachmentIds.length !== q.choices.length) {
        return `${label}: choiceImageAttachmentIds must have exactly one entry per choice`;
      }
      if (q.choiceImageAttachmentIds.some((v) => v !== null && typeof v !== "string")) {
        return `${label}: choiceImageAttachmentIds entries must be a string or null`;
      }
    }
    if (q.allowMultipleAnswers) {
      if (q.correctAnswers !== undefined && (!Array.isArray(q.correctAnswers) || q.correctAnswers.some((a) => typeof a !== "string"))) {
        return `${label}: correctAnswers must be an array of strings`;
      }
      if (q.correctAnswers?.length && !q.correctAnswers.every((a) => q.choices!.includes(a))) {
        return `${label}: correctAnswers must be a subset of choices`;
      }
    } else if (q.correctAnswer.trim() && !q.choices.includes(q.correctAnswer)) {
      return `${label}: correctAnswer must exactly match one of the given choices`;
    }
  }
  return null;
}

export const CONTENT_ITEM_TYPES: ContentItemType[] = [
  "video",
  "article",
  "live_class",
  "test",
  "assignment",
  "external_import",
  "interactive",
  "scenario",
];

const INTERACTIVE_BLOCK_TYPES = ["reveal", "matching", "drag_drop", "poll", "knowledge_check", "reflection"];

/** Structural validation only, same "draft-in-progress is valid" precedent as
 * `validateAssessmentQuestions` above — interactive/scenario content autosaves on every keystroke
 * (no separate "Publish" step, see `interactive-content-form.tsx`/`scenario-content-form.tsx`), so a
 * block that's only half filled in while the admin is still typing must still save successfully.
 * This checks each block has a known `type` and that any fields present are the right JS shape
 * (string/array), never a minimum-count or "must be non-blank" rule — those are the AI tool's own
 * Zod schema's job (`interactive-block-schema.ts`), enforced only on AI-generated content, not on
 * every manual draft save. */
function validateInteractiveBlocks(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return "payload.blocks must be an array";
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as Record<string, unknown> | null;
    const label = `Block ${i + 1}`;
    if (!b || typeof b !== "object") return `${label}: must be an object`;
    if (typeof b.type !== "string" || !INTERACTIVE_BLOCK_TYPES.includes(b.type)) {
      return `${label}: type must be one of ${INTERACTIVE_BLOCK_TYPES.join(", ")}`;
    }
    for (const field of ["prompt", "content", "instructions", "question"] as const) {
      if (b[field] !== undefined && typeof b[field] !== "string") return `${label}: ${field} must be a string`;
    }
    for (const field of ["pairs", "items", "options"] as const) {
      if (b[field] !== undefined && !Array.isArray(b[field])) return `${label}: ${field} must be an array`;
    }
    if (b.correctOptionIndex !== undefined && typeof b.correctOptionIndex !== "number") {
      return `${label}: correctOptionIndex must be a number`;
    }
  }
  return null;
}

/** Structural validation only — see `validateInteractiveBlocks` above for why. Deliberately does NOT
 * enforce the AI schema's cross-field rules (`scenario-schema.ts`'s `.superRefine()`: unique ids,
 * resolvable `nextNodeId` references, exactly-one-"best"-option-per-node, `nodes.min(2)`) — a
 * brand-new manually-authored scenario with 0 or 1 steps, or a step whose "leads to" option was
 * just deleted, is a legitimate in-progress draft, not an error. */
function validateScenarioPayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return "payload.scenario must be an object";
  const s = value as Record<string, unknown>;
  if (s.startNodeId !== undefined && typeof s.startNodeId !== "string") return "scenario.startNodeId must be a string";
  if (s.passingScorePercent !== undefined && typeof s.passingScorePercent !== "number") return "scenario.passingScorePercent must be a number";
  if (s.nodes === undefined) return null;
  if (!Array.isArray(s.nodes)) return "scenario.nodes must be an array";
  for (let i = 0; i < s.nodes.length; i++) {
    const n = s.nodes[i] as Record<string, unknown> | null;
    const nodeLabel = `Step ${i + 1}`;
    if (!n || typeof n !== "object") return `${nodeLabel}: must be an object`;
    if (n.id !== undefined && typeof n.id !== "string") return `${nodeLabel}: id must be a string`;
    if (n.situation !== undefined && typeof n.situation !== "string") return `${nodeLabel}: situation must be a string`;
    if (n.options === undefined) continue;
    if (!Array.isArray(n.options)) return `${nodeLabel}: options must be an array`;
    for (let j = 0; j < n.options.length; j++) {
      const o = n.options[j] as Record<string, unknown> | null;
      const optionLabel = `${nodeLabel}, choice ${j + 1}`;
      if (!o || typeof o !== "object") return `${optionLabel}: must be an object`;
      if (o.id !== undefined && typeof o.id !== "string") return `${optionLabel}: id must be a string`;
      if (o.label !== undefined && typeof o.label !== "string") return `${optionLabel}: label must be a string`;
      if (o.consequence !== undefined && typeof o.consequence !== "string") return `${optionLabel}: consequence must be a string`;
      if (o.nextNodeId !== undefined && typeof o.nextNodeId !== "string") return `${optionLabel}: nextNodeId must be a string`;
      if (o.outcomeTier !== undefined && o.outcomeTier !== "best" && o.outcomeTier !== "acceptable" && o.outcomeTier !== "poor") {
        return `${optionLabel}: outcomeTier must be "best", "acceptable", or "poor"`;
      }
    }
  }
  return null;
}

/**
 * data-model.md's per-type required-field table (research.md §3). Each type's payload shape is
 * validated here, in the application layer, never as a database CHECK — mirrors
 * `validateCustomFieldValues` (custom-fields/save-values.ts)'s precedent for "payload shape depends on
 * a type/config value looked up elsewhere."
 */
export function validateContentItemPayload(
  type: ContentItemType,
  payload: Record<string, unknown> | undefined,
): { error: string | null } {
  const p = payload ?? {};

  switch (type) {
    case "video":
      // Video Lesson Upload — an uploaded video (`payload.videoAttachmentId`, a durable
      // `file_attachments.id`) is now an alternative to the original "video URL" method
      // (`payload.url`), the same either/or shape `article` already has for `body`/`externalUrl`.
      // `uploadPending` is a third, deliberately narrow case: a real upload is in progress and this
      // content item is only a valid anchor row until it finishes — never a legitimate end state.
      // `CourseService.updateLesson` additionally refuses to let a lesson with `uploadPending` ever
      // reach `status: "published"`, so this can never become a loophole for "complete" content that
      // was never actually uploaded.
      if (p.uploadPending === true) {
        return { error: null };
      }
      if (typeof p.videoAttachmentId === "string" && p.videoAttachmentId.trim()) {
        return { error: null };
      }
      if (typeof p.url === "string" && p.url.trim()) {
        return { error: null };
      }
      return { error: "payload.url or payload.videoAttachmentId is required for video content" };
    case "article":
      if ((typeof p.body !== "string" || !p.body.trim()) && (typeof p.externalUrl !== "string" || !p.externalUrl.trim())) {
        return { error: "payload.body or payload.externalUrl is required for article content" };
      }
      return { error: null };
    case "live_class":
      if (typeof p.scheduledAt !== "string" || !p.scheduledAt.trim()) {
        return { error: "payload.scheduledAt is required for live_class content" };
      }
      return { error: null };
    case "assignment":
      // `{}` (no `questions` key at all) stays fully valid, unchanged — the existing manual
      // placeholder-shell editor's own behavior. `questions` is only validated when present.
      // `settings` (passing score / time limit / attempts) is a `test`-only concept — never
      // validated or persisted here.
      if (p.questions !== undefined) {
        const error = validateAssessmentQuestions(p.questions);
        if (error) return { error };
      }
      return { error: null };
    case "test": {
      // Quiz & Assessment Module — same "questions only validated when present" shape as
      // `assignment`, plus the quiz-only `settings` object.
      if (p.questions !== undefined) {
        const error = validateAssessmentQuestions(p.questions);
        if (error) return { error };
      }
      const settingsError = validateQuizSettings(p.settings);
      if (settingsError) return { error: settingsError };
      return { error: null };
    }
    case "external_import":
      if (typeof p.url !== "string" || !p.url.trim()) {
        return { error: "payload.url is required for external_import content" };
      }
      if (typeof p.sourceType !== "string" || !p.sourceType.trim()) {
        return { error: "payload.sourceType is required for external_import content" };
      }
      return { error: null };
    case "interactive": {
      // `body` (prose) and `blocks` are both optional at any point in time — a brand-new interactive
      // lesson autosaves from the moment it has a title, before any block has been added yet.
      if (p.body !== undefined && typeof p.body !== "string") return { error: "payload.body must be a string" };
      if (p.blocks !== undefined) {
        const error = validateInteractiveBlocks(p.blocks);
        if (error) return { error };
      }
      return { error: null };
    }
    case "scenario": {
      if (p.body !== undefined && typeof p.body !== "string") return { error: "payload.body must be a string" };
      const error = validateScenarioPayload(p.scenario);
      if (error) return { error };
      return { error: null };
    }
    default:
      return { error: "Invalid type" };
  }
}
