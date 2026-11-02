"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Search, ListChecks, X } from "lucide-react";
import { PageHeader, Card, Badge, Modal, Button, Pagination } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { fetchStandaloneAssessments, type StandaloneAssessmentRow } from "@/lib/quiz-api-client";
import { fetchPendingAssessmentGenerationJobs, pollAssessmentGenerationJob } from "@/lib/ai-assessment-generation";
import CreateAssessmentMenu from "./create-assessment-menu";

/** "Reload during AI generation looks like it silently failed" fix — what a reload (or a fresh
 * browser session entirely) landing back on this list page can discover about a generation that was
 * still running when the admin left: still going, finished (with a link to the new draft), or failed
 * (with why). `null` means there's nothing to show — either no generation was ever pending, or the
 * admin dismissed the banner. */
type GenerationBannerState = { kind: "pending" } | { kind: "ready"; assessmentId: string } | { kind: "failed"; message: string };

const STATUS_LABEL: Record<StandaloneAssessmentRow["status"], string> = { published: "Published", draft: "Draft", archived: "Archived" };
const STATUS_DOT: Record<StandaloneAssessmentRow["status"], string> = { published: "bg-green-600", draft: "bg-slate-400", archived: "bg-slate-400" };
const STATUS_BADGE_VARIANT: Record<StandaloneAssessmentRow["status"], "success" | "warning" | "neutral"> = {
  published: "success",
  draft: "neutral",
  archived: "neutral",
};

const ROW_ACTIONS_MENU_WIDTH = 140;
const ROW_ACTIONS_MENU_HEIGHT = 120;

// Mirrors `courses-list-client.tsx`'s own RowActionsMenu exactly (portal-based, click-outside-to-
// close) — no shared component exists yet for this pattern in this codebase.
function RowActionsMenu({ onEdit, onResults, onDelete }: { onEdit: () => void; onResults: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (buttonRef.current && !buttonRef.current.contains(target) && menuRef.current && !menuRef.current.contains(target)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  function toggleOpen() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow < ROW_ACTIONS_MENU_HEIGHT ? rect.top - ROW_ACTIONS_MENU_HEIGHT : rect.bottom + 4;
      const left = rect.right - ROW_ACTIONS_MENU_WIDTH;
      setPosition({ top, left });
    }
    setOpen((prev) => !prev);
  }

  return (
    <div data-row-actions>
      <button
        ref={buttonRef}
        type="button"
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
        aria-label="Row actions"
        onClick={toggleOpen}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open &&
        position &&
        createPortal(
          <div
            ref={menuRef}
            data-row-actions
            style={{ top: position.top, left: position.left, width: ROW_ACTIONS_MENU_WIDTH }}
            className="fixed z-50 rounded-lg border border-border bg-white py-1 shadow-card-md"
          >
            <button
              type="button"
              className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
              onClick={() => {
                setOpen(false);
                onEdit();
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
              onClick={() => {
                setOpen(false);
                onResults();
              }}
            >
              Results
            </button>
            <button
              type="button"
              className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
              onClick={() => {
                setOpen(false);
                onDelete();
              }}
            >
              Delete
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "2-digit", month: "2-digit", year: "numeric" });
}

const DISPLAY_PAGE_SIZE = 10;

function AssessmentBuilderInner({ canManage }: { canManage: boolean }) {
  const subdomain = useSubdomain();
  const router = useRouter();
  const queryClient = useQueryClient();

  const [searchQuery, setSearchQuery] = useState("");
  const [page, setPage] = useState(1);
  const [deleteTarget, setDeleteTarget] = useState<StandaloneAssessmentRow | null>(null);
  const [generationBanner, setGenerationBanner] = useState<GenerationBannerState | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  const assessmentsQuery = useQuery({
    queryKey: ["standalone-assessments", subdomain],
    queryFn: () => fetchStandaloneAssessments(subdomain),
  });

  // On mount only — picks a still-running generation back up (started via `create-assessment-menu.tsx`,
  // possibly in a tab/session that's now gone) so a reload never just silently loses track of it. Not
  // re-run on every `subdomain`/`queryClient` identity change (those are stable for this component's
  // life) — only ever meant to fire once per page load.
  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    (async () => {
      let jobs;
      try {
        jobs = await fetchPendingAssessmentGenerationJobs(subdomain);
      } catch {
        // Best-effort — if the pending-jobs check itself fails (e.g. a network hiccup), just skip the
        // banner; nothing was lost, a finished draft still shows up in the list normally either way.
        return;
      }
      const job = jobs[0];
      if (!job || cancelled) return;

      setGenerationBanner({ kind: "pending" });
      try {
        const { assessmentId } = await pollAssessmentGenerationJob(job.id, subdomain);
        if (cancelled) return;
        setGenerationBanner({ kind: "ready", assessmentId });
        queryClient.invalidateQueries({ queryKey: ["standalone-assessments", subdomain] });
      } catch (err) {
        if (cancelled) return;
        setGenerationBanner({ kind: "failed", message: (err as Error).message });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => tenantFetch(`/content-items/${id}`, { method: "DELETE", subdomain }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["standalone-assessments", subdomain] }),
  });

  // Bulk actions — no batch endpoint exists for either operation, so each selected assessment gets
  // its own request in parallel; archiving reuses the same generic status PATCH the editor's own
  // Publish/Unpublish already calls.
  const bulkDeleteMutation = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => tenantFetch(`/content-items/${id}`, { method: "DELETE", subdomain }))),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["standalone-assessments", subdomain] });
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
    },
  });
  const bulkArchiveMutation = useMutation({
    mutationFn: (ids: string[]) =>
      Promise.all(ids.map((id) => tenantFetch(`/content-items/${id}`, { method: "PATCH", subdomain, body: { status: "archived" } }))),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["standalone-assessments", subdomain] });
      setSelectedIds(new Set());
    },
  });

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleSelectAllOnPage() {
    setSelectedIds((prev) => {
      const allSelected = paged.length > 0 && paged.every((a) => prev.has(a.id));
      const next = new Set(prev);
      for (const a of paged) {
        if (allSelected) next.delete(a.id);
        else next.add(a.id);
      }
      return next;
    });
  }

  const assessments = assessmentsQuery.data ?? null;
  const trimmedSearch = searchQuery.trim().toLowerCase();
  const filtered = (assessments ?? []).filter((a) => !trimmedSearch || a.title.toLowerCase().includes(trimmedSearch));
  const sorted = [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const paged = sorted.slice((page - 1) * DISPLAY_PAGE_SIZE, page * DISPLAY_PAGE_SIZE);

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <div className="flex items-start justify-between">
        <PageHeader title="Assessment Builder" subtitle="Create and manage standalone quizzes and assessments, assignable directly to learners." />
        {canManage && <CreateAssessmentMenu />}
      </div>

      {generationBanner && (
        <div
          className={`mt-6 flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            generationBanner.kind === "failed" ? "border-red-200 bg-red-50 text-red-700" : "border-border bg-slate-50 text-secondary"
          }`}
        >
          <div className="flex items-center gap-2.5">
            {generationBanner.kind === "pending" && (
              <>
                <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
                <span>An AI-generated assessment is still being drafted…</span>
              </>
            )}
            {generationBanner.kind === "ready" && (
              <span>
                Your AI-generated assessment is ready —{" "}
                <Link href={`/studio/assessment/${generationBanner.assessmentId}`} className="font-medium underline">
                  review it now
                </Link>
                .
              </span>
            )}
            {generationBanner.kind === "failed" && <span>AI assessment generation failed: {generationBanner.message}</span>}
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setGenerationBanner(null)}
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="mt-6">
        <div className="relative max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            className="field-input !pl-9"
            placeholder="Search assessments…"
            aria-label="Search assessments"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(1);
              setSelectedIds(new Set());
            }}
          />
        </div>
      </div>

      {canManage && selectedIds.size > 0 && (
        <div className="mt-4 flex items-center justify-between rounded-lg border border-border bg-slate-50 px-4 py-2.5">
          <span className="text-sm font-medium text-primary">{selectedIds.size} selected</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="cursor-pointer text-sm font-medium text-secondary hover:text-primary hover:underline"
              onClick={() => setSelectedIds(new Set())}
            >
              Clear
            </button>
            <Button size="sm" variant="outline" onClick={() => bulkArchiveMutation.mutate(Array.from(selectedIds))} isLoading={bulkArchiveMutation.isPending}>
              Archive
            </Button>
            <Button size="sm" variant="outline" className="text-red-600 hover:bg-red-50" onClick={() => setBulkDeleteOpen(true)}>
              Delete
            </Button>
          </div>
        </div>
      )}

      <Card className="mt-4 overflow-hidden p-0">
        {assessments === null ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
        ) : assessmentsQuery.isError ? (
          <div className="p-8 text-center text-sm text-red-600">Couldn&apos;t load assessments. Try refreshing.</div>
        ) : assessments.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-12 text-center">
            <ListChecks className="h-6 w-6 text-disabled" />
            <p className="text-sm font-medium text-primary">No standalone assessments yet</p>
            <p className="text-sm text-slate-500">
              {canManage ? "Create one to assign a quiz directly to learners, without a course." : "None have been created yet."}
            </p>
          </div>
        ) : sorted.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">No assessments match this search.</div>
        ) : (
          <div className="table-scroll">
          <table className="w-full min-w-[640px] table-fixed divide-y divide-border text-sm">
            <colgroup>
              {canManage && <col className="w-10" />}
              <col className="w-[35%]" />
              <col className="w-[15%]" />
              <col className="w-[15%]" />
              <col className="w-[15%]" />
              {canManage && <col className="w-16" />}
            </colgroup>
            <thead className="bg-slate-50">
              <tr>
                {canManage && (
                  <th className="w-10 px-4 py-2">
                    <input
                      type="checkbox"
                      className="cursor-pointer"
                      aria-label="Select all on this page"
                      checked={paged.length > 0 && paged.every((a) => selectedIds.has(a.id))}
                      ref={(el) => {
                        if (el) el.indeterminate = paged.some((a) => selectedIds.has(a.id)) && !paged.every((a) => selectedIds.has(a.id));
                      }}
                      onChange={toggleSelectAllOnPage}
                    />
                  </th>
                )}
                <th className="px-4 py-2 text-left font-medium text-slate-600">Title</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Questions</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Status</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Created</th>
                {canManage && <th className="px-4 py-2 text-right font-medium text-slate-600">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {paged.map((assessment) => (
                <tr
                  key={assessment.id}
                  className="cursor-pointer border-t border-border hover:bg-slate-50"
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("[data-row-actions]")) return;
                    router.push(`/studio/assessment/${assessment.id}`);
                  }}
                >
                  {canManage && (
                    <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="cursor-pointer"
                        aria-label={`Select ${assessment.title}`}
                        checked={selectedIds.has(assessment.id)}
                        onChange={() => toggleSelect(assessment.id)}
                      />
                    </td>
                  )}
                  <td className="truncate px-4 py-3 text-sm font-medium text-primary" title={assessment.title}>
                    <div className="flex items-center gap-2.5">
                      {/* Same "no fallback icon when blank" convention as `courses-list-client.tsx`'s
                          own title-cell thumbnail. */}
                      {assessment.imageUrl && (
                        // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
                        <img src={assessment.imageUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
                      )}
                      <span className="min-w-0 truncate">{assessment.title}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-sm text-secondary">{assessment.questionCount}</td>
                  <td className="px-4 py-3 text-sm">
                    <Badge variant={STATUS_BADGE_VARIANT[assessment.status]}>
                      <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${STATUS_DOT[assessment.status]}`} />
                      {STATUS_LABEL[assessment.status]}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-sm text-secondary">{formatDate(assessment.createdAt)}</td>
                  {canManage && (
                    <td className="px-4 py-3 text-right text-sm" onClick={(e) => e.stopPropagation()}>
                      <div className="flex justify-end">
                        <RowActionsMenu
                          onEdit={() => router.push(`/studio/assessment/${assessment.id}`)}
                          onResults={() => router.push(`/studio/assessment/${assessment.id}/results`)}
                          onDelete={() => setDeleteTarget(assessment)}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>

      {sorted.length > 0 && <Pagination className="mt-3" page={page} pageSize={DISPLAY_PAGE_SIZE} total={sorted.length} onPageChange={setPage} />}

      <Modal open={!!deleteTarget} onClose={() => setDeleteTarget(null)} title={`Delete "${deleteTarget?.title ?? ""}"?`}>
        <div className="space-y-4">
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete this assessment?</p>
          {deleteMutation.isError && <p className="banner-error">{(deleteMutation.error as Error).message}</p>}
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (!deleteTarget) return;
                deleteMutation.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) });
              }}
              isLoading={deleteMutation.isPending}
            >
              Delete
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={bulkDeleteOpen} onClose={() => setBulkDeleteOpen(false)} title={`Delete ${selectedIds.size} assessment${selectedIds.size === 1 ? "" : "s"}?`}>
        <div className="space-y-4">
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete the selected assessments?</p>
          {bulkDeleteMutation.isError && <p className="banner-error">{(bulkDeleteMutation.error as Error).message}</p>}
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setBulkDeleteOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => bulkDeleteMutation.mutate(Array.from(selectedIds))} isLoading={bulkDeleteMutation.isPending}>
              Delete
            </Button>
          </div>
        </div>
      </Modal>
    </main>
  );
}

/** Client Component: lists every standalone assessment in this tenant — mirrors
 * `courses-list-client.tsx`'s table/RowActionsMenu/Pagination conventions exactly. */
export default function AssessmentBuilderClient({ canManage, subdomain }: { canManage: boolean; subdomain: string }) {
  return (
    <SubdomainProvider subdomain={subdomain}>
      <AssessmentBuilderInner canManage={canManage} />
    </SubdomainProvider>
  );
}
