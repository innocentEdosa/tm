"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { PageHeader, Card, Badge, Modal, Button, Pagination } from "@tm/ui";
import { capitalizeFirst } from "@/lib/capitalize-first";
import RowActionsMenu, { type RowAction } from "@/app/_shared/row-actions-menu";
import ExportRecordModal from "@/app/_shared/export/export-record-modal";
import { buildTrainingRequestExport } from "@/lib/record-export";
import CreateCourseFromSource from "@/app/_shared/create-course/create-course-from-source";
import { STATUS_LABEL, STATUS_BADGE_VARIANT, type TrainingNeedStatus } from "./status";

const API_BASE = "/tenant-api/tenant";

type Priority = "low" | "medium" | "high";

const PRIORITY_LABEL: Record<Priority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};
const PRIORITY_BADGE: Record<Priority, "neutral" | "warning" | "accent"> = {
  low: "neutral",
  medium: "warning",
  high: "accent",
};

interface TrainingNeedRow {
  id: string;
  departmentId: string;
  departmentName: string | null;
  title: string;
  priority: Priority;
  status: TrainingNeedStatus;
  createdByUserId: string | null;
  createdByName: string | null;
  submittedAt: string | null;
  approvedByUserId: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ListMeta {
  page: number;
  pageSize: number;
  total: number;
}

interface DepartmentOption {
  id: string;
  name: string;
}

class ForbiddenError extends Error {}

export default function TrainingNeedsClient({
  subdomain,
  canViewAll,
  canManageAll,
  canManageDepartment,
  canCreateCourse,
}: {
  subdomain: string;
  canViewAll: boolean;
  canManageAll: boolean;
  canManageDepartment: boolean;
  canCreateCourse: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const canManage = canManageAll || canManageDepartment;

  // Export is available on every row (anyone who can see a row can export it), so the Actions column
  // is always shown.
  function actionsForRow(row: TrainingNeedRow): RowAction[] {
    const actions: RowAction[] = [];
    if (canManage) actions.push({ label: "Edit", onClick: () => router.push(`/learning/training-requests/${row.id}/edit`) });
    actions.push({ label: "Export", onClick: () => setExportTarget(row) });
    if (canCreateCourse && row.status === "approved") actions.push({ label: "Create course", onClick: () => setCourseTarget(row) });
    if (canManage && (canManageAll || row.status === "draft")) {
      actions.push({
        label: "Delete",
        danger: true,
        onClick: () => {
          setDeleteError(null);
          setDeleteTarget(row);
        },
      });
    }
    return actions;
  }

  // Filters — org-wide (training_request.view.all) only (spec US2/contracts §GET list); a department-scoped
  // Manager's own list is small and unpaginated, no filter bar needed (research.md Scale/Scope).
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 25;

  // "Create course" from an approved row — the manual/AI picker and both pre-filled flows live in the
  // shared component below.
  const [courseTarget, setCourseTarget] = useState<TrainingNeedRow | null>(null);
  const [exportTarget, setExportTarget] = useState<TrainingNeedRow | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<TrainingNeedRow | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Only fetched for training_request.view.all (org-wide filter bar) — a plain department-scoped Manager may not
  // hold department.view, so this fetch is skipped entirely for them.
  const departmentsQuery = useQuery({
    queryKey: ["training-need-departments", subdomain],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/departments?subdomain=${encodeURIComponent(subdomain)}`, {
        credentials: "include",
      });
      const json = (res.ok ? await res.json() : { data: [] }) as {
        data: DepartmentOption[];
      };
      return json.data;
    },
    enabled: canViewAll,
  });
  const departments = departmentsQuery.data ?? [];

  const rowsQuery = useQuery({
    queryKey: ["training-needs", subdomain, canViewAll, canViewAll ? { page, departmentFilter, priorityFilter, statusFilter } : null],
    queryFn: async () => {
      const params = new URLSearchParams({ subdomain });
      if (canViewAll) {
        params.set("page", String(page));
        params.set("pageSize", String(PAGE_SIZE));
        if (departmentFilter) params.set("department", departmentFilter);
        if (priorityFilter) params.set("priority", priorityFilter);
        if (statusFilter) params.set("status", statusFilter);
      }
      const res = await fetch(`${API_BASE}/training-needs?${params.toString()}`, { credentials: "include" });
      if (res.status === 403) throw new ForbiddenError();
      if (!res.ok) throw new Error("Couldn't load training requests. Try again.");
      return (await res.json()) as {
        data: TrainingNeedRow[];
        pagination?: ListMeta;
      };
    },
  });

  const rows = rowsQuery.error instanceof ForbiddenError ? [] : (rowsQuery.data?.data ?? null);
  const meta = rowsQuery.error instanceof ForbiddenError ? null : (rowsQuery.data?.pagination ?? null);
  const listError =
    rowsQuery.error instanceof ForbiddenError
      ? "You don't have access to view training requests."
      : rowsQuery.error
        ? (rowsQuery.error as Error).message
        : null;

  useEffect(() => {
    setPage(1);
  }, [departmentFilter, priorityFilter, statusFilter]);

  const deleteMutation = useMutation({
    mutationFn: async (target: TrainingNeedRow) => {
      const res = await fetch(`${API_BASE}/training-needs/${target.id}?subdomain=${encodeURIComponent(subdomain)}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(json?.message ?? "Couldn't delete this training request.");
      }
    },
    onSuccess: () => {
      setDeleteTarget(null);
      queryClient.invalidateQueries({
        queryKey: ["training-needs", subdomain],
      });
    },
    onError: (err: Error) => setDeleteError(err.message),
  });

  function handleDeleteConfirm() {
    if (!deleteTarget) return;
    setDeleteError(null);
    deleteMutation.mutate(deleteTarget);
  }

  const sectionTitle = canViewAll ? "All Training Requests" : "Department Training Requests";
  const sectionDescription = canViewAll
    ? "Every submitted and approved training request across your organization."
    : "Training requests for your department.";

  const thClass = "px-4 py-2 text-left font-semibold whitespace-nowrap text-slate-600";

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <div className="flex items-start justify-between">
        <PageHeader title="Training Requests" subtitle="Identify and track the training your teams need." />
        {canManage && (
          <Button onClick={() => router.push("/learning/training-requests/new")}>
            <Plus className="h-4 w-4" />
            Create training request
          </Button>
        )}
      </div>

      {listError && <div className="banner-error mt-4">{listError}</div>}

      <div className="mt-8">
        <h2 className="text-base font-semibold text-primary">{sectionTitle}</h2>
        <p className="text-sm text-secondary">{sectionDescription}</p>

        {canViewAll && (
          <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
            <select
              className="field-input max-w-xs"
              aria-label="Filter by department"
              value={departmentFilter}
              onChange={(e) => setDepartmentFilter(e.target.value)}
            >
              <option value="">Department</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <select
              className="field-input max-w-xs"
              aria-label="Filter by priority"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
            >
              <option value="">Priority</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
            <select
              className="field-input max-w-xs"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="">Status</option>
              <option value="submitted">Submitted</option>
              <option value="approved">Approved</option>
            </select>
          </div>
        )}

        <Card className="mt-4 overflow-hidden p-0">
          {rows === null ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
          ) : rows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              {canViewAll
                ? "No submitted training requests match your filters yet."
                : "No training requests yet — create your first one to get started."}
            </div>
          ) : (
            <div className="table-scroll">
              <table className="w-full min-w-[640px] table-fixed divide-y divide-border text-sm">
                <colgroup>
                  <col className={canViewAll ? "w-[34%]" : "w-[46%]"} />
                  {canViewAll && <col className="w-[20%]" />}
                  <col className="w-[14%]" />
                  <col className="w-[14%]" />
                  <col className="w-[10%]" />
                </colgroup>
                <thead className="bg-slate-50">
                  <tr>
                    <th className={thClass}>Training request</th>
                    {canViewAll && <th className={thClass}>Department</th>}
                    <th className={thClass}>Priority</th>
                    <th className={thClass}>Status</th>
                    <th className="px-4 py-2 text-right font-semibold whitespace-nowrap text-slate-600">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      className="cursor-pointer border-t border-border hover:bg-slate-50"
                      onClick={(event) => {
                        if ((event.target as HTMLElement).closest("[data-row-actions]")) return;
                        router.push(`/learning/training-requests/${row.id}`);
                      }}
                    >
                      <td className="px-4 py-3">
                        <div className="truncate text-sm font-semibold text-primary capitalize" title={row.title}>
                          {row.title}
                        </div>
                        {row.createdByName && <div className="mt-0.5 truncate text-xs text-slate-500">Created by {row.createdByName}</div>}
                      </td>
                      {canViewAll && <td className="truncate px-4 py-3 text-sm text-secondary">{row.departmentName ?? "—"}</td>}
                      <td className="px-4 py-3 text-sm">
                        <Badge variant={PRIORITY_BADGE[row.priority]}>{PRIORITY_LABEL[row.priority]}</Badge>
                      </td>
                      <td className="px-4 py-3 text-sm">
                        <Badge variant={STATUS_BADGE_VARIANT[row.status]}>{STATUS_LABEL[row.status]}</Badge>
                      </td>
                      <td className="px-4 py-3 text-right text-sm" onClick={(e) => e.stopPropagation()}>
                        <div className="flex justify-end">
                          <RowActionsMenu actions={actionsForRow(row)} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {canViewAll && meta && meta.total > 0 && (
          <Pagination className="mt-3" page={meta.page} pageSize={meta.pageSize} total={meta.total} onPageChange={setPage} />
        )}
      </div>

      <ExportRecordModal
        open={!!exportTarget}
        title={exportTarget?.title ?? ""}
        load={() => buildTrainingRequestExport(subdomain, exportTarget!.id)}
        onClose={() => setExportTarget(null)}
      />

      <CreateCourseFromSource
        subdomain={subdomain}
        source={courseTarget ? { kind: "training_request", trainingRequestId: courseTarget.id } : null}
        sourceTitle={courseTarget?.title ?? ""}
        onClose={() => setCourseTarget(null)}
      />

      <Modal
        open={!!deleteTarget}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        title={`Delete "${capitalizeFirst(deleteTarget?.title ?? "")}"?`}
      >
        <div className="space-y-4">
          {deleteError && <div className="banner-error">{deleteError}</div>}
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete this training request?</p>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              Cancel
            </Button>
            <Button onClick={handleDeleteConfirm}>Delete</Button>
          </div>
        </div>
      </Modal>
    </main>
  );
}
