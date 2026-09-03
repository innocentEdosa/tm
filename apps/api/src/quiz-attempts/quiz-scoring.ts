import type { AssessmentQuestion } from "../course-content/content-item-payload-validation";

export interface QuizResponseEntry {
  questionId: string;
  selectedAnswer: string | null;
  isCorrect: boolean | null;
  pointsEarned: number | null;
}

/** A learner's answer is graded against `questionsSnapshot`, never a quiz's live (possibly since-
 * edited) payload — see `quiz-attempts.ts`'s own doc comment for why. Unanswered (`selectedAnswer:
 * null`) always scores as incorrect/0 points rather than being excluded from the denominator — an
 * unanswered required question still counts against the learner, exactly like a wrong answer would. */
export interface QuizScoreResult {
  responses: QuizResponseEntry[];
  totalPoints: number;
  earnedPoints: number;
  percentScore: number;
  passed: boolean | null;
}

/** Whether a question's answer key is `correctAnswers` (an array) rather than the plain
 * `correctAnswer` string — a `fill_in_blank` question (one entry per blank, order matters) or a
 * `multiple_choice`/`scenario` question with `allowMultipleAnswers` (a set, order-independent). */
function isMultiValueQuestion(question: AssessmentQuestion): boolean {
  return question.type === "fill_in_blank" || !!question.allowMultipleAnswers;
}

/** A multi-value response is transmitted as a JSON-encoded array inside the same `selectedAnswer:
 * string | null` wire field every other question type already uses (see `tenant-quiz-routes.ts`'s
 * PATCH `/responses` — it only ever validated "string or null", so this needed no route/schema
 * change). `null`/malformed input decodes to `null`, which always scores as unanswered. */
function decodeMultiValueAnswer(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? parsed : null;
  } catch {
    return null;
  }
}

function isMultiValueCorrect(question: AssessmentQuestion, selected: string[]): boolean {
  const correctAnswers = question.correctAnswers ?? [];
  if (question.type === "fill_in_blank") {
    // Order matters — one answer per blank, left to right.
    return selected.length === correctAnswers.length && selected.every((value, i) => value === correctAnswers[i]);
  }
  // Multi-answer multiple choice/scenario — an exact set match (no missing, no extra).
  if (selected.length !== correctAnswers.length) return false;
  const correctSet = new Set(correctAnswers);
  return selected.every((value) => correctSet.has(value));
}

export function scoreQuizAttempt(
  questions: AssessmentQuestion[],
  responsesByQuestionId: Map<string, string | null>,
  passingScorePercent: number | null,
): QuizScoreResult {
  let totalPoints = 0;
  let earnedPoints = 0;
  const responses: QuizResponseEntry[] = questions.map((question) => {
    const points = question.points ?? 1;
    const questionId = question.id!;
    const selectedAnswer = responsesByQuestionId.get(questionId) ?? null;

    // An optional question left unanswered is excluded from scoring entirely — neither counted
    // against the learner nor toward the quiz's total, unlike a required question (or any answered
    // one), which always counts.
    if (question.required === false && selectedAnswer === null) {
      return { questionId, selectedAnswer, isCorrect: null, pointsEarned: null };
    }

    totalPoints += points;
    const isCorrect = isMultiValueQuestion(question)
      ? (() => {
          const decoded = decodeMultiValueAnswer(selectedAnswer);
          return decoded !== null && isMultiValueCorrect(question, decoded);
        })()
      : selectedAnswer !== null && selectedAnswer === question.correctAnswer;
    const pointsEarned = isCorrect ? points : 0;
    if (isCorrect) earnedPoints += points;
    return { questionId, selectedAnswer, isCorrect, pointsEarned };
  });

  const percentScore = totalPoints > 0 ? Math.round((earnedPoints / totalPoints) * 10000) / 100 : 0;
  const passed = passingScorePercent === null ? null : percentScore >= passingScorePercent;

  return { responses, totalPoints, earnedPoints, percentScore, passed };
}

/** Strips answer-key fields a learner shouldn't see before submitting — `correctAnswer`/`explanation`
 * are withheld from an in-progress attempt's question list, and revealed only once the attempt is
 * `submitted` (or the caller is a course.manage/course.view admin reviewing any learner's attempt). */
export function sanitizeQuestionsForLearner(questions: AssessmentQuestion[], revealAnswers: boolean): Partial<AssessmentQuestion>[] {
  if (revealAnswers) return questions;
  return questions.map(({ correctAnswer: _correctAnswer, correctAnswers: _correctAnswers, explanation: _explanation, ...rest }) => rest);
}
