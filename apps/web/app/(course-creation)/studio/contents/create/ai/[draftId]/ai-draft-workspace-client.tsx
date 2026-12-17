"use client";

import { useStudioMode } from "@/lib/studio-mode";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronLeft, Trash2 } from "lucide-react";
import { Button } from "@tm/ui";
import { deleteDraft, fetchDraft, regenerateOutline, type CourseDraft } from "@/lib/ai-course-drafts";
import { ObjectivesSection, OverviewSection } from "./outline-sections";
import { CurriculumEditor } from "./curriculum-editor";
import SettingsSection from "./settings-section";
import ContentStage from "./content-stage";
import { useOutlineEditor } from "./use-outline-editor";
import { SubdomainProvider } from "@/lib/subdomain-context";
import { CourseEditorApiProvider } from "@/lib/course-editor-context";
import { tenantCourseEditorApi, platformCourseEditorApi } from "@/lib/course-editor-adapter";

type Tab = "overview" | "objectives" | "curriculum" | "settings";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Course Overview" },
  { id: "objectives", label: "Course Objectives" },
  { id: "curriculum", label: "Curriculum" },
  { id: "settings", label: "Settings" },
];

/** Polling is only on while something is actually running server-side — an idle draft costs nothing. */
function isBusy(draft: CourseDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.status === "outline_generating" || draft.status === "content_generating" || draft.status === "creating") return true;
  return Object.values(draft.lessons).some((lesson) => lesson.status === "generating");
}

/** The outline exists (and can be viewed) in these states; before it, and while the course is being
 * created, there is nothing to put in the tabs. */
function hasOutline(draft: CourseDraft): boolean {
  return Boolean(draft.outline) && (draft.status === "outline_ready" || draft.status === "content_generating" || draft.status === "content_ready");
}

/** The Overview tab reuses the manual create page's thumbnail panel and category picker, which read the
 * tenant subdomain and the course-editor API from context — so this page provides the same two. */
export default function AiDraftWorkspaceClient({ subdomain, draftId }: { subdomain: string; draftId: string }) {
  const api = useStudioMode().mode === "platform" ? platformCourseEditorApi() : tenantCourseEditorApi(subdomain);
  return (
    <SubdomainProvider subdomain={subdomain}>
      <CourseEditorApiProvider api={api}>
        <AiDraftWorkspace subdomain={subdomain} draftId={draftId} />
      </CourseEditorApiProvider>
    </SubdomainProvider>
  );
}

function AiDraftWorkspace({ subdomain, draftId }: { subdomain: string; draftId: string }) {
  const router = useRouter();
  const { paths, hasAssignments, mode } = useStudioMode();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const queryKey = ["ai-course-draft", subdomain, draftId];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchDraft(subdomain, draftId),
    refetchInterval: (q) => (isBusy(q.state.data) ? 2500 : false),
    // The whole point of a saved draft is that the user can switch tabs while the AI works — keep
    // polling in a background tab so the result is already there when they come back.
    refetchIntervalInBackground: true,
    retry: (count, err) => !/not found/i.test((err as Error).message) && count < 2,
  });
  const draft = query.data;

  useEffect(() => {
    if (draft?.status === "completed" && draft.courseId) router.replace(paths.edit(draft.courseId, hasAssignments ? "settings" : "curriculum"));
  }, [draft?.status, draft?.courseId, router, paths, hasAssignments]);

  function refresh() {
    return queryClient.invalidateQueries({ queryKey });
  }

  async function discard() {
    setDiscarding(true);
    try {
      await deleteDraft(subdomain, draftId);
      await queryClient.invalidateQueries({ queryKey: ["ai-course-drafts"] });
      router.push(paths.list);
    } catch {
      setDiscarding(false);
    }
  }

  if (query.isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-surface p-6 text-center">
        <p className="text-base font-semibold text-primary">This draft couldn&apos;t be opened</p>
        <p className="max-w-md text-sm text-muted">{(query.error as Error).message}. It may have been discarded or belong to someone else.</p>
        <Button onClick={() => router.push(paths.createAi)}>Start a new AI course</Button>
      </div>
    );
  }
  if (!draft) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface">
        <span className="btn-spinner text-slate-400" aria-label="Loading" />
      </div>
    );
  }

  const ready = hasOutline(draft);
  // Land on the Curriculum tab once lessons exist (that is where the work is), on Overview before.
  const activeTab: Tab = tab ?? (draft.status === "outline_ready" || !ready ? "overview" : "curriculum");
  const activeIndex = TABS.findIndex((t) => t.id === activeTab);

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      {/* Same three-column header and tab row as the manual create page (`create-course-client.tsx`):
          "Courses" pinned to the left edge, title + tabs in a 72rem column, actions on the right edge. */}
      <div className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="grid grid-cols-1 items-start lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)]">
          <div className="flex items-center py-4 pl-6">
            <button type="button" onClick={() => router.push(paths.list)} className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary">
              <ChevronLeft className="h-4 w-4" />
              {mode === "platform" ? "Course Marketplace" : "Courses"}
            </button>
          </div>

          <div className="min-w-0 px-8">
            <div className="min-w-0 py-4">
              <h1 className="truncate text-xl font-bold text-primary">{draft.title}</h1>
              <p className="truncate text-sm text-muted">AI-assisted draft · saved automatically. You can leave and come back to it any time.</p>
            </div>
            <div className="overflow-x-auto">
              <div className="flex min-w-max items-center">
                {TABS.map((item, index) => {
                  const completed = index < activeIndex;
                  const active = index === activeIndex;
                  return (
                    <div key={item.id} className="flex items-center last:flex-none">
                      <button
                        type="button"
                        aria-label={`Go to ${item.label}`}
                        aria-current={active}
                        disabled={!ready}
                        onClick={() => setTab(item.id)}
                        title={ready ? item.label : "Available once the outline is ready"}
                        className={`-mb-px flex shrink-0 cursor-pointer items-center gap-2 border-b-2 pb-3 transition-opacity disabled:cursor-not-allowed disabled:opacity-60 ${active ? "border-cta" : "border-transparent"}`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                            completed || active ? "bg-cta text-white" : "border border-border bg-white text-muted"
                          }`}
                        >
                          {completed ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : index + 1}
                        </span>
                        <span className={`whitespace-nowrap text-sm font-medium ${active ? "text-primary" : completed ? "text-secondary" : "text-muted"}`}>{item.label}</span>
                      </button>
                      {index < TABS.length - 1 && <span className={`mx-3 mb-3 h-px w-8 shrink-0 self-center sm:w-16 ${completed ? "bg-cta" : "bg-border"}`} aria-hidden="true" />}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 py-4 pr-6">
            {confirmDiscard ? (
              <span className="flex items-center gap-2 text-sm">
                <span className="text-secondary">Discard this draft?</span>
                <Button size="sm" variant="secondary" onClick={() => setConfirmDiscard(false)} disabled={discarding}>
                  Keep
                </Button>
                <Button size="sm" onClick={discard} isLoading={discarding} className="!bg-red-600 hover:!bg-red-700">
                  Discard
                </Button>
              </span>
            ) : (
              <button type="button" onClick={() => setConfirmDiscard(true)} className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-red-600">
                <Trash2 className="h-4 w-4" />
                Discard
              </button>
            )}
          </div>
        </div>
      </div>

      <main className="mx-auto w-full max-w-6xl flex-1 px-8 pt-8">
        {draft.status === "outline_generating" && (
          <ProgressCard title="Writing your outline" body="Your course modules and lessons are being created based on your answers. This usually takes less than a minute. You can leave this page and come back later — your progress will be saved." />
        )}

        {draft.status === "failed" && (
          <FailureCard
            message={draft.errorMessage}
            onRetry={async () => {
              if (draft.failedStage === "outline") {
                await regenerateOutline(subdomain, draftId, "");
                await refresh();
              }
            }}
            onRestart={() => router.push(paths.createAi)}
            canRetry={draft.failedStage === "outline"}
          />
        )}

        {draft.status === "creating" && <ProgressCard title="Creating your course" body="Putting everything together…" />}

        {ready && <OutlineWorkspace key={draft.id} subdomain={subdomain} draft={draft} tab={activeTab} setTab={setTab} onRefresh={refresh} />}
      </main>
    </div>
  );
}

/**
 * The four tabs' content. Holds the single editable copy of the outline (so an edit on Course Overview
 * is still there on Curriculum) and stays mounted while the user moves between tabs. Curriculum is
 * where the AI work happens: the outline editor first, then — once the lessons are written — the
 * lesson review, with the same actions as before.
 */
function OutlineWorkspace({ subdomain, draft, tab, setTab, onRefresh }: { subdomain: string; draft: CourseDraft; tab: Tab; setTab: (tab: Tab) => void; onRefresh: () => Promise<unknown> }) {
  const editor = useOutlineEditor(subdomain, draft, () => void onRefresh());
  const [editingStructure, setEditingStructure] = useState(false);
  // The server refuses outline edits while lessons are being written, so the fields are read-only then.
  const locked = draft.status === "content_generating";
  const index = TABS.findIndex((t) => t.id === tab);

  const footer = (
    <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-white">
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-6 py-3">
        <p className="text-xs text-muted">
          {locked ? "Lessons are being written — details are locked until they finish." : editor.saveError ? <span className="text-red-600">{editor.saveError}</span> : editor.saveState === "saving" ? "Saving…" : editor.saveState === "saved" ? "All changes saved" : ""}
        </p>
        <div className="flex items-center gap-3">
          {index > 0 && (
            <button type="button" onClick={() => setTab(TABS[index - 1].id)} className="flex cursor-pointer items-center gap-1 px-2 text-sm font-medium text-secondary hover:text-primary">
              <ChevronLeft className="h-4 w-4" />
              Back
            </button>
          )}
          {index < TABS.length - 1 && (
            <Button size="sm" onClick={() => setTab(TABS[index + 1].id)}>
              Continue
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  if (tab === "overview")
    return (
      <>
        <OverviewSection editor={editor} locked={locked} draft={draft} subdomain={subdomain} onRefresh={onRefresh} />
        {footer}
      </>
    );
  if (tab === "objectives")
    return (
      <>
        <ObjectivesSection editor={editor} locked={locked} />
        {footer}
      </>
    );
  if (tab === "settings")
    return (
      <>
        <SettingsSection draft={draft} />
        {footer}
      </>
    );

  // Curriculum
  if (draft.status === "outline_ready" || editingStructure) {
    return (
      <CurriculumEditor
        subdomain={subdomain}
        draft={draft}
        editor={editor}
        onRefresh={onRefresh}
        onStartWriting={async () => {
          setEditingStructure(false);
          await onRefresh();
        }}
        onBack={draft.status === "outline_ready" ? null : () => setEditingStructure(false)}
      />
    );
  }
  return <ContentStage subdomain={subdomain} draft={draft} onRefresh={onRefresh} onEditOutline={() => setEditingStructure(true)} />;
}

function ProgressCard({ title, body }: { title: string; body: string }) {
  return (
    <div className="mx-auto flex max-w-xl flex-col items-center gap-4 rounded-lg border border-border bg-white p-10 text-center">
      <span className="btn-spinner text-cta" aria-hidden="true" />
      <p className="text-base font-semibold text-primary">{title}</p>
      <p className="text-sm text-muted">{body}</p>
    </div>
  );
}

function FailureCard({ message, canRetry, onRetry, onRestart }: { message: string | null; canRetry: boolean; onRetry: () => Promise<void>; onRestart: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="mx-auto flex max-w-xl flex-col items-center gap-4 rounded-lg border border-red-200 bg-white p-10 text-center">
      <p className="text-base font-semibold text-primary">This didn&apos;t work</p>
      <p className="text-sm text-secondary">{message ?? "Something went wrong."}</p>
      {error && <p className="banner-error">{error}</p>}
      <div className="flex gap-3">
        <Button variant="secondary" onClick={onRestart}>
          Change my answers
        </Button>
        {canRetry && (
          <Button
            isLoading={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onRetry();
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
