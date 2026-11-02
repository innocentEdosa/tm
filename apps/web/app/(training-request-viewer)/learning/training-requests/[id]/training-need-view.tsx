"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, MessageSquare, X } from "lucide-react";
import { Card, Badge, Button, Modal, Drawer, type BadgeProps } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { capitalizeFirst } from "@/lib/capitalize-first";
import TargetPicker, { type TargetRef } from "@/app/_shared/tna/target-picker";
import { STATUS_LABEL, STATUS_BADGE_VARIANT, type TrainingNeedStatus } from "@/app/(dashboard-shell)/learning/training-requests/status";

type Priority = "low" | "medium" | "high";
type CustomFieldType = "text" | "textarea" | "number" | "date" | "select" | "multiselect";
type ApprovalStatus = "pending" | "under_review" | "approved";

const PRIORITY_LABEL: Record<Priority, string> = { low: "Low", medium: "Medium", high: "High" };
const PRIORITY_BADGE: Record<Priority, "neutral" | "warning" | "accent"> = {
  low: "neutral",
  medium: "warning",
  high: "accent",
};

const APPROVAL_STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: "Pending",
  under_review: "Under Review",
  approved: "Approved",
};
const APPROVAL_STATUS_BADGE: Record<ApprovalStatus, BadgeProps["variant"]> = {
  pending: "neutral",
  under_review: "warning",
  approved: "success",
};

interface CustomFieldDefinition {
  id: string;
  fieldKey: string;
  label: string;
  fieldType: CustomFieldType;
  options: string[] | null;
  isRequired: boolean;
  isSystem: boolean;
}

interface TrainingNeedDetail {
  id: string;
  departmentId: string;
  departmentName: string | null;
  title: string;
  priority: Priority;
  status: TrainingNeedStatus;
  createdByUserId: string | null;
  createdByName: string | null;
  submittedAt: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
}

interface ApproverRow {
  userId: string;
  userName: string;
  assignedAt: string;
  approvedAt: string | null;
}

interface CommentRow {
  id: string;
  authorUserId: string;
  authorName: string;
  parentCommentId: string | null;
  body: string;
  createdAt: string;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const datePart = date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  const timePart = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${datePart} · ${timePart}`;
}

/** `pending` (no approver assigned), `under_review` (some assigned, not all approved) or `approved`
 * — derived from the approvers list and the request's own status, mirroring the TNA response badge. */
function deriveApprovalStatus(status: TrainingNeedStatus, approvers: ApproverRow[]): ApprovalStatus {
  if (status === "approved") return "approved";
  return approvers.length > 0 ? "under_review" : "pending";
}

function approversQueryKey(trainingNeedId: string, subdomain: string) {
  return ["training-need-approvers", trainingNeedId, subdomain];
}

/**
 * Approvers + the approval decision — the request is only `approved` once every assigned approver
 * has individually approved it (decided server-side, never here). Renders nothing if the approvers
 * GET fails: the server already 404s for a caller who may not see them.
 */
function ApprovalSection({
  trainingNeedId,
  status,
  approvers,
  approversLoaded,
  approversError,
  subdomain,
  canManageApprovals,
  canApproveNow,
  approveMutation,
  entryQueryKey,
}: {
  trainingNeedId: string;
  status: TrainingNeedStatus;
  approvers: ApproverRow[];
  approversLoaded: boolean;
  approversError: string | null;
  subdomain: string;
  canManageApprovals: boolean;
  canApproveNow: (approver?: ApproverRow) => boolean;
  approveMutation: { isPending: boolean; error: Error | null; mutate: () => void };
  entryQueryKey: unknown[];
}) {
  const queryClient = useQueryClient();
  const [newApprover, setNewApprover] = useState<TargetRef[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reopenConfirmOpen, setReopenConfirmOpen] = useState(false);
  const [assignFormOpen, setAssignFormOpen] = useState(false);

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: approversQueryKey(trainingNeedId, subdomain) });
    queryClient.invalidateQueries({ queryKey: entryQueryKey });
  }

  const assignMutation = useMutation({
    mutationFn: async () => {
      if (newApprover.length === 0) throw new Error("Select a person to assign.");
      await tenantFetch(`/training-needs/${trainingNeedId}/approvers`, { method: "POST", subdomain, body: { userId: newApprover[0]!.id } });
    },
    onSuccess: () => {
      setNewApprover([]);
      setActionError(null);
      setAssignFormOpen(false);
      invalidate();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const removeMutation = useMutation({
    mutationFn: async (userId: string) => {
      await tenantFetch(`/training-needs/${trainingNeedId}/approvers/${userId}`, { method: "DELETE", subdomain });
    },
    onSuccess: () => {
      setActionError(null);
      invalidate();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const reopenMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/training-needs/${trainingNeedId}/reopen`, { method: "POST", subdomain });
    },
    onSuccess: () => {
      setReopenConfirmOpen(false);
      setActionError(null);
      invalidate();
    },
    onError: (err: Error) => {
      setReopenConfirmOpen(false);
      setActionError(err.message);
    },
  });

  if (!approversLoaded) {
    // The server 404s for someone who may not see approvers, so stay silent for them — but a manager
    // who can't load this list needs to know why, not see the section vanish.
    return canManageApprovals && approversError ? (
      <div className="mt-6 border-t border-border pt-6">
        <h3 className="text-sm font-semibold text-primary">Approvers</h3>
        <div className="banner-error mt-3">Couldn&apos;t load approvers: {approversError}</div>
      </div>
    ) : null;
  }
  const approvalStatus = deriveApprovalStatus(status, approvers);
  const showAssignForm = canManageApprovals && status !== "draft" && (assignFormOpen || approvers.length === 0);
  const selfCanApproveWithoutRow = canApproveNow(undefined);

  return (
    <div className="mt-6 border-t border-border pt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-primary">Approvers</h3>
          <Badge variant={APPROVAL_STATUS_BADGE[approvalStatus]}>{APPROVAL_STATUS_LABEL[approvalStatus]}</Badge>
        </div>
        {canManageApprovals && status === "approved" && (
          <Button variant="secondary" onClick={() => setReopenConfirmOpen(true)}>
            Reopen for review
          </Button>
        )}
      </div>

      {actionError && <div className="banner-error mt-3">{actionError}</div>}
      {approveMutation.error && <div className="banner-error mt-3">{approveMutation.error.message}</div>}

      <ul className="mt-3 space-y-2">
        {approvers.length === 0 && <p className="text-sm text-slate-500">No approvers assigned yet.</p>}
        {approvers.map((approver) => (
          <li key={approver.userId} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-primary">{approver.userName}</p>
              <p className="text-xs text-slate-500">{approver.approvedAt ? `Approved ${formatDateTime(approver.approvedAt)}` : "Waiting"}</p>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {canApproveNow(approver) && (
                <Button isLoading={approveMutation.isPending} onClick={() => approveMutation.mutate()}>
                  Approve
                </Button>
              )}
              {canManageApprovals && (
                <button
                  type="button"
                  aria-label={`Remove ${approver.userName}`}
                  className="cursor-pointer text-slate-400 hover:text-red-600"
                  disabled={removeMutation.isPending}
                  onClick={() => removeMutation.mutate(approver.userId)}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {canManageApprovals && status === "draft" && (
        <p className="mt-4 text-sm text-slate-500">Approvers can be assigned once this request has been submitted.</p>
      )}

      {selfCanApproveWithoutRow && status === "submitted" && (
        <div className="mt-3 flex justify-end">
          <Button isLoading={approveMutation.isPending} onClick={() => approveMutation.mutate()}>
            Approve as me
          </Button>
        </div>
      )}

      {canManageApprovals && status !== "draft" && !showAssignForm && (
        <div className="mt-4 flex justify-end">
          <button type="button" className="cursor-pointer text-sm font-medium text-cta hover:underline" onClick={() => setAssignFormOpen(true)}>
            Assign approvers
          </button>
        </div>
      )}

      {showAssignForm && (
        <div className="mt-4">
          <TargetPicker
            subdomain={subdomain}
            label="Assign approver"
            queryKey="training-need-approver-candidates"
            path="/users?pageSize=100"
            nameOf={(u) => `${u.fullName as string} (${u.email as string})`}
            selected={newApprover}
            onChange={(next) => setNewApprover(next.slice(-1))}
            placeholder="Search users…"
          />
          <Button className="mt-2" isLoading={assignMutation.isPending} onClick={() => assignMutation.mutate()}>
            Assign
          </Button>
        </div>
      )}

      <Modal open={reopenConfirmOpen} onClose={() => setReopenConfirmOpen(false)} title="Reopen for review?">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            This discards every existing approval on this request — every assigned approver will need to approve again.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setReopenConfirmOpen(false)}>
              Cancel
            </Button>
            <Button isLoading={reopenMutation.isPending} onClick={() => reopenMutation.mutate()}>
              Reopen
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

/** Threaded discussion, one level of nesting. Renders nothing if the GET fails (the server 404s for
 * a caller who may not take part). */
function CommentsSection({ trainingNeedId, subdomain }: { trainingNeedId: string; subdomain: string }) {
  const queryClient = useQueryClient();
  const [newComment, setNewComment] = useState("");
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");
  const [postError, setPostError] = useState<string | null>(null);

  const commentsQueryKey = ["training-need-comments", trainingNeedId, subdomain];
  const commentsQuery = useQuery({
    queryKey: commentsQueryKey,
    queryFn: () => tenantFetch<{ data: CommentRow[] }>(`/training-needs/${trainingNeedId}/comments`, { subdomain }),
    retry: false,
  });

  const postMutation = useMutation({
    mutationFn: async ({ body, parentCommentId }: { body: string; parentCommentId?: string }) => {
      await tenantFetch(`/training-needs/${trainingNeedId}/comments`, { method: "POST", subdomain, body: { body, parentCommentId } });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: commentsQueryKey });
      setNewComment("");
      setReplyBody("");
      setReplyingToId(null);
      setPostError(null);
    },
    onError: (err: Error) => setPostError(err.message),
  });

  if (commentsQuery.isError) return null;

  const comments = commentsQuery.data?.data ?? [];
  const topLevelComments = comments.filter((c) => !c.parentCommentId);
  const repliesByParentId = new Map<string, CommentRow[]>();
  for (const comment of comments) {
    if (!comment.parentCommentId) continue;
    const bucket = repliesByParentId.get(comment.parentCommentId) ?? [];
    bucket.push(comment);
    repliesByParentId.set(comment.parentCommentId, bucket);
  }

  return (
    <div>
      <h3 className="text-sm font-semibold text-primary">Comments</h3>
      {postError && <div className="banner-error mt-3">{postError}</div>}

      <div className="mt-3 space-y-4">
        {topLevelComments.length === 0 && <p className="text-sm text-slate-500">No comments yet.</p>}
        {topLevelComments.map((comment) => (
          <div key={comment.id}>
            <p className="text-sm">
              <span className="font-medium text-primary">{comment.authorName}</span>{" "}
              <span className="text-xs text-slate-500">{formatDateTime(comment.createdAt)}</span>
            </p>
            <p className="mt-0.5 text-sm whitespace-pre-wrap text-secondary">{comment.body}</p>
            <button
              type="button"
              className="mt-1 cursor-pointer text-xs font-medium text-cta hover:underline"
              onClick={() => setReplyingToId(replyingToId === comment.id ? null : comment.id)}
            >
              Reply
            </button>

            {(repliesByParentId.get(comment.id) ?? []).map((reply) => (
              <div key={reply.id} className="mt-2 ml-6 border-l-2 border-border pl-3">
                <p className="text-sm">
                  <span className="font-medium text-primary">{reply.authorName}</span>{" "}
                  <span className="text-xs text-slate-500">{formatDateTime(reply.createdAt)}</span>
                </p>
                <p className="mt-0.5 text-sm whitespace-pre-wrap text-secondary">{reply.body}</p>
              </div>
            ))}

            {replyingToId === comment.id && (
              <div className="mt-2 ml-6 flex gap-2">
                <input className="field-input" placeholder="Write a reply…" value={replyBody} onChange={(e) => setReplyBody(e.target.value)} />
                <Button
                  isLoading={postMutation.isPending}
                  onClick={() => replyBody.trim() && postMutation.mutate({ body: replyBody.trim(), parentCommentId: comment.id })}
                >
                  Reply
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="mt-4 flex gap-2">
        <input className="field-input" placeholder="Add a comment…" value={newComment} onChange={(e) => setNewComment(e.target.value)} />
        <Button isLoading={postMutation.isPending} onClick={() => newComment.trim() && postMutation.mutate({ body: newComment.trim() })}>
          Comment
        </Button>
      </div>
    </div>
  );
}

/** Mirrors Department's own read-only `FieldValue` — an empty value reads as a deliberate, described
 * absence rather than a bare dash. */
function ViewField({ label, value, placeholder }: { label: string; value: React.ReactNode; placeholder: string }) {
  const isEmpty = value === null || value === undefined || value === "";
  return (
    <div>
      <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">{label}</p>
      {isEmpty ? (
        <p className="mt-1 text-sm italic text-slate-400">{placeholder}</p>
      ) : (
        <p className="mt-1 text-sm whitespace-pre-wrap text-primary">{value}</p>
      )}
    </div>
  );
}

/**
 * Full-screen read-only view of one training request, laid out like the TNA response viewer
 * (`tna-response-view-client.tsx`): a header with back arrow, the creator and department, the
 * approval badge, and an "Approvals & comments" drawer. A training request is a single record, so
 * there is no sidebar list — just the answers in one card.
 */
export default function TrainingNeedView({
  subdomain,
  trainingNeedId,
  canApprove,
  canManageApprovals,
  currentUserId,
}: {
  subdomain: string;
  trainingNeedId: string;
  canApprove: boolean;
  canManageApprovals: boolean;
  currentUserId: string;
}) {
  const router = useRouter();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const queryClient = useQueryClient();

  const entryQueryKey = ["training-need", trainingNeedId, subdomain];
  const entryQuery = useQuery({
    queryKey: entryQueryKey,
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: TrainingNeedDetail }>(`/training-needs/${trainingNeedId}`, { subdomain });
      return data;
    },
    retry: false,
  });

  const customFieldsQuery = useQuery({
    queryKey: ["training-need-form-fields", subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: CustomFieldDefinition[] }>("/form-fields?formKey=training_needs_analysis", { subdomain });
      return data.filter((f) => !f.isSystem);
    },
  });

  const customFieldValuesQuery = useQuery({
    queryKey: ["training-need-custom-field-values", trainingNeedId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: Record<string, unknown> }>(
        `/custom-field-values?formKey=training_needs_analysis&entityId=${trainingNeedId}`,
        { subdomain },
      );
      return data;
    },
  });

  const approversQuery = useQuery({
    queryKey: approversQueryKey(trainingNeedId, subdomain),
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: ApproverRow[] }>(`/training-needs/${trainingNeedId}/approvers`, { subdomain });
      return data;
    },
    retry: false,
    enabled: !!entryQuery.data,
  });
  const approvers = approversQuery.data ?? [];

  const approveMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/training-needs/${trainingNeedId}/approvers/${currentUserId}/approve`, { method: "POST", subdomain });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: approversQueryKey(trainingNeedId, subdomain) });
      queryClient.invalidateQueries({ queryKey: entryQueryKey });
    },
  });

  const entry = entryQuery.data ?? null;
  const customFields = customFieldsQuery.data ?? [];
  const customFieldValues = customFieldValuesQuery.data ?? {};

  // The caller's own Approve action: either they're an assigned approver who hasn't approved yet, or
  // they hold training_request.approve and aren't on the list (the server adds them as they approve).
  function canApproveNow(approver?: ApproverRow): boolean {
    if (!entry || entry.status === "draft") return false;
    if (approver) return approver.userId === currentUserId && !approver.approvedAt;
    return canApprove && entry.status === "submitted" && !approvers.some((a) => a.userId === currentUserId);
  }
  const approvalStatus = entry ? deriveApprovalStatus(entry.status, approvers) : "pending";
  // One status shown everywhere on this page (header and card): the approval status once submitted,
  // "Draft" before that — never the raw record status alongside it, which reads "Submitted" while the
  // approval badge says "Under Review".
  const statusBadge = entry ? (
    entry.status === "draft" ? (
      <Badge variant={STATUS_BADGE_VARIANT.draft}>{STATUS_LABEL.draft}</Badge>
    ) : (
      <Badge variant={APPROVAL_STATUS_BADGE[approvalStatus]}>{APPROVAL_STATUS_LABEL[approvalStatus]}</Badge>
    )
  ) : null;

  return (
    <div className="flex h-screen flex-col bg-slate-50">
      <header className="z-20 flex shrink-0 items-center justify-between gap-4 border-b border-border bg-white px-8 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            aria-label="Back to training requests"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
            onClick={() => router.push("/learning/training-requests")}
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="shell-page-header-title truncate text-xl">{capitalizeFirst(entry?.title ?? "Training request")}</h1>
              {entry?.departmentName && (
                <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">{entry.departmentName}</span>
              )}
            </div>
            {entry?.createdByName && <p className="truncate text-xs text-slate-500">Training request by {entry.createdByName}</p>}
          </div>
        </div>

        {entry && (
          <div className="flex shrink-0 items-center gap-3">
            {statusBadge}
            <Button variant="secondary" onClick={() => setDrawerOpen(true)}>
              <MessageSquare className="h-4 w-4" />
              Approvals & comments
            </Button>
          </div>
        )}
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-8 py-8">
          {entryQuery.isPending ? (
            <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
          ) : !entry ? (
            <div className="banner-error">{(entryQuery.error as Error | null)?.message ?? "This training request couldn't be found."}</div>
          ) : (
            <Card className="overflow-hidden border-l-4 border-l-amber-400 p-6">
              <h2 className="text-lg font-semibold text-primary">{capitalizeFirst(entry.title)}</h2>
              {entry.submittedAt && <p className="mt-1 text-xs text-slate-500">Submitted {formatDateTime(entry.submittedAt)}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <Badge variant={PRIORITY_BADGE[entry.priority]}>{PRIORITY_LABEL[entry.priority]} priority</Badge>
                {statusBadge}
              </div>
              <div className="mt-5 space-y-4 border-t border-border pt-4">
                <ViewField label="Department" value={entry.departmentName} placeholder="Not recorded" />
                <ViewField label="Created by" value={entry.createdByName} placeholder="Not recorded" />
                {entry.status === "approved" && (
                  <ViewField
                    label="Approved by"
                    value={entry.approvedByName ? `${entry.approvedByName}${entry.approvedAt ? ` on ${new Date(entry.approvedAt).toLocaleDateString()}` : ""}` : null}
                    placeholder="Not recorded"
                  />
                )}
                {customFields.map((field) => {
                  const value = customFieldValues[field.fieldKey];
                  const display = Array.isArray(value) ? value.join(", ") : (value as string | number | undefined);
                  return <ViewField key={field.id} label={field.label} value={display} placeholder="Not set" />;
                })}
              </div>
            </Card>
          )}
        </div>
      </main>

      {entry && (
        <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} side="right" title={`Approvals & comments — ${capitalizeFirst(entry.title)}`}>
          <CommentsSection trainingNeedId={trainingNeedId} subdomain={subdomain} />
          <ApprovalSection
            trainingNeedId={trainingNeedId}
            status={entry.status}
            approvers={approvers}
            approversLoaded={approversQuery.isSuccess}
            approversError={approversQuery.error ? (approversQuery.error as Error).message : null}
            subdomain={subdomain}
            canManageApprovals={canManageApprovals}
            canApproveNow={canApproveNow}
            approveMutation={{
              isPending: approveMutation.isPending,
              error: approveMutation.error as Error | null,
              mutate: () => approveMutation.mutate(),
            }}
            entryQueryKey={entryQueryKey}
          />
        </Drawer>
      )}
    </div>
  );
}
