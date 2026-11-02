import { tenantFetch } from "./tenant-api-client";
import type { AssessmentQuestion, QuizSettings } from "./course-api-types";

export type QuizQuestionForLearner = Partial<AssessmentQuestion> & { id: string };

export interface QuizDetail {
  id: string;
  title: string;
  description: string | null;
  status: "draft" | "published" | "archived";
  /** `null` for a standalone assessment — no course to belong to. */
  courseId: string | null;
  courseTitle: string | null;
  businessObjective: { id: string; title: string } | null;
  questionCount: number;
  settings: QuizSettings;
  attemptsUsed: number;
  attemptsRemaining: number | null;
  inProgressAttemptId: string | null;
  bestAttempt: { id: string; percentScore: number; passed: boolean | null } | null;
  lastAttempt: { id: string; status: string; percentScore: number | null; passed: boolean | null; submittedAt: string | null } | null;
}

export interface QuizResponseEntry {
  questionId: string;
  selectedAnswer: string | null;
  isCorrect: boolean | null;
  pointsEarned: number | null;
}

export interface QuizAttempt {
  id: string;
  contentItemId: string;
  attemptNumber: number;
  status: "in_progress" | "submitted";
  startedAt: string;
  submittedAt: string | null;
  expiresAt: string | null;
  passingScorePercent: number | null;
  questions: QuizQuestionForLearner[];
  responses: QuizResponseEntry[];
  totalPoints: number | null;
  earnedPoints: number | null;
  percentScore: number | null;
  passed: boolean | null;
}

export interface QuizAttemptSummary {
  id: string;
  attemptNumber: number;
  status: "in_progress" | "submitted";
  startedAt: string;
  submittedAt: string | null;
  percentScore: number | null;
  passed: boolean | null;
}

export async function fetchQuizDetail(contentItemId: string, subdomain: string): Promise<QuizDetail> {
  const { data } = await tenantFetch<{ data: QuizDetail }>(`/content-items/${contentItemId}/quiz`, { subdomain });
  return data;
}

/**
 * Fetches every requested assessment's quiz detail in a single request — replaces what used to be
 * one `GET .../quiz` request PER assessment on My Assessments' card grid (`fetchQuizDetail` called
 * once per row via `useQueries`). Empty input short-circuits without a network call. A requested id
 * the caller can't currently see (or that isn't published) is simply absent from the returned map,
 * not an error — mirrors `GET .../quiz`'s own 404-for-invisible behavior, just non-fatal for the rest
 * of the batch.
 */
export async function fetchQuizDetailBatch(contentItemIds: string[], subdomain: string): Promise<Record<string, QuizDetail>> {
  if (contentItemIds.length === 0) return {};
  const { data } = await tenantFetch<{ data: Record<string, QuizDetail> }>("/content-items/quiz-detail", {
    method: "POST",
    subdomain,
    body: { contentItemIds },
  });
  return data;
}

export async function fetchMyQuizAttempts(contentItemId: string, subdomain: string): Promise<QuizAttemptSummary[]> {
  const { data } = await tenantFetch<{ data: QuizAttemptSummary[] }>(`/content-items/${contentItemId}/quiz/attempts`, { subdomain });
  return data;
}

export async function startOrResumeQuizAttempt(contentItemId: string, subdomain: string): Promise<QuizAttempt> {
  const { data } = await tenantFetch<{ data: QuizAttempt }>(`/content-items/${contentItemId}/quiz/attempts`, { method: "POST", subdomain });
  return data;
}

export async function fetchQuizAttempt(attemptId: string, subdomain: string): Promise<QuizAttempt> {
  const { data } = await tenantFetch<{ data: QuizAttempt }>(`/quiz-attempts/${attemptId}`, { subdomain });
  return data;
}

/** A multi-value answer (a `fill_in_blank` question's blanks, or a multi-answer multiple-choice
 * question's checked choices) is JSON-encoded before being sent — the wire field stays `string |
 * null` either way (see `quiz-scoring.ts`'s own doc comment), so no API/schema change was needed to
 * support it. */
export async function saveQuizResponse(attemptId: string, questionId: string, selectedAnswer: string | string[] | null, subdomain: string): Promise<QuizAttempt> {
  const { data } = await tenantFetch<{ data: QuizAttempt }>(`/quiz-attempts/${attemptId}/responses`, {
    method: "PATCH",
    subdomain,
    body: { questionId, selectedAnswer: Array.isArray(selectedAnswer) ? JSON.stringify(selectedAnswer) : selectedAnswer },
  });
  return data;
}

/** The inverse of the encoding `saveQuizResponse` applies — decodes a stored `selectedAnswer` back
 * into an array for a multi-value question (`fill_in_blank`, or multi-answer multiple choice/
 * scenario); `null`/malformed input decodes to `null`. Single-value questions never need this — their
 * `selectedAnswer` is already the plain string it looks like. */
export function decodeMultiValueAnswer(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? parsed : null;
  } catch {
    return null;
  }
}

export function isMultiValueQuestion(question: Partial<Pick<AssessmentQuestion, "type" | "allowMultipleAnswers">>): boolean {
  return question.type === "fill_in_blank" || !!question.allowMultipleAnswers;
}

export async function submitQuizAttempt(attemptId: string, subdomain: string): Promise<QuizAttempt> {
  const { data } = await tenantFetch<{ data: QuizAttempt }>(`/quiz-attempts/${attemptId}/submit`, { method: "POST", subdomain });
  return data;
}

export interface QuizResultsLearnerRow {
  user: { id: string; fullName: string; email: string };
  status: "not_started" | "in_progress" | "completed";
  attemptsCount: number;
  bestPercentScore: number | null;
  bestPassed: boolean | null;
  latestAttemptId: string | null;
  latestSubmittedAt: string | null;
}

export interface QuizResults {
  summary: {
    assignedCount: number;
    notStartedCount: number;
    inProgressCount: number;
    completedCount: number;
    averagePercentScore: number | null;
    passRate: number | null;
  };
  learners: QuizResultsLearnerRow[];
}

export async function fetchQuizResults(contentItemId: string, subdomain: string): Promise<QuizResults> {
  const { data } = await tenantFetch<{ data: QuizResults }>(`/content-items/${contentItemId}/quiz/results`, { subdomain });
  return data;
}

export interface BusinessObjectiveQuizSummaryRow {
  id: string;
  title: string;
  status: string;
  /** `null` for a standalone assessment linked to this objective — no course to belong to. */
  courseId: string | null;
  courseTitle: string | null;
  assignedCount: number;
  completedCount: number;
  completionRate: number | null;
  averageScore: number | null;
  passRate: number | null;
}

export async function fetchBusinessObjectiveQuizSummary(businessObjectiveId: string, subdomain: string): Promise<BusinessObjectiveQuizSummaryRow[]> {
  const { data } = await tenantFetch<{ data: { quizzes: BusinessObjectiveQuizSummaryRow[] } }>(`/business-objectives/${businessObjectiveId}/quiz-summary`, { subdomain });
  return data.quizzes;
}

export interface BusinessObjectiveOption {
  id: string;
  title: string;
}

export async function fetchBusinessObjectiveOptions(subdomain: string): Promise<BusinessObjectiveOption[]> {
  const { data } = await tenantFetch<{ data: BusinessObjectiveOption[] }>(`/business-objectives`, { subdomain });
  return data;
}

// ─── Standalone Assessments ──────────────────────────────────────────────
// A standalone assessment is still just a `content_items` row (`type: "test"`, `courseId: null`) —
// everything above this point (quiz detail/attempts/responses/submit/results) already works for one
// unchanged, since it's all keyed on `contentItemId`, not a course. These are only the handful of
// genuinely new endpoints: create/list/read the assessment itself, and its own direct Assignment tab
// (a course-nested quiz gets its audience through the *course's* assignment instead).

export interface StandaloneAssessmentRow {
  id: string;
  type: string;
  title: string;
  description: string | null;
  payload: { questions?: AssessmentQuestion[]; settings?: QuizSettings };
  status: "draft" | "published" | "archived";
  businessObjectiveId: string | null;
  questionCount: number;
  imageUrl: string | null;
  createdBy: { id: string; fullName: string } | null;
  createdAt: string;
  updatedBy: { id: string; fullName: string } | null;
  updatedAt: string;
}

export async function fetchStandaloneAssessments(subdomain: string, opts: { asLearner?: boolean } = {}): Promise<StandaloneAssessmentRow[]> {
  const query = opts.asLearner ? "?asLearner=true" : "";
  const { data } = await tenantFetch<{ data: StandaloneAssessmentRow[] }>(`/assessments${query}`, { subdomain });
  return data;
}

export async function fetchStandaloneAssessment(assessmentId: string, subdomain: string): Promise<StandaloneAssessmentRow> {
  const { data } = await tenantFetch<{ data: StandaloneAssessmentRow }>(`/assessments/${assessmentId}`, { subdomain });
  return data;
}

export interface AssignmentTarget {
  id: string;
  name?: string;
  fullName?: string;
  email?: string;
  startsAt: string | null;
  completionDeadline: string | null;
}

export interface AssignmentResponse {
  mode: "all" | "selected";
  allStartsAt: string | null;
  allCompletionDeadline: string | null;
  users: AssignmentTarget[];
  departments: AssignmentTarget[];
  roles: AssignmentTarget[];
}

export async function fetchAssessmentAssignments(assessmentId: string, subdomain: string): Promise<AssignmentResponse> {
  const { data } = await tenantFetch<{ data: AssignmentResponse }>(`/assessments/${assessmentId}/assignments`, { subdomain });
  return data;
}

export async function putAssessmentAssignments(assessmentId: string, subdomain: string, body: unknown): Promise<AssignmentResponse> {
  const { data } = await tenantFetch<{ data: AssignmentResponse }>(`/assessments/${assessmentId}/assignments`, { method: "PUT", subdomain, body });
  return data;
}
