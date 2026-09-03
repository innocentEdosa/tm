"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BarChart3, Check, FileText, ListChecks, Settings as SettingsIcon } from "lucide-react";
import { Badge, Button } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { CourseEditorApiProvider } from "@/lib/course-editor-context";
import { standaloneAssessmentEditorApi } from "@/lib/course-editor-adapter";
import type { ContentItem, ContentStatus } from "@/lib/course-api-types";
import { fetchStandaloneAssessment } from "@/lib/quiz-api-client";
import QuizForm, { type QuizFormTab } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/quiz-form";
import type { AutoSaveStatus } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/use-autosave-content-item";

const HEADER_TABS: { key: QuizFormTab; label: string; icon: React.ReactNode }[] = [
  { key: "details", label: "Details", icon: <FileText className="h-4 w-4" /> },
  { key: "questions", label: "Questions", icon: <ListChecks className="h-4 w-4" /> },
  { key: "results", label: "Results", icon: <BarChart3 className="h-4 w-4" /> },
];

/** Fixed, deterministic total height of the two-row sticky header below (`h-16` action row + `h-12`
 * tabs row) — the Questions tab's own full-height sidebar (`quiz-form.tsx`) is `sticky` at exactly
 * this offset rather than at `top-0`, so it settles in below the header instead of sliding underneath
 * it once both become pinned during scroll. Kept as real height utilities (not just padding) on both
 * rows specifically so this number stays true regardless of content. */
export const ASSESSMENT_EDITOR_HEADER_HEIGHT_PX = 112;

/** Deterministic height reserved for the floating Save/Publish footer bar below (its own padding +
 * button height + the `bottom-3` gap above the viewport edge) — same "real height, not a guess"
 * reasoning as `ASSESSMENT_EDITOR_HEADER_HEIGHT_PX`, subtracted from the Questions tab's full-height
 * sidebar so it leaves room for the footer instead of running underneath it. */
export const ASSESSMENT_EDITOR_FOOTER_HEIGHT_PX = 76;

/** The footer's "Saving…" indicator — three animated squares (raw SVG data URI, not a Tailwind
 * `animate-spin` circle) as supplied for this page specifically. */
const SAVING_LOADER_BG =
  `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">` +
  `<g fill="%231A56DB" stroke="%231A56DB" stroke-width="15">` +
  `<rect width="30" height="30" x="125" y="45"><animateTransform attributeName="transform" type="translate" calcMode="spline" dur="2" values="0 0;0 80;0 80;0 80;-80 80;" keySplines=".5 0 .5 1;.5 0 .5 1;.5 0 .5 1;.5 0 .5 1" repeatCount="indefinite"></animateTransform></rect>` +
  `<rect width="30" height="30" x="45" y="45"><animateTransform attributeName="transform" type="translate" calcMode="spline" dur="2" values="0 0;0 0;80 0;80 0;80 0;" keySplines=".5 0 .5 1;.5 0 .5 1;.5 0 .5 1;.5 0 .5 1" repeatCount="indefinite"></animateTransform></rect>` +
  `<rect width="30" height="30" x="45" y="125"><animateTransform attributeName="transform" type="translate" calcMode="spline" dur="2" values="0 0;0 0 ;0 0;0 -80;0 -80;" keySplines=".5 0 .5 1;.5 0 .5 1;.5 0 .5 1;.5 0 .5 1" repeatCount="indefinite"></animateTransform></rect>` +
  `</g></svg>')`;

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
  const saveNowRef = useRef<(() => void) | null>(null);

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
      <header className="fixed w-full top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="flex h-16 items-center justify-between gap-4 px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              aria-label="Back to Assessment Builder"
              onClick={() => router.push("/studio/assessment")}
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <h1 className="min-w-0 truncate text-xl font-bold text-primary">{title}</h1>
            {currentId && <Badge variant={STATUS_BADGE_VARIANT[status]}>{STATUS_LABEL[status]}</Badge>}
          </div>
          {canManage && (
            <div className="flex h-9 shrink-0 items-center gap-2">
              {currentId ? (
                <a
                  href={`/learning/my-assessments/${currentId}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex h-9 shrink-0 cursor-pointer items-center rounded-lg bg-slate-100 px-3 text-sm font-medium text-secondary hover:bg-slate-200 hover:text-primary"
                >
                  Preview
                </a>
              ) : (
                <span
                  title="Add a title first — preview is available once this assessment is saved"
                  className="flex h-9 shrink-0 cursor-not-allowed items-center rounded-lg bg-slate-100 px-3 text-sm font-medium text-disabled"
                >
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
            </div>
          )}
        </div>

        <div className="flex h-12 gap-6 px-8">
          {HEADER_TABS.filter((t) => t.key !== "results" || currentId).map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setQuizTab(t.key)}
              className={`-mb-px flex items-center gap-1.5 border-b-2 text-sm font-medium transition-colors ${
                quizTab === t.key ? "border-cta text-cta" : "border-transparent text-secondary hover:text-primary"
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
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
            questionsSidebarTopOffsetPx={ASSESSMENT_EDITOR_HEADER_HEIGHT_PX}
            questionsSidebarBottomOffsetPx={ASSESSMENT_EDITOR_FOOTER_HEIGHT_PX}
            saveNowRef={saveNowRef}
            onSaveStatusChange={setSaveStatus}
          />
        );
        // Questions has its own full-height, full-width sidebar layout (see `quiz-form.tsx`) — every
        // other tab keeps the centered, padded `<main>` column the rest of this app's forms use.
        // No `flex-1` here (unlike the course-creation wizard's own footer bar, which this pattern is
        // otherwise copied from) — the Details/Results tabs' content is short, and stretching `<main>`
        // to fill the viewport just leaves a dead grey gap between the content card and the floating
        // footer below it. Hugging its own content height instead means the footer sits right after
        // it, close to the content, exactly as it does on the Questions tab's own full-height layout.
        return quizTab === "questions" ? quizForm : <main className="mx-auto w-full max-w-7xl px-8 pt-8 pb-8">{quizForm}</main>;
      })()}

      {/* Same floating footer pattern as the course-creation wizard (`create-course-client.tsx`):
          a narrow, centered, sticky-to-viewport-bottom card holding the save status and the primary
          action — Save/Publish live here instead of the header now, next to the same live status. */}
      {canManage && (
        <div className="fixed bottom-3 z-20 mx-auto w-full left-0 right-0 max-w-xl px-8">
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-white px-5 py-3 shadow-card-lg">
            <div className="flex items-center gap-1.5 text-xs text-muted">
              {saveStatus === "saving" ? (
                <>
                  <span className="h-4 w-4 shrink-0 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: SAVING_LOADER_BG }} aria-hidden="true" />
                  <span>Saving…</span>
                </>
              ) : (
                currentId && (
                  <>
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-green-500 text-white">
                      <Check className="h-2.5 w-2.5" strokeWidth={3} />
                    </span>
                    <span>All changes saved</span>
                  </>
                )
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => saveNowRef.current?.()} isLoading={saveStatus === "saving"} title="Save now">
                Save
              </Button>
              {status === "draft" ? (
                <Button
                  size="sm"
                  onClick={() => statusMutation.mutate("published")}
                  isLoading={statusMutation.isPending}
                  disabled={!currentId}
                  title={!currentId ? "Add a title first — publishing is available once this assessment is saved" : undefined}
                >
                  Publish
                </Button>
              ) : (
                <Button size="sm" variant="outline" onClick={() => statusMutation.mutate("draft")} isLoading={statusMutation.isPending}>
                  Unpublish
                </Button>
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
