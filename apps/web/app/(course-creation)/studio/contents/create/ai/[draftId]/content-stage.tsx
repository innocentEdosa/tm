"use client";

import { useStudioMode } from "@/lib/studio-mode";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight, Clock, Loader2, Pencil } from "lucide-react";
import { Button } from "@tm/ui";
import { approveAllScripts, createCourseFromDraft, fetchDraftVideoEstimate, generateContent, type CourseDraft, type DraftLessonSummary, type OutlineLesson } from "@/lib/ai-course-drafts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import LessonPanel, { lessonQueryOptions } from "./lesson-panel";
import VideoCostPanel from "./video-cost-panel";

function summaryFor(draft: CourseDraft, key: string): DraftLessonSummary {
  return draft.lessons[key] ?? { status: "pending", errorMessage: null, scriptApproved: false, hasContent: false };
}

function StatusIcon({ status, approved, video }: { status: DraftLessonSummary["status"]; approved: boolean; video: boolean }) {
  if (status === "generating") return <Loader2 className="h-4 w-4 animate-spin text-cta" aria-label="Writing" />;
  if (status === "failed") return <AlertTriangle className="h-4 w-4 text-red-600" aria-label="Failed" />;
  if (status === "pending") return <Clock className="h-4 w-4 text-slate-400" aria-label="Waiting" />;
  if (video) return approved ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-label="Approved" /> : <Pencil className="h-4 w-4 text-amber-600" aria-label="Needs approval" />;
  return <Check className="h-4 w-4 text-emerald-600" aria-label="Ready" />;
}

/** A short word for states the icon alone doesn't make obvious. Nothing for a plain ready lesson. */
function statusText(status: DraftLessonSummary["status"], approved: boolean, video: boolean): { text: string; className: string } | null {
  if (status === "generating") return { text: "Writing…", className: "text-cta" };
  if (status === "failed") return { text: "Failed", className: "text-red-600" };
  if (status === "pending") return { text: "Waiting", className: "text-muted" };
  if (video) return approved ? { text: "Approved", className: "text-emerald-700" } : { text: "Needs approval", className: "text-amber-700" };
  return null;
}

/**
 * Step 3 — the lessons are written (in the background, a few at a time) and the user reviews them.
 * Each lesson can be edited by hand or rewritten with a note; for video courses every script must be
 * approved before the course can be created, because creating it is what starts the (billable) renders.
 */
export default function ContentStage({ subdomain, draft, onRefresh, onEditOutline }: { subdomain: string; draft: CourseDraft; onRefresh: () => Promise<unknown>; onEditOutline: () => void }) {
  const router = useRouter();
  const { paths, hasAssignments } = useStudioMode();
  const queryClient = useQueryClient();
  const outline = draft.outline!;
  const isVideo = draft.kind === "video";
  const allLessons: { lesson: OutlineLesson; moduleIndex: number; lessonIndex: number }[] = outline.modules.flatMap((m, moduleIndex) => m.lessons.map((lesson, lessonIndex) => ({ lesson, moduleIndex, lessonIndex })));
  const [selectedKey, setSelectedKey] = useState<string>(allLessons[0]?.lesson.key ?? "");
  const panelRef = useRef<HTMLDivElement>(null);

  /** Switching lessons while scrolled down a long one lands at the top of the new lesson — otherwise a
   * shorter page would clamp the scroll position and the view would jump somewhere arbitrary. Runs after
   * the new lesson has rendered; skipped on first load. */
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const top = panelRef.current?.getBoundingClientRect().top;
    const stickyHeader = 130; // the page header + tabs
    if (top !== undefined && top < stickyHeader) window.scrollBy({ top: top - stickyHeader - 16 });
  }, [selectedKey]);

  // Only the module being worked in is open — a long course is otherwise a wall of rows.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(outline.modules[0] ? [outline.modules[0].key] : []));
  const [busy, setBusy] = useState<null | "approve" | "generate" | "create">(null);
  const [error, setError] = useState<string | null>(null);

  const total = allLessons.length;
  const statuses = allLessons.map(({ lesson }) => summaryFor(draft, lesson.key));
  const ready = statuses.filter((s) => s.status === "ready").length;
  const generating = statuses.filter((s) => s.status === "generating").length;
  const failed = statuses.filter((s) => s.status === "failed").length;
  const pending = statuses.filter((s) => s.status === "pending").length;
  const scripts = allLessons.filter(({ lesson }) => lesson.kind === "content");
  const unapproved = isVideo ? scripts.filter(({ lesson }) => !summaryFor(draft, lesson.key).scriptApproved).length : 0;
  const stillWriting = draft.status === "content_generating" || generating > 0;
  // What the renders will cost. Refetched whenever the scripts could have changed (lessons finishing, an
  // edit withdrawing approval) — the key carries that, so there is no stale number next to "Create course".
  const videoEstimate = useQuery({
    queryKey: ["ai-course-draft-video-estimate", subdomain, draft.id, ready, unapproved, draft.updatedAt],
    queryFn: () => fetchDraftVideoEstimate(subdomain, draft.id),
    enabled: isVideo && ready > 0,
    refetchOnWindowFocus: false,
  });
  // Load every finished lesson in the background (a few at a time), so opening one shows it at once instead
  // of swapping the panel for a placeholder and back — that resize is what made the page jump.
  const readyKeys = allLessons.filter(({ lesson }) => summaryFor(draft, lesson.key).status === "ready").map(({ lesson }) => lesson.key).join(",");
  useEffect(() => {
    const keys = readyKeys ? readyKeys.split(",") : [];
    let cancelled = false;
    (async () => {
      for (let i = 0; i < keys.length && !cancelled; i += 3) {
        await Promise.all(keys.slice(i, i + 3).map((key) => queryClient.prefetchQuery(lessonQueryOptions(subdomain, draft.id, key)).catch(() => undefined)));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [readyKeys, subdomain, draft.id, queryClient]);

  const allExpanded = outline.modules.length > 0 && outline.modules.every((m) => expanded.has(m.key));

  const blocker =
    stillWriting
      ? "Lessons are still being written…"
      : failed + pending > 0
        ? `${failed + pending} lesson${failed + pending === 1 ? " needs" : "s need"} to be written`
        : unapproved > 0
          ? `${unapproved} script${unapproved === 1 ? "" : "s"} still need${unapproved === 1 ? "s" : ""} your approval`
          : videoEstimate.data?.wouldExceed
            ? "The estimated video cost is over your monthly video budget"
            : null;

  async function run(kind: "approve" | "generate" | "create", fn: () => Promise<void>) {
    setError(null);
    setBusy(kind);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const selected = allLessons.find(({ lesson }) => lesson.key === selectedKey) ?? allLessons[0];

  return (
    <div className="flex flex-col gap-4 pb-24">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-primary">{isVideo ? "Review lessons and approve scripts" : "Review your lessons"}</h2>
          <p className="text-sm text-muted">
            {isVideo
              ? "Read each narration script, edit it if you like, then approve it. No video is made until every script is approved and you create the course."
              : "Open any lesson to read it, edit it, or ask the AI to rewrite it. Nothing becomes a course until you create it."}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={onEditOutline} disabled={stillWriting}>
          Edit curriculum
        </Button>
      </div>

      {stillWriting && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 p-4">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="font-medium text-sky-900">Writing your lessons — {ready} of {total} done</span>
            <span className="text-sky-700">You can open finished lessons while the rest are written, or leave and come back.</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-sky-100">
            <div className="h-full rounded-full bg-sky-500 transition-all" style={{ width: `${total === 0 ? 0 : Math.round((ready / total) * 100)}%` }} />
          </div>
        </div>
      )}

      {error && <p className="banner-error">{error}</p>}

      {isVideo && <VideoCostPanel data={videoEstimate.data} loading={videoEstimate.isLoading} />}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <nav aria-label="Lessons" className="overflow-hidden rounded-lg border border-border bg-white lg:sticky lg:top-40 lg:max-h-[calc(100vh-13rem)] lg:self-start lg:overflow-y-auto">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <p className="text-sm font-semibold text-primary">Course content</p>
            <button
              type="button"
              className="cursor-pointer text-xs font-medium text-cta hover:underline"
              onClick={() => setExpanded(allExpanded ? new Set() : new Set(outline.modules.map((m) => m.key)))}
            >
              {allExpanded ? "Collapse all" : "Expand all"}
            </button>
          </div>
          {outline.modules.map((module, mi) => {
            const open = expanded.has(module.key);
            const moduleStatuses = module.lessons.map((l) => summaryFor(draft, l.key));
            const moduleReady = moduleStatuses.filter((x) => x.status === "ready").length;
            const moduleWriting = moduleStatuses.some((x) => x.status === "generating");
            const moduleFailed = moduleStatuses.some((x) => x.status === "failed");
            return (
              <div key={module.key} className="border-b border-border last:border-b-0">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(module.key)) next.delete(module.key);
                      else next.add(module.key);
                      return next;
                    })
                  }
                  className="flex w-full cursor-pointer items-start gap-2.5 px-4 py-3.5 text-left hover:bg-slate-50"
                >
                  {open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-secondary" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />}
                  <span className="min-w-0 flex-1 text-sm font-semibold leading-snug text-primary">
                    <span className="mr-1.5 font-normal text-muted">{mi + 1}.</span>
                    {module.title}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-xs text-muted">
                    {moduleWriting && <Loader2 className="h-3.5 w-3.5 animate-spin text-cta" aria-label="Writing" />}
                    {moduleFailed && !moduleWriting && <AlertTriangle className="h-3.5 w-3.5 text-red-600" aria-label="Has a failed lesson" />}
                    {moduleReady}/{module.lessons.length}
                  </span>
                </button>
                {open && (
                  <ul className="pb-2">
                    {module.lessons.map((lesson, li) => {
                      const summary = summaryFor(draft, lesson.key);
                      const active = lesson.key === selected?.lesson.key;
                      const video = isVideo && lesson.kind === "content";
                      const note = statusText(summary.status, summary.scriptApproved, video);
                      return (
                        <li key={lesson.key}>
                          <button
                            type="button"
                            onClick={() => setSelectedKey(lesson.key)}
                            aria-current={active}
                            className={`flex w-full cursor-pointer items-start gap-3 border-l-2 py-2.5 pr-4 pl-[2.375rem] text-left ${
                              active ? "border-cta bg-cta/5" : "border-transparent hover:bg-slate-50"
                            }`}
                          >
                            <span className="mt-0.5 shrink-0">
                              <StatusIcon status={summary.status} approved={summary.scriptApproved} video={video} />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className={`line-clamp-2 text-sm leading-snug ${active ? "font-medium text-primary" : "text-secondary"}`}>{lesson.title}</span>
                              <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                                {mi + 1}.{li + 1} · {lesson.kind === "assessment" ? "Quiz" : video ? "Video script" : "Lesson"}
                                {note && <span className={note.className}>· {note.text}</span>}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </nav>

        {/* A floor on the column's height, so a short lesson (or a placeholder) can never shrink the page below
            the viewport and make the browser clamp the scroll position. */}
        <div ref={panelRef} className="min-h-[calc(100vh-16rem)] min-w-0">
          {selected && (
            <LessonPanel
              key={`${selected.lesson.key}-${summaryFor(draft, selected.lesson.key).status}`}
              subdomain={subdomain}
              draft={draft}
              lesson={selected.lesson}
              label={`${selected.moduleIndex + 1}.${selected.lessonIndex + 1}`}
              summary={summaryFor(draft, selected.lesson.key)}
              onChanged={onRefresh}
            />
          )}
        </div>
      </div>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-3">
          <div className="min-w-0 text-sm">
            <p className={blocker ? "text-amber-700" : "text-emerald-700"}>
              {blocker ?? (isVideo ? "All scripts approved. Creating the course starts the video renders and spends the estimated cost above." : "Everything is written. Ready to create the course.")}
            </p>
            <p className="text-xs text-muted">
              {ready} of {total} lessons ready{isVideo ? ` · ${scripts.length - unapproved} of ${scripts.length} scripts approved` : ""}
            </p>
          </div>
          <div className="flex items-center gap-3">
            {failed + pending > 0 && !stillWriting && (
              <Button
                variant="secondary"
                isLoading={busy === "generate"}
                disabled={busy !== null}
                onClick={() =>
                  run("generate", async () => {
                    await generateContent(subdomain, draft.id);
                    await onRefresh();
                  })
                }
              >
                Write the {failed + pending} missing {failed + pending === 1 ? "lesson" : "lessons"}
              </Button>
            )}
            {isVideo && unapproved > 0 && !stillWriting && failed + pending === 0 && (
              <Button
                variant="secondary"
                isLoading={busy === "approve"}
                disabled={busy !== null}
                onClick={() =>
                  run("approve", async () => {
                    await approveAllScripts(subdomain, draft.id);
                    await onRefresh();
                  })
                }
              >
                Approve all {unapproved} {unapproved === 1 ? "script" : "scripts"}
              </Button>
            )}
            <Button
              isLoading={busy === "create"}
              disabled={blocker !== null || busy !== null}
              title={blocker ?? undefined}
              onClick={() =>
                run("create", async () => {
                  const { courseId } = await createCourseFromDraft(subdomain, draft.id);
                  router.push(paths.edit(courseId, hasAssignments ? "settings" : "curriculum"));
                })
              }
            >
              Create course
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
