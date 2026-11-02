"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronLeft, Eye, Settings as SettingsIcon } from "lucide-react";
import { Badge, Button } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { CourseEditorApiProvider } from "@/lib/course-editor-context";
import { standaloneAssessmentEditorApi } from "@/lib/course-editor-adapter";
import type { ContentItem, ContentStatus } from "@/lib/course-api-types";
import { fetchStandaloneAssessment } from "@/lib/quiz-api-client";
import QuizForm, { type QuizFormTab } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/quiz-form";
import type { AutoSaveStatus } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/use-autosave-content-item";

// Numbered-step wizard tabs, same style as the course editor's own header (`create-course-client.tsx`'s
// `STEPS`) — Results isn't one of these anymore (it moved to its own fullscreen page, reached from the
// Assessment Builder list's row action, mirroring Performance's own split from the course wizard).
const STEPS: { key: QuizFormTab; label: string }[] = [
  { key: "details", label: "Details" },
  { key: "questions", label: "Questions" },
];

/** A reasonable initial guess only — corrected to the header's real measured height (see `headerRef`
 * below) the instant it mounts. Unlike the old fixed two-row header, the numbered-wizard header's
 * height comes from natural text line heights (title/subtitle stack + the step row), not a couple of
 * `h-*` utilities whose sum could just be hardcoded — measuring is more robust than re-deriving that
 * arithmetic by hand every time the header's copy or spacing changes. */
const ASSESSMENT_EDITOR_HEADER_HEIGHT_FALLBACK_PX = 132;

/** Deterministic height reserved for the full-width Save/Publish footer bar below (`py-4` + the
 * `btn-sm` button's own `h-9` + its 1px top border) — same "real height, not a guess" reasoning as
 * `ASSESSMENT_EDITOR_HEADER_HEIGHT_PX`, subtracted from the Questions tab's full-height sidebar so
 * it leaves room for the footer instead of running underneath it. */
export const ASSESSMENT_EDITOR_FOOTER_HEIGHT_PX = 69;

const STATUS_BADGE_VARIANT: Record<ContentStatus, "success" | "warning" | "neutral"> = {
  published: "success",
  draft: "warning",
  archived: "neutral",
};
const STATUS_LABEL: Record<ContentStatus, string> = { published: "Published", draft: "Draft", archived: "Archived" };

function AssessmentEditorInner({ assessmentId, canManage }: { assessmentId: string | null; canManage: boolean }) {
  const subdomain = useSubdomain();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [settingsDrawerOpen, setSettingsDrawerOpen] = useState(false);
  const [quizTab, setQuizTab] = useState<QuizFormTab>("details");
  const [saveStatus, setSaveStatus] = useState<AutoSaveStatus>("idle");
  const saveNowRef = useRef<(() => Promise<void>) | null>(null);

  // See `ASSESSMENT_EDITOR_HEADER_HEIGHT_FALLBACK_PX`'s own doc comment — measured once on mount and
  // kept in sync via `ResizeObserver` rather than hardcoded, since this header's height now comes from
  // natural text line heights, not a couple of fixed `h-*` utilities.
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerHeightPx, setHeaderHeightPx] = useState(ASSESSMENT_EDITOR_HEADER_HEIGHT_FALLBACK_PX);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setHeaderHeightPx(entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Once `QuizForm`'s own autosave creates the row (brand-new assessment), `createdId` takes over as
  // the id of record without a page navigation — the Settings drawer's Assignment section and the
  // URL both need it, but there's no reason to interrupt the admin's flow with a redirect just to
  // pick it up.
  const currentId = assessmentId ?? createdId;

  const itemQuery = useQuery({
    queryKey: ["standalone-assessment", currentId, subdomain],
    queryFn: () => fetchStandaloneAssessment(currentId!, subdomain),
    enabled: !!currentId,
  });

  const statusMutation = useMutation({
    mutationFn: (status: ContentStatus) => tenantFetch(`/content-items/${currentId}`, { method: "PATCH", subdomain, body: { status } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["standalone-assessment", currentId, subdomain] }),
  });

  const editingItem: ContentItem | undefined = itemQuery.data
    ? {
        id: itemQuery.data.id,
        type: "test",
        title: itemQuery.data.title,
        description: itemQuery.data.description,
        payload: itemQuery.data.payload as ContentItem["payload"],
        status: itemQuery.data.status,
        businessObjectiveId: itemQuery.data.businessObjectiveId,
        createdBy: itemQuery.data.createdBy,
        createdAt: itemQuery.data.createdAt,
        updatedBy: itemQuery.data.updatedBy,
        updatedAt: itemQuery.data.updatedAt,
      }
    : undefined;

  const title = editingItem?.title || "New assessment";
  const status = editingItem?.status ?? "draft";

  // Existing assessment, still loading: hold off mounting `QuizForm` until `editingItem` is populated.
  // It reads `editingItem` only in its own `useState` initializers (unchanged from the course-nested
  // quiz editor, where the parent's curriculum data is already loaded before it ever mounts) — mounting
  // it early with `editingItem` still `undefined` would permanently initialize its question list empty.
  // Skipped when `createdId` is already set — the URL just replaced itself from `/new` to `/[id]`
  // right after this same session created it (see `onCreated` below), so `QuizForm` is already mounted
  // with everything that was just saved; briefly unmounting it for `itemQuery` to catch up would only
  // flash a loading screen for no reason; it never applies to a genuine fresh `/[id]` page load, where
  // `createdId` is always null.
  if (assessmentId && !editingItem && !createdId) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface">
        {itemQuery.isError ? <p className="banner-error">Couldn&apos;t load this assessment. Try refreshing.</p> : <p className="text-sm text-muted">Loading…</p>}
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      {/* Same three-column grid / numbered-step wizard header as the course editor
          (`create-course-client.tsx`'s own header + `STEPS` row) — "Assessment Builder" pinned to the
          true left edge, Badge/Preview/Settings pinned to the true right edge, title+subtitle+steps in
          a centered, capped middle column. Only two steps here (no Results — that's its own fullscreen
          page now, reached from the Assessment Builder list, mirroring Performance's own split from
          the course wizard) and no per-step "locked" state (unlike Curriculum/Settings there) — the
          Questions tab has always been reachable before the first save, and still is. */}
      <header ref={headerRef} className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)] items-start">
          <div className="flex items-center py-4 pl-6">
            <button
              type="button"
              onClick={() => router.push("/studio/assessment")}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary"
            >
              <ChevronLeft className="h-4 w-4" />
              Assessment Builder
            </button>
          </div>

          <div className="min-w-0 px-8">
            <div className="min-w-0 py-4">
              <h1 className="truncate text-xl font-bold text-primary">{title}</h1>
              <p className="truncate text-sm text-muted">Create and manage this assessment&apos;s details and questions.</p>
            </div>
            <div className="overflow-x-auto">
              <div className="flex min-w-max items-center">
                {STEPS.map((step, index) => {
                  const completed = STEPS.findIndex((s) => s.key === quizTab) > index;
                  const active = step.key === quizTab;
                  return (
                    <div key={step.key} className="flex items-center last:flex-none">
                      <button
                        type="button"
                        aria-label={`Go to ${step.label}`}
                        aria-current={active}
                        onClick={() => setQuizTab(step.key)}
                        className={`-mb-px flex shrink-0 cursor-pointer items-center gap-2 border-b-2 pb-3 transition-opacity ${
                          active ? "border-cta" : "border-transparent"
                        }`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                            completed || active ? "bg-cta text-white" : "border border-border bg-white text-muted"
                          }`}
                        >
                          {completed ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : index + 1}
                        </span>
                        <span className={`text-sm font-medium whitespace-nowrap ${active ? "text-primary" : completed ? "text-secondary" : "text-muted"}`}>
                          {step.label}
                        </span>
                      </button>
                      {index < STEPS.length - 1 && <span className="mx-3 mb-3 h-px w-8 shrink-0 self-center sm:w-16 bg-border" aria-hidden="true" />}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 py-4 pr-6">
            {/* Kept outside the `canManage` block below (unlike Preview/Settings) — a viewer without
                manage rights should still see the status, only the manager-only actions are gated. */}
            {currentId && <Badge variant={STATUS_BADGE_VARIANT[status]}>{STATUS_LABEL[status]}</Badge>}
            {canManage && (
              <>
                {currentId ? (
                  <a
                    href={`/learning/my-assessments/${currentId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
                  >
                    <Eye className="h-4 w-4" />
                    Preview
                  </a>
                ) : (
                  <span
                    title="Add a title first — preview is available once this assessment is saved"
                    className="flex cursor-not-allowed items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-disabled"
                  >
                    <Eye className="h-4 w-4" />
                    Preview
                  </span>
                )}
                <button
                  type="button"
                  aria-label="Assessment settings"
                  title="Assessment settings"
                  onClick={() => setSettingsDrawerOpen(true)}
                  className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border text-secondary hover:bg-slate-100 hover:text-primary"
                >
                  <SettingsIcon className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {(() => {
        const quizForm = (
          <QuizForm
            courseId="standalone"
            target={{ courseId: "standalone" }}
            editingItem={editingItem}
            onClose={() => router.push("/studio/assessment")}
            onCreated={(id) => {
              setCreatedId(id);
              // Swaps the URL from `/new` to `/[id]` the moment the first autosave actually creates
              // the row, without a full navigation/remount (see the loading-gate comment above) — a
              // reload from this point on lands on `/[id]` and reopens the same draft instead of
              // silently starting a brand-new one (the id-less `/new` URL had no way to know a draft
              // already existed). `replace`, not `push`, so the back button from here goes to the
              // Assessment Builder list, not back to an empty `/new` for an assessment that now exists.
              if (!assessmentId) router.replace(`/studio/assessment/${id}`);
            }}
            canManage={canManage}
            settingsDrawerOpen={settingsDrawerOpen}
            onSettingsDrawerOpenChange={setSettingsDrawerOpen}
            tab={quizTab}
            onTabChange={setQuizTab}
            questionsSidebarTopOffsetPx={headerHeightPx}
            questionsSidebarBottomOffsetPx={ASSESSMENT_EDITOR_FOOTER_HEIGHT_PX}
            contentItemImageUrl={itemQuery.data?.imageUrl ?? null}
            saveNowRef={saveNowRef}
            onSaveStatusChange={setSaveStatus}
          />
        );
        // Questions has its own full-height, full-width sidebar layout (see `quiz-form.tsx`) — every
        // other tab keeps the centered, padded `<main>` column the rest of this app's forms use.
        // `max-w-6xl`, matching the header's own middle-column cap, so Details' content lines up under
        // the title exactly like the course editor's own `<main>` does under its identical header.
        // No `flex-1` here (unlike the course-creation wizard's own footer bar, which this pattern is
        // otherwise copied from) — the Details tab's content is short, and stretching `<main>` to fill
        // the viewport just leaves a dead grey gap between the content card and the floating footer
        // below it. Hugging its own content height instead means the footer sits right after it, close
        // to the content, exactly as it does on the Questions tab's own full-height layout.
        return quizTab === "questions" ? quizForm : <main className="mx-auto w-full max-w-6xl px-8 pt-8 pb-8">{quizForm}</main>;
      })()}

      {/* Same full-width footer frame as the course-creation wizard (`create-course-client.tsx`):
          an edge-to-edge bar pinned to the viewport bottom with just a top border, not a floating
          rounded/shadowed card. No manual Save button — autosave is silent and this status text is
          the only feedback it ever needed; a step wizard's own natural "next" action replaces it on
          Details, and Publish is the only status action left (see `status !== "published"` below,
          covering both draft and archived) now that editing a published assessment auto-reverts it
          to draft instead of needing a manual
          Unpublish (see the API's own `revertCourseForAttachment`/PATCH-route doc comments). */}
      {canManage && (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-white">
          <div className="flex w-full items-center justify-between gap-4 px-6 py-4">
            <div className="flex items-center gap-2 text-sm text-secondary">
              {saveStatus === "saving" ? (
                <>
                  <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />
                  <span>Saving…</span>
                </>
              ) : (
                currentId && (
                  <>
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-green-600 text-white">
                      <Check className="h-2.5 w-2.5" strokeWidth={3} />
                    </span>
                    <span>All changes saved</span>
                  </>
                )
              )}
            </div>
            <div className="flex items-center gap-2">
              {quizTab === "details" ? (
                <Button
                  size="sm"
                  onClick={async () => {
                    // Awaited, not fire-and-forget — see `saveNowRef`'s own doc comment on `QuizForm`.
                    await saveNowRef.current?.();
                    setQuizTab("questions");
                  }}
                  disabled={!currentId}
                  title={!currentId ? "Add a title first — continue once this assessment is saved" : undefined}
                >
                  Continue
                </Button>
              ) : (
                status !== "published" && (
                  <Button
                    size="sm"
                    onClick={async () => {
                      // Awaited so the content-only save's PATCH is fully committed before the
                      // status-change PATCH fires — otherwise the two race, and if the save lands
                      // after Publish commits, the server's own auto-revert-to-draft rule (editing a
                      // published item un-publishes it) mistakes it for a real edit and silently
                      // undoes the publish.
                      await saveNowRef.current?.();
                      statusMutation.mutate("published");
                    }}
                    isLoading={statusMutation.isPending}
                    disabled={!currentId}
                    title={!currentId ? "Add a title first — publishing is available once this assessment is saved" : undefined}
                  >
                    Publish
                  </Button>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Standalone Assessments — the "Create Content → Quiz/Assignment" editor. Lives in its own route
 * group (`(assessment-builder)`, no `layout.tsx`) so it renders full-screen, with none of
 * `(dashboard-shell)`'s sidebar/topbar chrome — same "no shell" pattern as `(course-creation)` and
 * `(course-player)`; only the Assessment Builder's own list page stays inside the dashboard shell.
 * Reuses `QuizForm` (built for a quiz nested inside a course) completely unchanged via
 * `standaloneAssessmentEditorApi` — nothing here is a parallel quiz-builder. The header's gear icon
 * opens `QuizForm`'s own Settings Drawer (passing score/time limit/attempts, plus the Assignment
 * audience editor via `SettingsTab`/`AudienceBuilderPanel`) — there's no separate Assignment tab here
 * anymore now that the drawer covers it.
 */
export default function AssessmentEditorClient({ assessmentId, canManage, subdomain }: { assessmentId: string | null; canManage: boolean; subdomain: string }) {
  const api = useMemo(() => standaloneAssessmentEditorApi(subdomain), [subdomain]);
  return (
    <SubdomainProvider subdomain={subdomain}>
      <CourseEditorApiProvider api={api}>
        <AssessmentEditorInner assessmentId={assessmentId} canManage={canManage} />
      </CourseEditorApiProvider>
    </SubdomainProvider>
  );
}
