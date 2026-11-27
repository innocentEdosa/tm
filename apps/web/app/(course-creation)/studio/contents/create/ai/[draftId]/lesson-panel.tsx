"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { CheckCircle2, Plus, RefreshCw, Trash2, Video } from "lucide-react";
import { Button } from "@tm/ui";
import {
  fetchLesson,
  regenerateLesson,
  type DraftLessonDetail,
  saveLesson,
  setScriptApproved,
  type CourseDraft,
  type DraftLessonSummary,
  type LessonContent,
  type OutlineLesson,
  type QuizQuestion,
} from "@/lib/ai-course-drafts";

// Tiptap/ProseMirror is heavy — code-split, same as the manual create page.
const RichTextEditor = dynamic(() => import("@tm/ui").then((mod) => mod.RichTextEditor), {
  ssr: false,
  loading: () => <div className="h-[200px] animate-pulse rounded-lg border border-border bg-slate-50" />,
});

const WORDS_PER_MINUTE = 130;

/** One lesson's full content. Cached for the life of the page and refreshed only by our own actions
 * (save, approve, rewrite) — never by a window refocus — so switching between lessons is instant instead
 * of collapsing the panel to a placeholder while the next one downloads (which made the page jump). */
export function lessonQueryOptions(subdomain: string, draftId: string, lessonKey: string) {
  return {
    queryKey: ["ai-course-draft-lesson", subdomain, draftId, lessonKey] as const,
    queryFn: () => fetchLesson(subdomain, draftId, lessonKey),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  };
}

/** Keeps the cached copy in step with a change this panel just made. */
function patchCachedLesson(queryClient: QueryClient, subdomain: string, draftId: string, lessonKey: string, update: Partial<DraftLessonDetail>) {
  queryClient.setQueryData<DraftLessonDetail>(lessonQueryOptions(subdomain, draftId, lessonKey).queryKey, (old) => (old ? { ...old, ...update } : old));
}

/** One lesson in the review step: read it, edit it (autosaved), rewrite it with a note, and — for a
 * video script — approve it. Remounted by the parent whenever the lesson's status changes, so a
 * finished rewrite always loads fresh. */
export default function LessonPanel({
  subdomain,
  draft,
  lesson,
  label,
  summary,
  onChanged,
}: {
  subdomain: string;
  draft: CourseDraft;
  lesson: OutlineLesson;
  label: string;
  summary: DraftLessonSummary;
  onChanged: () => Promise<unknown>;
}) {
  const isScript = draft.kind === "video" && lesson.kind === "content";
  const queryClient = useQueryClient();
  const detail = useQuery({ ...lessonQueryOptions(subdomain, draft.id, lesson.key), enabled: summary.status === "ready" });

  // Starts from the cached copy when there is one, so a revisited lesson paints its content on the very
  // first render rather than after an empty frame.
  const [content, setContent] = useState<LessonContent | null>(() => detail.data?.content ?? null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [approved, setApproved] = useState(summary.scriptApproved);
  const [busy, setBusy] = useState(false);
  const [showRewrite, setShowRewrite] = useState(false);
  const [note, setNote] = useState("");
  const dirty = useRef(false);
  const latest = useRef<LessonContent | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  latest.current = content;

  useEffect(() => {
    if (detail.data?.content && content === null) setContent(detail.data.content);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.data]);

  async function flush(): Promise<boolean> {
    if (!dirty.current || !latest.current) return true;
    if (timer.current) clearTimeout(timer.current);
    setSaveState("saving");
    try {
      await saveLesson(subdomain, draft.id, lesson.key, latest.current);
      patchCachedLesson(queryClient, subdomain, draft.id, lesson.key, { content: latest.current, scriptApproved: false });
      dirty.current = false;
      setApproved(false); // any edit withdraws a script's approval, server-side too
      setSaveError(null);
      setSaveState("saved");
      return true;
    } catch (err) {
      setSaveError((err as Error).message);
      setSaveState("error");
      return false;
    }
  }

  function edit(next: LessonContent) {
    setContent(next);
    dirty.current = true;
    setSaveState("idle");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush().then((ok) => ok && onChanged()), 1500);
  }

  // Leaving the lesson (another one selected, page left) saves any pending edit rather than losing it.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (dirty.current && latest.current) {
        const unsaved = latest.current;
        void saveLesson(subdomain, draft.id, lesson.key, unsaved)
          .then(() => patchCachedLesson(queryClient, subdomain, draft.id, lesson.key, { content: unsaved, scriptApproved: false }))
          .catch(() => undefined);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  async function rewrite() {
    setBusy(true);
    setError(null);
    try {
      dirty.current = false; // the rewrite replaces whatever was being typed
      if (timer.current) clearTimeout(timer.current);
      await regenerateLesson(subdomain, draft.id, lesson.key, note);
      queryClient.removeQueries({ queryKey: lessonQueryOptions(subdomain, draft.id, lesson.key).queryKey });
      setShowRewrite(false);
      setNote("");
      await onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleApproval(next: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (!(await flush())) return;
      await setScriptApproved(subdomain, draft.id, lesson.key, next);
      setApproved(next);
      patchCachedLesson(queryClient, subdomain, draft.id, lesson.key, { scriptApproved: next });
      await onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const header = (
    <div className="mb-4">
      <p className="text-xs text-muted">
        {lesson.kind === "assessment" ? "Quiz" : isScript ? "Video script" : "Lesson"} {label}
      </p>
      <h3 className="text-lg font-semibold text-primary">{lesson.title}</h3>
      {lesson.description && <p className="text-sm text-muted">{lesson.description}</p>}
    </div>
  );

  if (summary.status === "generating" || summary.status === "pending") {
    return (
      <section className="min-h-[28rem] rounded-lg border border-border bg-white p-6">
        {header}
        <div className="flex items-center gap-3 rounded-lg bg-slate-50 p-4 text-sm text-secondary">
          {summary.status === "generating" ? <span className="btn-spinner text-cta" aria-hidden="true" /> : null}
          {summary.status === "generating" ? "The AI is writing this now…" : "Waiting to be written."}
        </div>
      </section>
    );
  }

  if (summary.status === "failed") {
    return (
      <section className="min-h-[28rem] rounded-lg border border-red-200 bg-white p-6">
        {header}
        <p className="banner-error mb-4">{summary.errorMessage ?? "This lesson couldn't be written."}</p>
        {error && <p className="banner-error mb-4">{error}</p>}
        <Button isLoading={busy} onClick={rewrite}>
          <RefreshCw className="h-4 w-4" />
          Try again
        </Button>
      </section>
    );
  }

  if (!content) {
    return (
      <section className="min-h-[28rem] rounded-lg border border-border bg-white p-6">
        {header}
        {detail.isError ? <p className="banner-error">{(detail.error as Error).message}</p> : <div className="h-40 animate-pulse rounded-lg bg-slate-50" />}
      </section>
    );
  }

  return (
    <section className="min-h-[28rem] rounded-lg border border-border bg-white p-6">
      {header}
      {(error || saveError) && <p className="banner-error mb-4">{error ?? saveError}</p>}

      {content.kind === "video" && <ScriptEditor script={content.script} onChange={(script) => edit({ kind: "video", script })} />}
      {(content.kind === "article" || content.kind === "interactive" || content.kind === "scenario") && (
        <div className="flex flex-col gap-4">
          <RichTextEditor variant="article" defaultValue={content.body} placeholder="Lesson content…" onChange={(body) => edit({ ...content, body })} />
          {content.kind === "interactive" && (
            <p className="rounded-lg bg-slate-50 p-3 text-sm text-secondary">
              Includes {content.blocks.length} interactive block{content.blocks.length === 1 ? "" : "s"}
              {blockTypes(content.blocks) ? ` (${blockTypes(content.blocks)})` : ""}. Fine-tune them in the course editor after you create the course.
            </p>
          )}
          {content.kind === "scenario" && <p className="rounded-lg bg-slate-50 p-3 text-sm text-secondary">Includes a branching scenario. Fine-tune it in the course editor after you create the course.</p>}
        </div>
      )}
      {content.kind === "assessment" && <QuizEditor questions={content.questions} onChange={(questions) => edit({ kind: "assessment", questions })} />}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
        <div className="flex items-center gap-3">
          {isScript &&
            (approved ? (
              <>
                <span className="flex items-center gap-1.5 text-sm font-medium text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  Script approved
                </span>
                <button type="button" className="cursor-pointer text-sm text-secondary underline hover:text-primary" disabled={busy} onClick={() => toggleApproval(false)}>
                  Withdraw approval
                </button>
              </>
            ) : (
              <Button size="sm" isLoading={busy} onClick={() => toggleApproval(true)}>
                <Video className="h-4 w-4" />
                Approve this script
              </Button>
            ))}
          <span className="text-xs text-muted">{saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : dirty.current ? "Unsaved changes…" : ""}</span>
        </div>
        <button type="button" className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary" onClick={() => setShowRewrite((v) => !v)}>
          <RefreshCw className="h-4 w-4" />
          Rewrite with AI
        </button>
      </div>

      {showRewrite && (
        <div className="mt-4 flex flex-col gap-3 rounded-lg bg-slate-50 p-4">
          <p className="text-sm text-secondary">Describe what you&apos;d like to change, or leave blank to start fresh. This will replace the current version{isScript ? " and withdraw its approval" : ""}.</p>
          <textarea className="field-input" rows={2} placeholder="e.g. Make it shorter and add a retail example" value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => setShowRewrite(false)} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={rewrite} isLoading={busy}>
              Rewrite
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function blockTypes(blocks: unknown[]): string {
  const types = new Set(blocks.map((b) => (b as { type?: string }).type).filter(Boolean) as string[]);
  return [...types].map((t) => t.replace(/_/g, " ")).join(", ");
}

function ScriptEditor({ script, onChange }: { script: string; onChange: (script: string) => void }) {
  const words = script.trim().split(/\s+/).filter(Boolean).length;
  const minutes = words / WORDS_PER_MINUTE;
  return (
    <div>
      <label className="field-label" htmlFor="script-editor">
        What the presenter will say
      </label>
      <textarea id="script-editor" className="field-input font-sans leading-relaxed" rows={14} value={script} onChange={(e) => onChange(e.target.value)} />
      <p className="mt-1 text-xs text-muted">
        {words} words · about {minutes < 1 ? "under a minute" : `${minutes.toFixed(1)} minutes`} spoken. Plain text only — formatting is removed before the video is made.
      </p>
    </div>
  );
}

function QuizEditor({ questions, onChange }: { questions: QuizQuestion[]; onChange: (questions: QuizQuestion[]) => void }) {
  function patch(index: number, update: Partial<QuizQuestion>) {
    onChange(questions.map((q, i) => (i === index ? { ...q, ...update } : q)));
  }
  return (
    <div className="flex flex-col gap-4">
      {questions.map((question, qi) => (
        <div key={qi} className="rounded-lg border border-border p-4">
          <div className="mb-2 flex items-start justify-between gap-3">
            <span className="mt-1 text-xs font-semibold text-muted">
              Question {qi + 1} · {question.type.replace(/_/g, " ")}
            </span>
            <button type="button" aria-label={`Remove question ${qi + 1}`} disabled={questions.length <= 1} className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30" onClick={() => onChange(questions.filter((_, i) => i !== qi))}>
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
          <textarea aria-label={`Question ${qi + 1} text`} className="field-input mb-3" rows={2} value={question.text} onChange={(e) => patch(qi, { text: e.target.value })} />
          {question.type === "true_false" ? (
            <div className="flex gap-4">
              {["true", "false"].map((value) => (
                <label key={value} className="flex cursor-pointer items-center gap-2 text-sm text-primary">
                  <input type="radio" name={`q${qi}-answer`} checked={question.correctAnswer === value} onChange={() => patch(qi, { correctAnswer: value })} />
                  {value === "true" ? "True" : "False"}
                  {question.correctAnswer === value && <span className="text-xs text-emerald-700">(correct)</span>}
                </label>
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {(question.choices ?? []).map((choice, ci) => (
                <div key={ci} className="flex items-center gap-2">
                  <input type="radio" aria-label={`Mark choice ${ci + 1} of question ${qi + 1} as correct`} name={`q${qi}-answer`} checked={choice !== "" && question.correctAnswer === choice} onChange={() => patch(qi, { correctAnswer: choice })} />
                  <input
                    aria-label={`Question ${qi + 1} choice ${ci + 1}`}
                    className="field-input"
                    value={choice}
                    onChange={(e) => {
                      const choices = (question.choices ?? []).map((c, i) => (i === ci ? e.target.value : c));
                      patch(qi, { choices, correctAnswer: question.correctAnswer === choice ? e.target.value : question.correctAnswer });
                    }}
                  />
                  <button type="button" aria-label={`Remove choice ${ci + 1}`} disabled={(question.choices ?? []).length <= 2} className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30" onClick={() => patch(qi, { choices: (question.choices ?? []).filter((_, i) => i !== ci), correctAnswer: question.correctAnswer === choice ? "" : question.correctAnswer })}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {(question.choices ?? []).length < 6 && (
                <button type="button" className="flex w-fit cursor-pointer items-center gap-1 text-sm font-medium text-cta hover:underline" onClick={() => patch(qi, { choices: [...(question.choices ?? []), ""] })}>
                  <Plus className="h-3.5 w-3.5" />
                  Add choice
                </button>
              )}
            </div>
          )}
          <input aria-label={`Question ${qi + 1} explanation`} className="field-input mt-3 text-sm" placeholder="Why this answer is correct (shown after answering)" value={question.explanation ?? ""} onChange={(e) => patch(qi, { explanation: e.target.value })} />
        </div>
      ))}
      <Button variant="secondary" size="sm" onClick={() => onChange([...questions, { type: "multiple_choice", text: "", choices: ["", "", "", ""], correctAnswer: "" }])}>
        <Plus className="h-4 w-4" />
        Add question
      </Button>
    </div>
  );
}
