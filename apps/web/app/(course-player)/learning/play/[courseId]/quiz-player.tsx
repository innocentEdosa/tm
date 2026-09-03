"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Award,
  CheckCircle2,
  Circle,
  Clock,
  FileQuestion,
  RotateCcw,
  Target,
  Timer,
  TriangleAlert,
} from "lucide-react";
import { Button, Badge } from "@tm/ui";
import { useSubdomain } from "@/lib/subdomain-context";
import {
  fetchQuizDetail,
  startOrResumeQuizAttempt,
  saveQuizResponse,
  submitQuizAttempt,
  decodeMultiValueAnswer,
  isMultiValueQuestion,
  type QuizAttempt,
  type QuizDetail,
  type QuizQuestionForLearner,
} from "@/lib/quiz-api-client";
import type { QuizSettings } from "@/lib/course-api-types";
import AttachmentMedia from "@/app/_shared/attachment-media";

const DEFAULT_PASSED_MESSAGE = "Nice work — you've passed this quiz.";
const DEFAULT_FAILED_MESSAGE = "Review the questions below and give it another go when you're ready.";

/** Deterministically shuffles `items` using `seed` (a question id) so a randomized question's option
 * order stays stable across re-renders within one attempt, rather than reshuffling on every render —
 * a plain `Array.sort(() => Math.random() - 0.5)` inside a component body would do exactly that. */
function seededShuffle<T>(items: T[], seed: string): T[] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    h = (h * 1103515245 + 12345) >>> 0;
    const j = h % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Formats a learner's stored answer for display (review/result screens) — a plain string as-is, a
 * multi-value question's JSON-encoded array joined into a readable list. */
function formatAnswer(question: QuizQuestionForLearner, raw: string | null): string {
  if (raw === null) return "(no answer)";
  if (isMultiValueQuestion(question)) {
    const decoded = decodeMultiValueAnswer(raw);
    return decoded && decoded.length > 0 ? decoded.join(", ") : "(no answer)";
  }
  return raw;
}

function isAnswered(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  try {
    const parsed = JSON.parse(raw);
    // A multi-value answer (fill-in-blank's blanks, or multi-select's checked choices) only counts
    // as "answered" once every slot has something in it — a fill-in-blank array is always sent at
    // full length (empty strings for unset blanks) precisely so this check can tell "started" from
    // "actually complete".
    if (Array.isArray(parsed)) return parsed.length > 0 && parsed.every((v) => typeof v === "string" && v.trim() !== "");
  } catch {
    // not JSON — a plain single-value answer, already non-null
  }
  return true;
}

function StatChip({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <span className="flex items-center gap-1.5 rounded-full border border-border bg-slate-50 px-3 py-1.5 text-xs font-medium text-secondary">
      {icon}
      {label}
    </span>
  );
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Quiz Introduction — title, instructions, quiz stats, and the single primary action, before any
 * attempt is created. Deliberately its own screen rather than jumping straight into questions (spec:
 * "should feel like a proper assessment experience rather than simply opening a form"). */
function QuizIntro({ detail, onStart, starting }: { detail: QuizDetail; onStart: () => void; starting: boolean }) {
  const noAttemptsLeft = detail.attemptsRemaining === 0;
  return (
    <div className="mx-auto flex max-w-xl flex-col items-center gap-6 px-6 py-12 text-center">
      <span className="flex h-14 w-14 items-center justify-center rounded-full bg-cta/10 text-cta">
        <FileQuestion className="h-7 w-7" />
      </span>
      <div>
        <h2 className="text-h2 text-xl!">{detail.title}</h2>
        {detail.description && <p className="text-body mt-2">{detail.description}</p>}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2">
        <StatChip icon={<FileQuestion className="h-3.5 w-3.5" />} label={`${detail.questionCount} question${detail.questionCount === 1 ? "" : "s"}`} />
        {detail.settings.timeLimitMinutes && <StatChip icon={<Timer className="h-3.5 w-3.5" />} label={`${detail.settings.timeLimitMinutes} min limit`} />}
        {detail.settings.passingScorePercent != null && <StatChip icon={<Award className="h-3.5 w-3.5" />} label={`${detail.settings.passingScorePercent}% to pass`} />}
        <StatChip
          icon={<RotateCcw className="h-3.5 w-3.5" />}
          label={detail.settings.maxAttempts ? `${detail.attemptsUsed}/${detail.settings.maxAttempts} attempts used` : `${detail.attemptsUsed} attempt${detail.attemptsUsed === 1 ? "" : "s"} so far`}
        />
        {detail.businessObjective && <StatChip icon={<Target className="h-3.5 w-3.5" />} label={detail.businessObjective.title} />}
      </div>

      {detail.lastAttempt && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-white px-4 py-2.5">
          <Badge variant={detail.lastAttempt.passed === false ? "danger" : detail.lastAttempt.passed ? "success" : "neutral"}>
            {detail.lastAttempt.passed === false ? "Not passed" : detail.lastAttempt.passed ? "Passed" : "Scored"}
          </Badge>
          <span className="text-sm text-secondary">Last attempt: {detail.lastAttempt.percentScore}%</span>
        </div>
      )}

      {noAttemptsLeft ? (
        <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <TriangleAlert className="h-4 w-4 shrink-0" />
          You&apos;ve used all your attempts for this quiz.
        </div>
      ) : (
        <Button type="button" size="lg" onClick={onStart} isLoading={starting}>
          {detail.inProgressAttemptId ? "Resume quiz" : detail.attemptsUsed > 0 ? "Retake quiz" : "Start quiz"}
        </Button>
      )}
    </div>
  );
}

function QuestionNavigator({
  attempt,
  currentIndex,
  onJump,
}: {
  attempt: QuizAttempt;
  currentIndex: number;
  onJump: (index: number) => void;
}) {
  return (
    <div className="flex flex-wrap justify-center gap-2">
      {attempt.questions.map((q, index) => {
        const answered = isAnswered(attempt.responses.find((r) => r.questionId === q.id)?.selectedAnswer);
        const isCurrent = index === currentIndex;
        return (
          <button
            key={q.id ?? index}
            type="button"
            onClick={() => onJump(index)}
            aria-label={`Go to question ${index + 1}${answered ? ", answered" : ", unanswered"}`}
            className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
              isCurrent
                ? "bg-cta text-white"
                : answered
                  ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
                  : "border border-dashed border-border text-secondary hover:bg-slate-50"
            }`}
          >
            {index + 1}
          </button>
        );
      })}
    </div>
  );
}

function QuestionMedia({ question, subdomain }: { question: QuizQuestionForLearner; subdomain: string }) {
  if (!question.imageAttachmentId && !question.videoAttachmentId && !question.audioAttachmentId) return null;
  return (
    <div className="flex flex-wrap gap-3">
      {question.imageAttachmentId && <AttachmentMedia attachmentId={question.imageAttachmentId} subdomain={subdomain} kind="image" alt="" className="max-h-64 rounded-lg object-cover" />}
      {question.videoAttachmentId && <AttachmentMedia attachmentId={question.videoAttachmentId} subdomain={subdomain} kind="video" className="max-h-64 rounded-lg" />}
      {question.audioAttachmentId && <AttachmentMedia attachmentId={question.audioAttachmentId} subdomain={subdomain} kind="audio" className="w-full" />}
    </div>
  );
}

/** Multiple choice / scenario, single or multiple correct answers. */
function ChoiceQuestion({
  question,
  subdomain,
  selected,
  onToggle,
}: {
  question: QuizQuestionForLearner;
  subdomain: string;
  selected: string[];
  onToggle: (choice: string) => void;
}) {
  const options = useMemo(
    () => (question.randomizeChoices ? seededShuffle(question.choices ?? [], question.id) : (question.choices ?? [])),
    [question.choices, question.randomizeChoices, question.id],
  );
  const multi = !!question.allowMultipleAnswers;

  return (
    <div className="flex flex-col gap-2.5">
      {options.map((option) => {
        const isSelected = selected.includes(option);
        const originalIndex = (question.choices ?? []).indexOf(option);
        const imageAttachmentId = question.choiceImageAttachmentIds?.[originalIndex];
        return (
          <button
            key={option}
            type="button"
            onClick={() => onToggle(option)}
            className={`flex items-center gap-3 rounded-lg border-2 px-4 py-3.5 text-left text-sm font-medium transition-colors ${
              isSelected ? "border-cta bg-cta/5 text-cta" : "border-border text-primary hover:bg-slate-50"
            }`}
          >
            <span className={`flex h-5 w-5 shrink-0 items-center justify-center border-2 ${multi ? "rounded-md" : "rounded-full"} ${isSelected ? "border-cta bg-cta" : "border-border"}`}>
              {isSelected && (multi ? <CheckCircle2 className="h-3.5 w-3.5 text-white" /> : <span className="h-2 w-2 rounded-full bg-white" />)}
            </span>
            {imageAttachmentId && <AttachmentMedia attachmentId={imageAttachmentId} subdomain={subdomain} kind="image" alt="" className="h-10 w-10 shrink-0 rounded object-cover" />}
            <span className="capitalize">{option}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Fill in the Blank — the sentence with each blank rendered as a `<select>` sourced from the shared
 * (shuffled) word bank; every blank shares the same options since the learner picks which word goes
 * where, exactly like the drag-into-place interaction it stands in for. */
function FillInBlankQuestion({ question, selected, onChange }: { question: QuizQuestionForLearner; selected: (string | null)[]; onChange: (blanks: (string | null)[]) => void }) {
  const segments = (question.text ?? "").split("___");
  const wordBank = useMemo(() => seededShuffle(question.choices ?? [], question.id), [question.choices, question.id]);

  return (
    <p className="text-lg leading-loose font-medium text-primary">
      {segments.map((segment, i) => (
        <span key={i}>
          {segment}
          {i < segments.length - 1 && (
            <select
              className="field-input mx-1 inline-block w-auto align-baseline text-sm font-semibold"
              value={selected[i] ?? ""}
              onChange={(e) => onChange(selected.map((v, idx) => (idx === i ? e.target.value || null : v)))}
            >
              <option value="">Choose…</option>
              {wordBank.map((word) => (
                <option key={word} value={word}>
                  {word}
                </option>
              ))}
            </select>
          )}
        </span>
      ))}
    </p>
  );
}

/** One question, one screen. */
function QuestionStep({
  attempt,
  index,
  subdomain,
  onAnswer,
}: {
  attempt: QuizAttempt;
  index: number;
  subdomain: string;
  onAnswer: (questionId: string, answer: string | string[]) => void;
}) {
  const question = attempt.questions[index];
  const response = attempt.responses.find((r) => r.questionId === question.id);

  return (
    <div className="flex flex-col gap-5">
      {question.type !== "fill_in_blank" && <p className="text-lg font-semibold text-primary">{question.text}</p>}
      <QuestionMedia question={question} subdomain={subdomain} />

      {question.type === "true_false" && (
        <div className="flex flex-col gap-2.5">
          {(["true", "false"] as const).map((option) => {
            const selected = response?.selectedAnswer === option;
            return (
              <button
                key={option}
                type="button"
                onClick={() => onAnswer(question.id, option)}
                className={`flex items-center gap-3 rounded-lg border-2 px-4 py-3.5 text-left text-sm font-medium capitalize transition-colors ${
                  selected ? "border-cta bg-cta/5 text-cta" : "border-border text-primary hover:bg-slate-50"
                }`}
              >
                <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${selected ? "border-cta bg-cta" : "border-border"}`}>
                  {selected && <span className="h-2 w-2 rounded-full bg-white" />}
                </span>
                {option}
              </button>
            );
          })}
        </div>
      )}

      {(question.type === "multiple_choice" || question.type === "scenario") &&
        (question.allowMultipleAnswers ? (
          <ChoiceQuestion
            question={question}
            subdomain={subdomain}
            selected={decodeMultiValueAnswer(response?.selectedAnswer ?? null) ?? []}
            onToggle={(choice) => {
              const current = decodeMultiValueAnswer(response?.selectedAnswer ?? null) ?? [];
              onAnswer(question.id, current.includes(choice) ? current.filter((c) => c !== choice) : [...current, choice]);
            }}
          />
        ) : (
          <ChoiceQuestion
            question={question}
            subdomain={subdomain}
            selected={response?.selectedAnswer ? [response.selectedAnswer] : []}
            onToggle={(choice) => onAnswer(question.id, choice)}
          />
        ))}

      {question.type === "fill_in_blank" && (
        <FillInBlankQuestion
          question={question}
          selected={(() => {
            const blankCount = (question.text ?? "").split("___").length - 1;
            const decoded = decodeMultiValueAnswer(response?.selectedAnswer ?? null) ?? [];
            return Array.from({ length: blankCount }, (_, i) => decoded[i] ?? null);
          })()}
          // Every blank is sent even when still unset (`""`, never dropped) — grading matches
          // `correctAnswers` positionally, so collapsing an unset middle blank would shift every
          // later one into the wrong slot.
          onChange={(blanks) => onAnswer(question.id, blanks.map((b) => b ?? ""))}
        />
      )}
    </div>
  );
}

function ReviewScreen({
  attempt,
  onJump,
  onSubmit,
  submitting,
}: {
  attempt: QuizAttempt;
  onJump: (index: number) => void;
  onSubmit: () => void;
  submitting: boolean;
}) {
  const unanswered = attempt.questions.filter((q) => !isAnswered(attempt.responses.find((r) => r.questionId === q.id)?.selectedAnswer));
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <p className="text-h2 text-lg!">Review your answers</p>
        <p className="text-body-sm">Submitting will finalize this attempt — you won&apos;t be able to change your answers afterward.</p>
      </div>

      <ul className="flex flex-col gap-2">
        {attempt.questions.map((q, index) => {
          const answered = isAnswered(attempt.responses.find((r) => r.questionId === q.id)?.selectedAnswer);
          return (
            <li key={q.id ?? index}>
              <button
                type="button"
                onClick={() => onJump(index)}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-white px-4 py-3 text-left hover:bg-slate-50"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  {answered ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" /> : <Circle className="h-4 w-4 shrink-0 text-amber-500" />}
                  <span className="truncate text-sm text-primary">
                    {index + 1}. {q.text}
                  </span>
                </span>
                {!answered && <span className="shrink-0 text-xs font-medium text-amber-600">Unanswered</span>}
              </button>
            </li>
          );
        })}
      </ul>

      {confirming && unanswered.length > 0 ? (
        <div className="flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3.5">
          <p className="flex items-center gap-2 text-sm font-medium text-amber-800">
            <TriangleAlert className="h-4 w-4 shrink-0" />
            You have {unanswered.length} unanswered question{unanswered.length === 1 ? "" : "s"}. Submit anyway?
          </p>
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={onSubmit} isLoading={submitting}>
              Submit anyway
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => setConfirming(false)}>
              Go back
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" onClick={() => (unanswered.length > 0 ? setConfirming(true) : onSubmit())} isLoading={submitting}>
          Submit quiz
        </Button>
      )}
    </div>
  );
}

function formatCorrectAnswer(question: QuizQuestionForLearner): string {
  if (isMultiValueQuestion(question) && question.correctAnswers) return question.correctAnswers.join(", ");
  return question.correctAnswer ?? "";
}

function ResultScreen({ attempt, settings, onRetake, canRetake }: { attempt: QuizAttempt; settings: QuizSettings; onRetake: () => void; canRetake: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const correctCount = attempt.responses.filter((r) => r.isCorrect).length;
  const passed = attempt.passed;

  return (
    <div className="mx-auto flex max-w-xl flex-col items-center gap-6 px-6 py-10 text-center">
      <span className={`flex h-16 w-16 items-center justify-center rounded-full ${passed === false ? "bg-red-50 text-red-500" : "bg-emerald-50 text-emerald-600"}`}>
        {passed === false ? <TriangleAlert className="h-8 w-8" /> : <Award className="h-8 w-8" />}
      </span>
      <div>
        <p className="text-display">{attempt.percentScore}%</p>
        <p className="text-body mt-1">
          {correctCount} of {attempt.questions.length} correct · Attempt {attempt.attemptNumber}
        </p>
      </div>
      {passed !== null && <Badge variant={passed ? "success" : "danger"}>{passed ? "Passed" : "Not passed"}</Badge>}
      <p className="text-body">
        {passed === false
          ? (settings.resultMessages?.failed || DEFAULT_FAILED_MESSAGE)
          : passed
            ? (settings.resultMessages?.passed || DEFAULT_PASSED_MESSAGE)
            : "Your result has been recorded."}
      </p>

      <div className="flex items-center gap-3">
        <Button type="button" variant="outline" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Hide answer review" : "Review answers"}
        </Button>
        {canRetake && (
          <Button type="button" onClick={onRetake}>
            <RotateCcw className="h-4 w-4" />
            Retake quiz
          </Button>
        )}
      </div>

      {expanded && (
        <div className="flex w-full flex-col gap-2.5 text-left">
          {attempt.questions.map((q, index) => {
            const response = attempt.responses.find((r) => r.questionId === q.id);
            return (
              <div key={q.id ?? index} className="rounded-lg border border-border bg-white p-4">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-sm font-medium text-primary">
                    {index + 1}. {q.text}
                  </p>
                  {response?.isCorrect ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" /> : <Circle className="h-4 w-4 shrink-0 text-red-400" />}
                </div>
                <p className="text-body-sm mt-2">
                  Your answer: <span className="font-medium text-primary capitalize">{formatAnswer(q, response?.selectedAnswer ?? null)}</span>
                </p>
                {!response?.isCorrect && (
                  <p className="text-body-sm">
                    Correct answer: <span className="font-medium text-primary capitalize">{formatCorrectAnswer(q)}</span>
                  </p>
                )}
                {q.explanation && <p className="text-body-sm mt-1 italic">{q.explanation}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Quiz & Assessment Module — the learner-facing quiz flow: Intro → step-by-step questions → review →
 * submit → results. Replaces the `test`-type placeholder in `player-content.tsx`'s `LessonMedia`
 * (`assignment` is untouched). Self-contained: fetches/mutates entirely through `quiz-api-client.ts`,
 * and invalidates the player's own `player-progress` query (any suffix) after submit so the sidebar's
 * completion dot and header progress bar pick up the result without prop-drilling `courseId` down.
 *
 * `fillHeight` (default off) swaps every view's `min-h-[60vh]` root for `h-full` instead — opt-in
 * because it only behaves correctly when the immediate parent has a genuinely resolved height (a
 * `flex-1` flex item inside a fixed/`h-screen` ancestor chain), which the course-embedded lesson view
 * (`player-content.tsx`'s `LessonMedia`, sitting in a naturally-growing scrollable page alongside
 * `PlayerTabs`) does not provide — `min-h-[60vh]` stays correct there. The standalone Assessment
 * Player (`my-assessments/[assessmentId]`) passes it, since that page has no tab strip below the quiz
 * anymore and wants the quiz itself to occupy the full remaining viewport instead of just a floor.
 */
export default function QuizPlayer({ contentItemId, fillHeight = false }: { contentItemId: string; fillHeight?: boolean }) {
  const subdomain = useSubdomain();
  const heightClass = fillHeight ? "h-full" : "min-h-[60vh]";
  const queryClient = useQueryClient();
  const [view, setView] = useState<"intro" | "taking" | "review" | "result">("intro");
  const [attempt, setAttempt] = useState<QuizAttempt | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  const detailQuery = useQuery({ queryKey: ["quiz-detail", contentItemId, subdomain], queryFn: () => fetchQuizDetail(contentItemId, subdomain) });

  async function handleStart() {
    setStarting(true);
    try {
      const started = await startOrResumeQuizAttempt(contentItemId, subdomain);
      setAttempt(started);
      setCurrentIndex(0);
      setView(started.status === "submitted" ? "result" : "taking");
    } finally {
      setStarting(false);
    }
  }

  async function handleAnswer(questionId: string, answer: string | string[]) {
    if (!attempt) return;
    // Optimistic local update so the selection feels instant; the PATCH persists it server-side.
    // Mirrors `saveQuizResponse`'s own encoding — locally stored the same way it'll come back from
    // the server, so `isAnswered`/`decodeMultiValueAnswer` treat both consistently.
    const encoded = Array.isArray(answer) ? JSON.stringify(answer) : answer;
    setAttempt({ ...attempt, responses: attempt.responses.map((r) => (r.questionId === questionId ? { ...r, selectedAnswer: encoded } : r)) });
    await saveQuizResponse(attempt.id, questionId, answer, subdomain);
  }

  async function handleSubmit() {
    if (!attempt) return;
    setSubmitting(true);
    try {
      const result = await submitQuizAttempt(attempt.id, subdomain);
      setAttempt(result);
      setView("result");
      queryClient.invalidateQueries({ queryKey: ["quiz-detail", contentItemId, subdomain] });
      queryClient.invalidateQueries({ queryKey: ["player-progress"] });
    } finally {
      setSubmitting(false);
    }
  }

  function handleRetake() {
    setAttempt(null);
    setView("intro");
    detailQuery.refetch();
  }

  // Countdown, when this quiz has a time limit — auto-submits once it reaches zero rather than
  // leaving the learner stuck on an expired attempt the server would otherwise just accept late.
  useEffect(() => {
    if (view !== "taking" || !attempt?.expiresAt) {
      setSecondsLeft(null);
      return;
    }
    const expiresAt = new Date(attempt.expiresAt).getTime();
    const tick = () => setSecondsLeft(Math.max(0, Math.round((expiresAt - Date.now()) / 1000)));
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [view, attempt?.expiresAt]);

  useEffect(() => {
    if (secondsLeft === 0 && view === "taking") {
      handleSubmit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once when the countdown reaches zero
  }, [secondsLeft]);

  const totalQuestions = attempt?.questions.length ?? 0;
  const answeredCount = useMemo(() => attempt?.responses.filter((r) => isAnswered(r.selectedAnswer)).length ?? 0, [attempt]);

  if (detailQuery.isLoading) {
    return (
      <div className={`flex ${heightClass} items-center justify-center bg-white`}>
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-solid border-slate-300 border-t-transparent" />
      </div>
    );
  }
  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div className={`flex ${heightClass} items-center justify-center bg-white px-6`}>
        <p className="banner-error">Couldn&apos;t load this quiz.</p>
      </div>
    );
  }
  const detail = detailQuery.data;

  if (view === "intro" || !attempt) {
    return (
      <div className={`${heightClass} bg-white`}>
        <QuizIntro detail={detail} onStart={handleStart} starting={starting} />
      </div>
    );
  }

  if (view === "result") {
    const canRetake = detail.settings.maxAttempts == null || detail.attemptsUsed < detail.settings.maxAttempts;
    return (
      <div className={`${heightClass} bg-white`}>
        <ResultScreen attempt={attempt} settings={detail.settings} onRetake={handleRetake} canRetake={canRetake} />
      </div>
    );
  }

  return (
    <div className={`flex ${heightClass} flex-col bg-white ${fillHeight ? "overflow-hidden" : ""}`}>
      <div className="border-b border-border px-6 py-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-xs font-semibold tracking-wide text-secondary uppercase">
            {view === "review" ? "Review" : `Question ${currentIndex + 1} of ${totalQuestions}`}
          </p>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted">{answeredCount}/{totalQuestions} answered</span>
            {secondsLeft != null && (
              <span className={`flex items-center gap-1 text-xs font-semibold ${secondsLeft < 60 ? "text-danger" : "text-secondary"}`}>
                <Clock className="h-3.5 w-3.5" />
                {formatDuration(secondsLeft)}
              </span>
            )}
          </div>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-cta transition-all"
            style={{ width: `${view === "review" ? 100 : Math.round(((currentIndex + 1) / Math.max(totalQuestions, 1)) * 100)}%` }}
          />
        </div>
      </div>

      <div className="mx-auto w-full max-w-xl flex-1 overflow-y-auto px-6 py-8">
        {view === "taking" ? (
          <QuestionStep attempt={attempt} index={currentIndex} subdomain={subdomain} onAnswer={handleAnswer} />
        ) : (
          <ReviewScreen attempt={attempt} onJump={(i) => { setCurrentIndex(i); setView("taking"); }} onSubmit={handleSubmit} submitting={submitting} />
        )}
      </div>

      {view === "taking" && (
        <div className="mt-auto flex flex-col gap-4 border-t border-border px-6 py-4">
          <QuestionNavigator attempt={attempt} currentIndex={currentIndex} onJump={setCurrentIndex} />
          <div className="flex items-center justify-between">
            <Button type="button" variant="secondary" disabled={currentIndex === 0} onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}>
              Previous
            </Button>
            {currentIndex < totalQuestions - 1 ? (
              <Button type="button" onClick={() => setCurrentIndex((i) => Math.min(totalQuestions - 1, i + 1))}>
                Next
              </Button>
            ) : (
              <Button type="button" onClick={() => setView("review")}>
                Review &amp; submit
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
