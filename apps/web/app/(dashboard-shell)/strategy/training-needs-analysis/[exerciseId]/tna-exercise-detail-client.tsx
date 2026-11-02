"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Card, Badge, Button, Modal, Pagination, Toast, type ToastVariant } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { capitalizeFirst } from "@/lib/capitalize-first";
import { useSetAiPageContext } from "@/app/_shared/ai-assistant/ai-page-context";
import TargetPicker, { type TargetRef } from "@/app/_shared/tna/target-picker";
import RowActionsMenu, { type RowAction } from "@/app/_shared/row-actions-menu";
import ExportRecordModal from "@/app/_shared/export/export-record-modal";
import { buildTnaAssignmentExport, buildTnaExerciseExport } from "@/lib/record-export";
import TnaReportTab from "./tna-report-tab";
import TnaActivityTab from "./tna-activity-tab";
import CreateCourseFromSource from "@/app/_shared/create-course/create-course-from-source";
import type { CourseSource } from "@/lib/course-source-context";

type ExerciseStatus = "draft" | "active" | "closed" | "under_review" | "committed";

const STATUS_LABEL: Record<ExerciseStatus, string> = {
  draft: "Draft",
  active: "Active",
  closed: "Closed",
  under_review: "Under Review",
  committed: "Committed",
};
const STATUS_BADGE: Record<ExerciseStatus, "neutral" | "warning" | "success" | "accent"> = {
  draft: "neutral",
  active: "accent",
  closed: "warning",
  under_review: "warning",
  committed: "success",
};

interface ExerciseTargetRow {
  targetType: "department" | "role" | "user";
  departmentId: string | null;
  departmentName: string | null;
  roleId: string | null;
  roleName: string | null;
  userId: string | null;
  userName: string | null;
}

interface ExerciseDetail {
  id: string;
  title: string;
  description: string | null;
  endDate: string;
  targetsAllDepartments: boolean;
  targets: ExerciseTargetRow[];
  status: ExerciseStatus;
  createdByName: string | null;
  startedAt: string | null;
  committedByName: string | null;
  committedAt: string | null;
  /** Computed by the server (deadline day has fully passed, in the deployment's deadline timezone). */
  pastDeadline: boolean;
  progress: { assigned: number; submitted: number; pending: number; completionPercent: number };
}

interface AssignmentRow {
  id: string;
  userName: string | null;
  userEmail: string | null;
  departmentName: string | null;
  sourceTargetType: string;
  status: "pending" | "submitted";
  submittedAt: string | null;
  approvedResponseCount: number;
}

interface ApprovedResponseChoice {
  id: string;
  title: string;
}

function formatDate(value: string): string {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

const ROSTER_PAGE_SIZE = 25;

export default function TnaExerciseDetailClient({
  subdomain,
  exerciseId,
  canManage,
  canCreateCourse,
}: {
  subdomain: string;
  exerciseId: string;
  canManage: boolean;
  canCreateCourse: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  useSetAiPageContext({ tnaExerciseId: exerciseId });
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; variant: ToastVariant } | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [commitConfirmOpen, setCommitConfirmOpen] = useState(false);
  const [addParticipantOpen, setAddParticipantOpen] = useState(false);
  const [newParticipantUser, setNewParticipantUser] = useState<TargetRef[]>([]);
  const [newParticipantDepartment, setNewParticipantDepartment] = useState<TargetRef[]>([]);
  const [addParticipantError, setAddParticipantError] = useState<string | null>(null);
  const [removeAssignmentId, setRemoveAssignmentId] = useState<string | null>(null);

  // "Create course" from an approved response. A participant can have several responses, each with its
  // own approval — if more than one is approved, `chooser` asks which one the course is built from.
  const [courseSource, setCourseSource] = useState<{ source: CourseSource; title: string } | null>(null);
  const [chooser, setChooser] = useState<{ assignmentId: string; options: ApprovedResponseChoice[] } | null>(null);
  const [exportAssignment, setExportAssignment] = useState<AssignmentRow | null>(null);
  const [exportAllOpen, setExportAllOpen] = useState(false);
  const [tab, setTab] = useState<"responses" | "report" | "activity">("responses");
  const [courseLookupError, setCourseLookupError] = useState<string | null>(null);

  async function startCreateCourse(assignmentId: string) {
    setCourseLookupError(null);
    try {
      const { data } = await tenantFetch<{
        data: { responses: { id: string; approvalStatus: string; values: Record<string, unknown> }[] };
      }>(`/tna-exercises/${exerciseId}/assignments/${assignmentId}`, { subdomain });
      const options = data.responses
        .filter((r) => r.approvalStatus === "approved")
        .map((r, index) => {
          const skillGap = r.values["skill_gap"];
          return { id: r.id, title: typeof skillGap === "string" && skillGap.trim() ? skillGap : `Response ${index + 1}` };
        });
      if (options.length === 0) {
        setCourseLookupError("This participant has no approved response to create a course from.");
      } else if (options.length === 1) {
        setCourseSource({ source: { kind: "tna_response", exerciseId, assignmentId, responseId: options[0].id }, title: options[0].title });
      } else {
        setChooser({ assignmentId, options });
      }
    } catch (err) {
      setCourseLookupError((err as Error).message);
    }
  }

  function actionsForAssignment(row: AssignmentRow): RowAction[] {
    const actions: RowAction[] = [];
    if (row.status === "submitted") {
      actions.push({ label: "View", onClick: () => router.push(`/strategy/training-needs-analysis/${exerciseId}/assignments/${row.id}`) });
    }
    if (row.status === "submitted") {
      actions.push({ label: "Export", onClick: () => setExportAssignment(row) });
    }
    if (canCreateCourse && row.approvedResponseCount > 0) {
      actions.push({ label: "Create course", onClick: () => startCreateCourse(row.id) });
    }
    if (row.status === "pending" && canManage && exercise?.status !== "committed") {
      actions.push({ label: "Remove", danger: true, onClick: () => setRemoveAssignmentId(row.id) });
    }
    return actions;
  }

  const exerciseQuery = useQuery({
    queryKey: ["tna-exercise", exerciseId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: ExerciseDetail }>(`/tna-exercises/${exerciseId}`, { subdomain });
      return data;
    },
  });
  const exercise = exerciseQuery.data;

  // One-shot success toast after redirecting back from the full-screen edit page
  // (tna-exercise-form.tsx), matching business-objectives-client.tsx's own pattern.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("updated") === "1") {
      setToast({ message: "TNA exercise updated.", variant: "success" });
      router.replace(`/strategy/training-needs-analysis/${exerciseId}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Server-side search / status filter / pagination — a large exercise can have thousands of
  // participants, so the roster is fetched a page at a time.
  const [rosterSearchInput, setRosterSearchInput] = useState("");
  const [rosterSearch, setRosterSearch] = useState("");
  const [rosterStatus, setRosterStatus] = useState<"" | "pending" | "submitted">("");
  const [rosterPage, setRosterPage] = useState(1);
  useEffect(() => {
    const handle = setTimeout(() => {
      setRosterSearch(rosterSearchInput.trim());
      setRosterPage(1);
    }, 300);
    return () => clearTimeout(handle);
  }, [rosterSearchInput]);

  const assignmentsQuery = useQuery({
    queryKey: ["tna-exercise-assignments", exerciseId, subdomain, rosterPage, rosterSearch, rosterStatus],
    queryFn: async () => {
      const params = new URLSearchParams({ page: String(rosterPage), pageSize: String(ROSTER_PAGE_SIZE) });
      if (rosterSearch) params.set("search", rosterSearch);
      if (rosterStatus) params.set("status", rosterStatus);
      return tenantFetch<{ data: AssignmentRow[]; pagination: { page: number; pageSize: number; total: number } }>(
        `/tna-exercises/${exerciseId}/assignments?${params.toString()}`,
        { subdomain },
      );
    },
    enabled: !!exercise && exercise.status !== "draft",
    placeholderData: (previous) => previous,
  });
  const assignments = assignmentsQuery.data?.data ?? [];
  const rosterTotal = assignmentsQuery.data?.pagination.total ?? 0;
  const rosterFiltered = rosterSearch !== "" || rosterStatus !== "";

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: ["tna-exercise", exerciseId, subdomain] });
    queryClient.invalidateQueries({ queryKey: ["tna-exercise-assignments", exerciseId, subdomain] });
    queryClient.invalidateQueries({ queryKey: ["tna-exercises", subdomain] });
  }

  const actionMutation = useMutation({
    mutationFn: async ({
      action,
      confirmDespitePending,
    }: {
      action: "start" | "close" | "reopen" | "begin-review" | "commit";
      confirmDespitePending?: boolean;
    }) => {
      await tenantFetch(`/tna-exercises/${exerciseId}/${action}`, {
        method: "POST",
        subdomain,
        body: action === "commit" ? { confirmDespitePending: !!confirmDespitePending } : undefined,
      });
    },
    onSuccess: (_data, { action }) => {
      setActionError(null);
      const messages: Record<string, string> = {
        start: "TNA started — assignments created.",
        close: "TNA closed.",
        reopen: "TNA reopened.",
        "begin-review": "TNA moved to review.",
        commit: "TNA committed.",
      };
      setToast({ message: messages[action], variant: "success" });
      invalidate();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  function handleCommitClick() {
    if ((exercise?.progress.pending ?? 0) > 0) {
      setCommitConfirmOpen(true);
    } else {
      actionMutation.mutate({ action: "commit" });
    }
  }

  const deleteMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/tna-exercises/${exerciseId}`, { method: "DELETE", subdomain });
    },
    onSuccess: () => router.push("/strategy/training-needs-analysis"),
    onError: (err: Error) => setActionError(err.message),
  });

  const duplicateMutation = useMutation({
    mutationFn: async () => {
      const { data } = await tenantFetch<{ data: { id: string } }>(`/tna-exercises/${exerciseId}/duplicate`, { method: "POST", subdomain });
      return data.id;
    },
    // The copy is a draft with a fresh deadline and a "(copy)" title — open it in the editor to adjust.
    onSuccess: (newId) => router.push(`/strategy/training-needs-analysis/${newId}/edit`),
    onError: (err: Error) => setActionError(err.message),
  });

  const addParticipantMutation = useMutation({
    mutationFn: async () => {
      if (newParticipantUser.length === 0) throw new Error("Select a person to add.");
      await tenantFetch(`/tna-exercises/${exerciseId}/assignments`, {
        method: "POST",
        subdomain,
        body: { userId: newParticipantUser[0]!.id, departmentId: newParticipantDepartment[0]?.id ?? null },
      });
    },
    onSuccess: () => {
      setAddParticipantOpen(false);
      setNewParticipantUser([]);
      setNewParticipantDepartment([]);
      setAddParticipantError(null);
      setToast({ message: "Participant added.", variant: "success" });
      invalidate();
    },
    onError: (err: Error) => setAddParticipantError(err.message),
  });

  const removeAssignmentMutation = useMutation({
    mutationFn: async (assignmentId: string) => {
      await tenantFetch(`/tna-assignments/${assignmentId}`, { method: "DELETE", subdomain });
    },
    onSuccess: () => {
      setRemoveAssignmentId(null);
      setToast({ message: "Participant removed.", variant: "success" });
      invalidate();
    },
    onError: (err: Error) => {
      setRemoveAssignmentId(null);
      setActionError(err.message);
    },
  });

  if (exerciseQuery.isPending) {
    return (
      <main className="px-4 py-6 md:px-8 md:py-8">
        <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
      </main>
    );
  }
  if (!exercise) {
    return (
      <main className="px-4 py-6 md:px-8 md:py-8">
        <div className="banner-error">This TNA exercise couldn&apos;t be found.</div>
      </main>
    );
  }

  const targetSummary = exercise.targetsAllDepartments
    ? "All departments"
    : exercise.targets.length === 0
      ? "No targets configured"
      : exercise.targets
          .map((t) => t.departmentName ?? t.roleName ?? t.userName)
          .filter(Boolean)
          .join(", ");

  return (
    <main className="px-4 py-6 md:px-8 md:py-8">
      <button
        type="button"
        className="mb-4 flex cursor-pointer items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-primary"
        onClick={() => router.push("/strategy/training-needs-analysis")}
      >
        <ArrowLeft className="h-4 w-4" />
        Training Needs Analysis
      </button>

      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="shell-page-header-title text-xl">{exercise.title}</h1>
          <Badge variant={STATUS_BADGE[exercise.status]}>{STATUS_LABEL[exercise.status]}</Badge>
          {exercise.status === "active" && exercise.pastDeadline && <Badge variant="warning">Overdue</Badge>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {exercise.status !== "draft" && (
            <Button variant="secondary" onClick={() => setExportAllOpen(true)}>
              Export responses
            </Button>
          )}
          {canManage && (
            <Button variant="secondary" isLoading={duplicateMutation.isPending} onClick={() => duplicateMutation.mutate()}>
              Duplicate
            </Button>
          )}
          {canManage && (
            <>
              {exercise.status === "draft" && (
                <>
                  <Button variant="secondary" onClick={() => router.push(`/strategy/training-needs-analysis/${exerciseId}/edit`)}>
                    Edit
                  </Button>
                  <Button variant="secondary" onClick={() => setDeleteConfirmOpen(true)}>
                    Delete
                  </Button>
                  <Button isLoading={actionMutation.isPending} onClick={() => actionMutation.mutate({ action: "start" })}>
                    Start TNA
                  </Button>
                </>
              )}
              {(exercise.status === "active" || exercise.status === "closed" || exercise.status === "under_review") && (
                <Button variant="secondary" onClick={() => router.push(`/strategy/training-needs-analysis/${exerciseId}/edit`)}>
                  Edit dates
                </Button>
              )}
              {exercise.status === "active" && (
                <Button isLoading={actionMutation.isPending} onClick={() => actionMutation.mutate({ action: "close" })}>
                  Close
                </Button>
              )}
              {exercise.status === "closed" && (
                <>
                  <Button
                    variant="secondary"
                    isLoading={actionMutation.isPending}
                    onClick={() => actionMutation.mutate({ action: "reopen" })}
                  >
                    Reopen
                  </Button>
                  <Button isLoading={actionMutation.isPending} onClick={() => actionMutation.mutate({ action: "begin-review" })}>
                    Begin Review
                  </Button>
                </>
              )}
              {exercise.status === "under_review" && (
                <Button isLoading={actionMutation.isPending} onClick={handleCommitClick}>
                  Commit
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {actionError && <div className="banner-error mt-4">{actionError}</div>}
      {courseLookupError && <div className="banner-error mt-4">{courseLookupError}</div>}

      <Card className="mt-6 space-y-4 p-6">
        <h2 className="text-sm font-semibold text-primary">Overview</h2>
        {exercise.description && <p className="text-sm text-secondary">{exercise.description}</p>}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">Started</p>
            <p className="mt-1 text-sm text-primary">
              {exercise.startedAt ? formatDate(exercise.startedAt.slice(0, 10)) : "Not started yet"}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">Deadline</p>
            <p className="mt-1 text-sm text-primary">{formatDate(exercise.endDate)}</p>
          </div>
          <div className="col-span-2">
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">Targets</p>
            <p className="mt-1 truncate text-sm text-primary" title={targetSummary}>
              {targetSummary}
            </p>
          </div>
        </div>
        {exercise.committedByName && (
          <p className="text-xs text-slate-500">
            Committed by {exercise.committedByName} on {exercise.committedAt ? formatDate(exercise.committedAt.slice(0, 10)) : ""}
          </p>
        )}
      </Card>

      <Card className="mt-4 space-y-3 p-6">
        <h2 className="text-sm font-semibold text-primary">Progress</h2>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div>
            <p className="text-2xl font-bold text-primary">{exercise.progress.assigned}</p>
            <p className="text-xs text-slate-500">Assigned</p>
          </div>
          <div>
            <p className="text-2xl font-bold text-primary">{exercise.progress.submitted}</p>
            <p className="text-xs text-slate-500">Submitted</p>
          </div>
          <div>
            <p className="text-2xl font-bold text-primary">{exercise.progress.pending}</p>
            <p className="text-xs text-slate-500">Pending</p>
          </div>
          <div>
            <p className="text-2xl font-bold text-primary">{exercise.progress.completionPercent}%</p>
            <p className="text-xs text-slate-500">Completion</p>
          </div>
        </div>
      </Card>

      {exercise.status !== "draft" && (
        <div className="mt-6 flex gap-1 border-b border-border" role="tablist">
          {([["responses", "Responses"], ["report", "Report"], ...(canManage ? ([["activity", "Activity"]] as const) : [])] as const).map(
            ([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`-mb-px cursor-pointer border-b-2 px-4 py-2 text-sm font-medium ${
                  tab === key ? "border-cta text-primary" : "border-transparent text-slate-500 hover:text-primary"
                }`}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ),
          )}
        </div>
      )}

      {exercise.status !== "draft" && tab === "report" && (
        <div className="mt-4">
          <TnaReportTab subdomain={subdomain} exerciseId={exerciseId} />
        </div>
      )}
      {exercise.status !== "draft" && tab === "activity" && canManage && (
        <div className="mt-4">
          <TnaActivityTab subdomain={subdomain} exerciseId={exerciseId} />
        </div>
      )}

      {exercise.status !== "draft" && tab === "responses" && (
        <Card className="mt-4 overflow-hidden p-0">
          <div className="flex items-center justify-between p-4">
            <h2 className="text-sm font-semibold text-primary">Responses</h2>
            {canManage && exercise.status !== "committed" && (
              <Button variant="secondary" onClick={() => setAddParticipantOpen(true)}>
                Add participant
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3">
            <input
              type="search"
              className="field-input max-w-xs"
              placeholder="Search participants…"
              aria-label="Search participants"
              value={rosterSearchInput}
              onChange={(e) => setRosterSearchInput(e.target.value)}
            />
            <select
              className="field-input max-w-[10rem]"
              aria-label="Filter by status"
              value={rosterStatus}
              onChange={(e) => {
                setRosterStatus(e.target.value as "" | "pending" | "submitted");
                setRosterPage(1);
              }}
            >
              <option value="">All statuses</option>
              <option value="pending">Pending</option>
              <option value="submitted">Submitted</option>
            </select>
          </div>
          {assignmentsQuery.isPending ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
          ) : assignmentsQuery.isError ? (
            <div className="p-8 text-center text-sm text-red-600">{(assignmentsQuery.error as Error).message}</div>
          ) : assignments.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              {rosterFiltered ? "No participants match your filters." : "No participants were assigned."}
            </div>
          ) : (
            <div className="table-scroll">
              <table className="w-full min-w-[640px] table-fixed divide-y divide-border text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium whitespace-nowrap text-slate-600">Participant</th>
                    <th className="px-4 py-2 text-left font-medium whitespace-nowrap text-slate-600">Department</th>
                    <th className="px-4 py-2 text-left font-medium whitespace-nowrap text-slate-600">Submitted</th>
                    <th className="px-4 py-2 text-left font-medium whitespace-nowrap text-slate-600">Status</th>
                    <th className="px-4 py-2 text-right font-medium whitespace-nowrap text-slate-600">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {assignments.map((row) => (
                    <tr key={row.id} className="border-t border-border hover:bg-slate-50">
                      <td className="truncate px-4 py-3 text-sm text-primary" title={row.userName ?? ""}>
                        {row.userName ?? "—"}
                      </td>
                      <td className="truncate px-4 py-3 text-sm text-secondary">{row.departmentName ?? "—"}</td>
                      <td className="px-4 py-3 text-sm text-secondary whitespace-nowrap">
                        {row.submittedAt ? formatDate(row.submittedAt.slice(0, 10)) : "—"}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        <Badge variant={row.status === "submitted" ? "success" : "warning"}>
                          {row.status === "submitted" ? "Submitted" : "Pending"}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right text-sm">
                        <div className="flex justify-end">
                          <RowActionsMenu actions={actionsForAssignment(row)} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rosterTotal > ROSTER_PAGE_SIZE && (
            <div className="border-t border-border p-3">
              <Pagination page={rosterPage} pageSize={ROSTER_PAGE_SIZE} total={rosterTotal} onPageChange={setRosterPage} />
            </div>
          )}
        </Card>
      )}

      <Modal open={deleteConfirmOpen} onClose={() => setDeleteConfirmOpen(false)} title={`Delete "${capitalizeFirst(exercise.title)}"?`}>
        <div className="space-y-4">
          <p className="text-sm text-secondary">This can&apos;t be undone. Are you sure you want to delete this draft TNA exercise?</p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setDeleteConfirmOpen(false)}>
              Cancel
            </Button>
            <Button isLoading={deleteMutation.isPending} onClick={() => deleteMutation.mutate()}>
              Delete
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={commitConfirmOpen} onClose={() => setCommitConfirmOpen(false)} title="Commit with pending responses?">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            {exercise.progress.pending} of {exercise.progress.assigned} assignment(s) are still pending. Committing finalizes this TNA —
            pending assignments will never be submittable afterward. This can&apos;t be undone.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setCommitConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              isLoading={actionMutation.isPending}
              onClick={() => {
                setCommitConfirmOpen(false);
                actionMutation.mutate({ action: "commit", confirmDespitePending: true });
              }}
            >
              Commit anyway
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={addParticipantOpen}
        onClose={() => {
          setAddParticipantOpen(false);
          setNewParticipantUser([]);
          setNewParticipantDepartment([]);
          setAddParticipantError(null);
        }}
        title="Add participant"
      >
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            Manually add someone to this exercise&apos;s roster — for example, if a department&apos;s manager changed after Start, or
            someone was missed by the original targeting.
          </p>
          {addParticipantError && <div className="banner-error">{addParticipantError}</div>}
          <TargetPicker
            subdomain={subdomain}
            label="Person"
            queryKey="tna-add-participant-users"
            path="/users?pageSize=100"
            nameOf={(u) => `${u.fullName as string} (${u.email as string})`}
            selected={newParticipantUser}
            onChange={(next) => setNewParticipantUser(next.slice(-1))}
            placeholder="Search users…"
          />
          <TargetPicker
            subdomain={subdomain}
            label="Department context (optional)"
            queryKey="tna-add-participant-departments"
            path="/departments"
            nameOf={(d) => d.name as string}
            selected={newParticipantDepartment}
            onChange={(next) => setNewParticipantDepartment(next.slice(-1))}
            placeholder="Search departments…"
          />
          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button variant="secondary" onClick={() => setAddParticipantOpen(false)}>
              Cancel
            </Button>
            <Button isLoading={addParticipantMutation.isPending} onClick={() => addParticipantMutation.mutate()}>
              Add
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!removeAssignmentId} onClose={() => setRemoveAssignmentId(null)} title="Remove participant?">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            They will no longer be part of this exercise&apos;s roster and won&apos;t be able to submit a response.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setRemoveAssignmentId(null)}>
              Cancel
            </Button>
            <Button
              isLoading={removeAssignmentMutation.isPending}
              onClick={() => removeAssignmentId && removeAssignmentMutation.mutate(removeAssignmentId)}
            >
              Remove
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!chooser} onClose={() => setChooser(null)} title="Which response should the course be built from?">
        <div className="space-y-2">
          <p className="text-sm text-secondary">This participant has more than one approved response.</p>
          {chooser?.options.map((option) => (
            <button
              key={option.id}
              type="button"
              className="block w-full cursor-pointer rounded-lg border border-border px-3 py-2 text-left text-sm font-medium text-primary hover:bg-slate-50"
              onClick={() => {
                setCourseSource({
                  source: { kind: "tna_response", exerciseId, assignmentId: chooser.assignmentId, responseId: option.id },
                  title: option.title,
                });
                setChooser(null);
              }}
            >
              {option.title}
            </button>
          ))}
        </div>
      </Modal>

      <ExportRecordModal
        open={exportAllOpen}
        title={exercise.title}
        load={() => buildTnaExerciseExport(subdomain, exerciseId)}
        onClose={() => setExportAllOpen(false)}
      />

      <ExportRecordModal
        open={!!exportAssignment}
        title={exportAssignment?.userName ?? "response"}
        load={() => buildTnaAssignmentExport(subdomain, exerciseId, exportAssignment!.id)}
        onClose={() => setExportAssignment(null)}
      />

      <CreateCourseFromSource
        subdomain={subdomain}
        source={courseSource?.source ?? null}
        sourceTitle={courseSource?.title ?? ""}
        onClose={() => setCourseSource(null)}
      />

      {toast && <Toast message={toast.message} variant={toast.variant} onDismiss={() => setToast(null)} />}
    </main>
  );
}
