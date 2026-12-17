"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ArrowDown, MoreHorizontal, Search } from "lucide-react";
import { PageHeader, Card, Badge, Modal, Button, Pagination } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { CourseEditorApiProvider } from "@/lib/course-editor-context";
import { tenantCourseEditorApi, platformCourseEditorApi } from "@/lib/course-editor-adapter";
import type { Course, CourseCategory, CourseStatus } from "@/lib/course-api-types";
import { useStudioMode } from "@/lib/studio-mode";
import CreateCourseMenu from "./create-course-menu";

const STATUS_LABEL: Record<CourseStatus, string> = { active: "Published", draft: "Draft", archived: "Archived" };
const STATUS_DOT: Record<CourseStatus, string> = { active: "bg-green-600", draft: "bg-slate-400", archived: "bg-slate-400" };
const STATUS_BADGE_VARIANT: Record<CourseStatus, "success" | "warning" | "neutral"> = {
  active: "success",
  draft: "neutral",
  archived: "neutral",
};

const ROW_ACTIONS_MENU_WIDTH = 140;
const ROW_ACTIONS_MENU_HEIGHT = 120;

// Mirrors training-needs-client.tsx's own RowActionsMenu exactly (portal-based, click-outside-to-close) —
// no shared component exists yet for this pattern in this codebase.
function RowActionsMenu({ onEdit, onPerformance, onDelete }: { onEdit: () => void; onPerformance: (() => void) | null; onDelete: () => void }) {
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
            {onPerformance && (
              <button
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
                onClick={() => {
                  setOpen(false);
                  onPerformance();
                }}
              >
                Performance
              </button>
            )}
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

function SortHeader({ label, active, dir, onClick }: { label: string; active: boolean; dir: "asc" | "desc"; onClick: () => void }) {
  return (
    <button type="button" className="flex cursor-pointer items-center gap-1 font-medium text-slate-600 hover:text-primary" onClick={onClick}>
      {label}
      {active && (dir === "asc" ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />)}
    </button>
  );
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "2-digit", month: "2-digit", year: "numeric" });
}

type SortField = "title" | "createdAt";

// The real GET /tenant/courses endpoint only supports a fixed createdAt-desc order (no arbitrary
// sort-field param) — a generous pageSize pulls effectively every course for a typical tenant's
// catalog in one request, so title-sort and pagination can still happen client-side exactly like
// before, rather than losing that UX or building a whole server-side sort-field feature for it.
const FETCH_PAGE_SIZE = 200;
const DISPLAY_PAGE_SIZE = 10;

interface ListHeading {
  title: string;
  subtitle: string;
  /** Extra buttons beside the create menu (the marketplace adds "Pending Requests"). */
  actions?: React.ReactNode;
}

function CoursesListInner({ canManage, heading }: { canManage: boolean; heading: ListHeading }) {
  const subdomain = useSubdomain();
  const { mode, paths } = useStudioMode();
  const showUsage = mode === "platform";
  const router = useRouter();
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState<"" | CourseStatus>("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortField, setSortField] = useState<SortField>("createdAt");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [deleteTarget, setDeleteTarget] = useState<Course | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  const coursesQuery = useQuery({
    queryKey: ["courses", subdomain, statusFilter],
    queryFn: async () => {
      const params = new URLSearchParams({ pageSize: String(FETCH_PAGE_SIZE) });
      if (statusFilter) params.set("status", statusFilter);
      return tenantFetch<{ data: Course[] }>(`/courses?${params.toString()}`, { subdomain });
    },
  });
  const categoriesQuery = useQuery({
    queryKey: ["course-categories", subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: CourseCategory[] }>("/courses/categories", { subdomain });
      return data;
    },
  });
  const categories = categoriesQuery.data ?? [];

  const deleteMutation = useMutation({
    mutationFn: (courseId: string) => tenantFetch(`/courses/${courseId}`, { method: "DELETE", subdomain }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["courses", subdomain] });
    },
  });

  // Bulk actions — no batch endpoint exists for either operation, so each selected course gets its
  // own request in parallel; `/courses/:id/archive` (already used nowhere in the UI before this) is
  // idempotent and needs no body, unlike a generic status PATCH.
  const bulkDeleteMutation = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => tenantFetch(`/courses/${id}`, { method: "DELETE", subdomain }))),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["courses", subdomain] });
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
    },
    // The requests run in parallel, so some may have succeeded before one failed — refresh the list either way.
    onError: () => {
      queryClient.invalidateQueries({ queryKey: ["courses", subdomain] });
    },
  });
  const bulkArchiveMutation = useMutation({
    mutationFn: (ids: string[]) => Promise.all(ids.map((id) => tenantFetch(`/courses/${id}/archive`, { method: "POST", subdomain }))),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["courses", subdomain] });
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
      const allSelected = paged.length > 0 && paged.every((c) => prev.has(c.id));
      const next = new Set(prev);
      for (const c of paged) {
        if (allSelected) next.delete(c.id);
        else next.add(c.id);
      }
      return next;
    });
  }

  function toggleSort(field: SortField) {
    if (sortField === field) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
    setPage(1);
  }

  const courses = coursesQuery.data?.data ?? null;
  const trimmedSearch = searchQuery.trim().toLowerCase();
  const filtered = courses
    ? courses.filter((c) => {
        const matchesSearch = !trimmedSearch || c.title.toLowerCase().includes(trimmedSearch);
        const matchesCategory = !categoryFilter || c.category?.id === categoryFilter;
        return matchesSearch && matchesCategory;
      })
    : [];
  const sorted = [...filtered].sort((a, b) => {
    const result = sortField === "title" ? a.title.localeCompare(b.title) : a.createdAt.localeCompare(b.createdAt);
    return sortDir === "asc" ? result : -result;
  });
  const paged = sorted.slice((page - 1) * DISPLAY_PAGE_SIZE, page * DISPLAY_PAGE_SIZE);

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <div className="flex items-start justify-between">
        <PageHeader title={heading.title} subtitle={heading.subtitle} />
        {canManage && (
          <div className="flex items-center gap-2">
            {heading.actions}
            <CreateCourseMenu manualCreateHref={paths.create} editorBasePath={paths.list} />
          </div>
        )}
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            className="field-input !pl-9"
            placeholder="Search in your courses…"
            aria-label="Search in your courses"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(1);
              setSelectedIds(new Set());
            }}
          />
        </div>

        <div className="flex items-center gap-3">
          <select
            className="field-input max-w-xs"
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as "" | CourseStatus);
              setPage(1);
              setSelectedIds(new Set());
            }}
          >
            <option value="">All Statuses</option>
            <option value="active">Published</option>
            <option value="draft">Draft</option>
            <option value="archived">Archived</option>
          </select>

          <select
            className="field-input max-w-xs"
            aria-label="Filter by category"
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
              setSelectedIds(new Set());
            }}
          >
            <option value="">All Category</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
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
        {courses === null ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
        ) : coursesQuery.isError ? (
          <div className="p-8 text-center text-sm text-red-600">Couldn&apos;t load courses. Try refreshing.</div>
        ) : courses.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">No courses yet.</div>
        ) : sorted.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">No courses match this filter.</div>
        ) : (
          <div className="table-scroll">
          <table className="w-full min-w-[640px] table-fixed divide-y divide-border text-sm">
            <colgroup>
              {canManage && <col className="w-10" />}
              <col className="w-[32%]" />
              <col className="w-[18%]" />
              <col className="w-[12%]" />
              <col className="w-[15%]" />
              {showUsage && <col className="w-[12%]" />}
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
                      checked={paged.length > 0 && paged.every((c) => selectedIds.has(c.id))}
                      ref={(el) => {
                        if (el) el.indeterminate = paged.some((c) => selectedIds.has(c.id)) && !paged.every((c) => selectedIds.has(c.id));
                      }}
                      onChange={toggleSelectAllOnPage}
                    />
                  </th>
                )}
                <th className="px-4 py-2 text-left">
                  <SortHeader label="Title" active={sortField === "title"} dir={sortDir} onClick={() => toggleSort("title")} />
                </th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Category</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Modules</th>
                <th className="px-4 py-2 text-left font-medium text-slate-600">Status</th>
                {showUsage && <th className="px-4 py-2 text-left font-medium text-slate-600">Used by</th>}
                <th className="px-4 py-2 text-left">
                  <SortHeader label="Created" active={sortField === "createdAt"} dir={sortDir} onClick={() => toggleSort("createdAt")} />
                </th>
                {canManage && <th className="px-4 py-2 text-right font-medium text-slate-600">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {paged.map((course) => (
                <tr
                  key={course.id}
                  className="cursor-pointer border-t border-border hover:bg-slate-50"
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("[data-row-actions]")) return;
                    // Managers land on the new fullscreen step-based editor ("on edit" — same flow as
                    // creating); a read-only viewer keeps using the old tabbed editor, which is the
                    // only one of the two that renders a readOnly view.
                    router.push(canManage ? paths.edit(course.id) : `${paths.list}/${course.id}`);
                  }}
                >
                  {canManage && (
                    <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="cursor-pointer"
                        aria-label={`Select ${course.title}`}
                        checked={selectedIds.has(course.id)}
                        onChange={() => toggleSelect(course.id)}
                      />
                    </td>
                  )}
                  <td className="px-4 py-3 text-sm font-medium text-primary" title={course.title}>
                    <div className="flex items-center gap-2.5">
                      {/* No fallback icon/color swatch when a course has no image — this list
                          deliberately leaves the slot blank rather than showing a placeholder,
                          unlike the other course-thumbnail sites in the app (my-courses,
                          marketplace, preview) which all fall back to a BookOpen icon. */}
                      {course.courseImageUrl && (
                        // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
                        <img src={course.courseImageUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
                      )}
                      {/* The course title/name is its own click target, opening the Standard Course
                          Preview — distinct from the rest of the row, which still opens the editor. */}
                      {paths.preview ? (
                        <button
                          type="button"
                          className="min-w-0 cursor-pointer truncate hover:underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(paths.preview!(course.id));
                          }}
                        >
                          {course.title}
                        </button>
                      ) : (
                        <span className="min-w-0 truncate">{course.title}</span>
                      )}
                    </div>
                  </td>
                  <td className="truncate px-4 py-3 text-sm text-secondary">{course.category?.name ?? "Uncategorized"}</td>
                  <td className="px-4 py-3 text-sm text-secondary">{course.moduleCount}</td>
                  <td className="px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={STATUS_BADGE_VARIANT[course.status]}>
                        <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${STATUS_DOT[course.status]}`} />
                        {STATUS_LABEL[course.status]}
                      </Badge>
                      {course.updateAvailable && <Badge variant="warning">Update available</Badge>}
                    </div>
                  </td>
                  {showUsage && (
                    <td className="px-4 py-3 text-sm text-secondary">
                      {course.tenantsUsing ? (
                        <Badge variant="accent">
                          {course.tenantsUsing} tenant{course.tenantsUsing === 1 ? "" : "s"}
                        </Badge>
                      ) : (
                        "Not used"
                      )}
                      {!!course.tenantsPending && <div className="mt-1 text-xs text-slate-500">{course.tenantsPending} pending</div>}
                    </td>
                  )}
                  <td className="px-4 py-3 text-sm text-secondary">{formatDate(course.createdAt)}</td>
                  {canManage && (
                    <td className="px-4 py-3 text-right text-sm" onClick={(e) => e.stopPropagation()}>
                      <div className="flex justify-end">
                        <RowActionsMenu
                        onEdit={() => router.push(paths.edit(course.id))}
                        onPerformance={paths.performance ? () => router.push(paths.performance!(course.id)) : null}
                        onDelete={() => setDeleteTarget(course)}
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
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete this course?</p>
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

      <Modal open={bulkDeleteOpen} onClose={() => setBulkDeleteOpen(false)} title={`Delete ${selectedIds.size} course${selectedIds.size === 1 ? "" : "s"}?`}>
        <div className="space-y-4">
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete the selected courses?</p>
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

/**
 * Client Component: lists every real course in this tenant's catalog. Table layout mirrors
 * training-needs-client.tsx's established table/RowActionsMenu/Pagination conventions.
 */
export default function CoursesListClient({
  canManage,
  subdomain,
  heading = { title: "Contents", subtitle: "Create and manage content across your organization" },
}: {
  canManage: boolean;
  subdomain: string;
  heading?: ListHeading;
}) {
  const { mode } = useStudioMode();
  const api = useMemo(() => (mode === "platform" ? platformCourseEditorApi() : tenantCourseEditorApi(subdomain)), [mode, subdomain]);
  return (
    <SubdomainProvider subdomain={subdomain}>
      <CourseEditorApiProvider api={api}>
        <CoursesListInner canManage={canManage} heading={heading} />
      </CourseEditorApiProvider>
    </SubdomainProvider>
  );
}
