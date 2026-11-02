"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { ArrowLeft, Users, X, MessageSquare } from "lucide-react";
import { Card, Badge, Button, Modal, Drawer, type BadgeProps } from "@tm/ui";
import { useEffectiveForm, type FormField, getFieldAccentColor, resolveNamedOptionColor } from "@tm/form-builder";
import { tenantFetch } from "@/lib/tenant-api-client";
import { capitalizeFirst } from "@/lib/capitalize-first";
import TargetPicker, { type TargetRef } from "@/app/_shared/tna/target-picker";

type ApprovalStatus = "pending" | "under_review" | "approved";

interface AdminResponseSummary {
  id: string;
  status: "draft" | "submitted";
  submittedAt: string | null;
  approvalStatus: ApprovalStatus;
  /** Set while the response is back with its author after a "request revision". */
  revisionRequestedAt?: string | null;
  revisionNote?: string | null;
  values: Record<string, unknown>;
}

interface ApproverRow {
  userId: string;
  userName: string;
  assignedAt: string;
  approvedAt: string | null;
  /** False once the person has been deactivated — they can never approve, so HR should remove them. */
  isActive?: boolean;
}

interface CommentRow {
  id: string;
  authorUserId: string;
  authorName: string;
  parentCommentId: string | null;
  body: string;
  createdAt: string;
}

const APPROVAL_STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: "Pending",
  under_review: "Under Review",
  approved: "Approved",
};

// Matches STATUS_BADGE's variant vocabulary in tna-exercise-detail-client.tsx.
const APPROVAL_STATUS_BADGE: Record<ApprovalStatus, BadgeProps["variant"]> = {
  pending: "neutral",
  under_review: "warning",
  approved: "success",
};

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const datePart = date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  const timePart = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${datePart} · ${timePart}`;
}

/** Adapted from `reviews-tab-content.tsx`'s own `relativeTime()` (course reviews) — same day-bucketing
 * thresholds, just with a "Yesterday" case added for the one-day-ago bucket, which the sidebar list's
 * reference style calls for and the reviews list didn't need. */
function relativeTime(iso: string): string {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks} week${weeks === 1 ? "" : "s"} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? "" : "s"} ago`;
}

/** `people_select` stores an array of `{ type, id, label, sublabel? }` (`PersonOrRoleSelection`,
 * `@tm/form-builder`) — plain `String(value)` on that array stringifies each entry to
 * `[object Object]` instead of showing who was actually selected, so this field type needs its own
 * formatting the same way `FormRenderer` itself displays a `people_select` value. `entity_select`
 * (`business_objective`) stores just the objective's raw id — `objectiveTitleById` resolves it to
 * the title the same way the fill-in forms' own `BusinessObjectiveField` does, since there's no
 * generic way to know how to display a dynamic reference without the caller's own lookup. Every
 * other field type here (including `multiselect`, an array of plain strings) already stringifies
 * correctly on its own. */
function formatFieldValue(fieldType: string, value: unknown, objectiveTitleById: Map<string, string>): string {
  if (value === undefined || value === null || value === "") return "—";
  if (fieldType === "people_select" && Array.isArray(value)) {
    const labels = (value as { label?: string }[]).map((entry) => entry?.label).filter((label): label is string => !!label);
    return labels.length > 0 ? labels.join(", ") : "—";
  }
  if (fieldType === "entity_select" && typeof value === "string") {
    return objectiveTitleById.get(value) ?? value;
  }
  return String(value);
}

/** Picks which fields summarize a response in its list row / detail header — by `fieldType`, not
 * hardcoded field keys, since the TNA form's actual fields vary by tenant/version (Form Builder edits
 * keep changing them). The subtitle takes the first answered `select`/`radio` field (e.g. Priority);
 * the count takes the first answered `number` field, omitted entirely when the form has none. */
function pickBadgeField(fields: FormField[], values: Record<string, unknown>): FormField | null {
  return fields.find((f) => (f.fieldType === "select" || f.fieldType === "radio") && !!values[f.fieldKey]) ?? null;
}

/** Same per-option color resolution `RadioField`/`SelectField` already use for the Priority
 * field's own colored dots (an explicit `validation.optionColors` entry for this exact value wins,
 * falling back to the field's own `appearance.accentColor`) — reused here so a status like
 * "Critical" reads as the same red everywhere it appears, not a re-guessed color of this
 * component's own. `null` (no color configured for this field/value) means "render unstyled". */
function pickOptionColor(field: FormField, value: unknown): string | null {
  const optionColors = (field.validation as { optionColors?: Record<string, string> } | null)?.optionColors ?? {};
  const explicit = typeof value === "string" && optionColors[value] ? resolveNamedOptionColor(optionColors[value]) : null;
  return explicit ?? getFieldAccentColor(field);
}

const BADGE_VARIANT_BY_NAMED_COLOR: Record<string, BadgeProps["variant"]> = {
  danger: "danger",
  warning: "warning",
  caution: "warning",
  success: "success",
  info: "accent",
  purple: "neutral",
  cyan: "neutral",
  pink: "neutral",
  neutral: "neutral",
};

/** `Badge` only takes one of five discrete variants, not an arbitrary hex — so the badge field's
 * own `validation.optionColors` name (e.g. "danger" for a Priority field's "Critical" option) maps
 * to the closest variant instead of reading a resolved color straight off `pickOptionColor`.
 * Defaults to "warning" (this component's pre-existing look) when the field has no color
 * configured for this value, e.g. a plain uncustomized select field. */
function pickBadgeVariant(field: FormField, value: unknown): BadgeProps["variant"] {
  const optionColors = (field.validation as { optionColors?: Record<string, string> } | null)?.optionColors ?? {};
  const colorName = typeof value === "string" ? optionColors[value] : undefined;
  return (colorName ? BADGE_VARIANT_BY_NAMED_COLOR[colorName] : undefined) ?? "warning";
}

/** `affected_individuals` (relabeled "Employees Affected") is a `people_select` — its "count" is
 * how many people/roles were picked, not a `number` field's own value (this form has none). */
function pickEmployeesAffectedCount(fields: FormField[], values: Record<string, unknown>): number | null {
  const field = fields.find((f) => f.fieldKey === "affected_individuals");
  if (!field) return null;
  const value = values[field.fieldKey];
  return Array.isArray(value) ? value.length : null;
}

function findField(fields: FormField[], fieldKey: string): FormField | null {
  return fields.find((f) => f.fieldKey === fieldKey) ?? null;
}

function getResponseTitle(response: AdminResponseSummary, index: number, fields: FormField[]): string {
  const skillGapField = findField(fields, "skill_gap");
  const skillGapValue = skillGapField ? response.values[skillGapField.fieldKey] : undefined;
  return typeof skillGapValue === "string" && skillGapValue.trim() !== "" ? skillGapValue : `Response ${index + 1}`;
}

/** One row in the side list — a flat list (hairline divider, no per-row card border), mirroring the
 * reference row style already built for the Assessment Builder's Questions tab
 * (`SidebarQuestionRow`, quiz-form.tsx): bold title, right-aligned relative timestamp, a plain-text
 * subtitle line, a small icon+count on the right, and `bg-cta/5` + a left accent for the selected row
 * (hover-only highlight otherwise). There's no read/unread concept on a TNA response, so unlike that
 * reference this row has only one visual state to toggle: selected vs. not. */
function ResponseListRow({
  response,
  title,
  selected,
  onSelect,
  fields,
  objectiveTitleById,
}: {
  response: AdminResponseSummary;
  title: string;
  selected: boolean;
  onSelect: () => void;
  fields: FormField[];
  objectiveTitleById: Map<string, string>;
}) {
  const badgeField = pickBadgeField(fields, response.values);
  const employeesAffected = pickEmployeesAffectedCount(fields, response.values);

  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button"
        onClick={onSelect}
        className={`flex w-full items-start gap-3 border-l-4 px-4 py-3 text-left ${
          selected ? "border-l-cta bg-cta/5" : "border-l-transparent hover:bg-slate-50"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <p className="truncate text-sm font-semibold text-primary">{title}</p>
            {response.submittedAt && <span className="shrink-0 text-xs text-slate-500">{relativeTime(response.submittedAt)}</span>}
          </div>
          {badgeField && (
            <p
              className="mt-0.5 truncate text-xs font-medium text-slate-500"
              style={{ color: pickOptionColor(badgeField, response.values[badgeField.fieldKey]) ?? undefined }}
            >
              {formatFieldValue(badgeField.fieldType, response.values[badgeField.fieldKey], objectiveTitleById)}
            </p>
          )}
        </div>
        {employeesAffected !== null && (
          <span className="mt-0.5 flex shrink-0 items-center gap-1 text-xs text-slate-500">
            <Users className="h-3.5 w-3.5" />
            {employeesAffected}
          </span>
        )}
      </button>
    </li>
  );
}

/**
 * Approvers + the approval decision itself — a response is only fully `approved` once every
 * assigned approver has individually approved it (recomputed server-side, never here). Renders
 * nothing at all if the GET fails: the server already 404s for a caller who's neither `tna.manage`
 * nor an assigned approver on this exact response, and the UI's only job here is to not show
 * controls for someone who'd get that 404 — not to re-implement the permission check itself.
 */
function ApprovalSection({
  responseId,
  approvalStatus,
  subdomain,
  canManage,
  currentUserId,
  responseQueryKey,
}: {
  responseId: string;
  approvalStatus: ApprovalStatus;
  subdomain: string;
  canManage: boolean;
  currentUserId: string;
  responseQueryKey: QueryKey;
}) {
  const queryClient = useQueryClient();
  const [newApprover, setNewApprover] = useState<TargetRef[]>([]);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reopenConfirmOpen, setReopenConfirmOpen] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionNote, setRevisionNote] = useState("");
  const [revisionError, setRevisionError] = useState<string | null>(null);
  // Once there's already at least one approver, the assign form starts collapsed behind an
  // "Assign approvers" text button instead — reviewing the existing list is the more common
  // reason to open this drawer than adding yet another approver. With zero approvers assigned
  // there's nothing to hide the form behind, so it's shown directly (see `showAssignForm` below).
  const [assignFormOpen, setAssignFormOpen] = useState(false);

  const approversQueryKey = ["tna-response-approvers", responseId, subdomain];
  const approversQuery = useQuery({
    queryKey: approversQueryKey,
    queryFn: () => tenantFetch<{ data: ApproverRow[] }>(`/tna-responses/${responseId}/approvers`, { subdomain }),
    retry: false,
  });

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: approversQueryKey });
    queryClient.invalidateQueries({ queryKey: responseQueryKey });
  }

  const assignMutation = useMutation({
    mutationFn: async () => {
      if (newApprover.length === 0) throw new Error("Select a person to assign.");
      await tenantFetch(`/tna-responses/${responseId}/approvers`, { method: "POST", subdomain, body: { userId: newApprover[0]!.id } });
    },
    onSuccess: () => {
      setNewApprover([]);
      setAssignError(null);
      invalidate();
    },
    onError: (err: Error) => setAssignError(err.message),
  });

  const removeMutation = useMutation({
    mutationFn: async (userId: string) => {
      await tenantFetch(`/tna-responses/${responseId}/approvers/${userId}`, { method: "DELETE", subdomain });
    },
    onSuccess: () => {
      setActionError(null);
      invalidate();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const approveMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/tna-responses/${responseId}/approvers/${currentUserId}/approve`, { method: "POST", subdomain });
    },
    onSuccess: () => {
      setActionError(null);
      invalidate();
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const reopenMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/tna-responses/${responseId}/reopen`, { method: "POST", subdomain });
    },
    onSuccess: () => {
      setReopenConfirmOpen(false);
      invalidate();
    },
  });

  const revisionMutation = useMutation({
    mutationFn: async () => {
      await tenantFetch(`/tna-responses/${responseId}/request-revision`, { method: "POST", subdomain, body: { note: revisionNote } });
    },
    onSuccess: () => {
      setRevisionOpen(false);
      setRevisionNote("");
      setRevisionError(null);
      invalidate();
    },
    onError: (err: Error) => setRevisionError(err.message),
  });

  if (approversQuery.isError) return null;
  const approvers = approversQuery.data?.data ?? [];
  const showAssignForm = assignFormOpen || approvers.length === 0;
  const canRequestRevision = canManage || approvers.some((a) => a.userId === currentUserId);

  return (
    <div className="mt-6 border-t border-border pt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-primary">Approvers</h3>
          <Badge variant={APPROVAL_STATUS_BADGE[approvalStatus]}>{APPROVAL_STATUS_LABEL[approvalStatus]}</Badge>
        </div>
        <div className="flex items-center gap-2">
          {canRequestRevision && (
            <Button variant="secondary" onClick={() => setRevisionOpen(true)}>
              Request revision
            </Button>
          )}
          {canManage && approvalStatus === "approved" && (
            <Button variant="secondary" onClick={() => setReopenConfirmOpen(true)}>
              Reopen for review
            </Button>
          )}
        </div>
      </div>

      {actionError && <div className="banner-error mt-3">{actionError}</div>}

      <ul className="mt-3 space-y-2">
        {approvers.length === 0 && <p className="text-sm text-slate-500">No approvers assigned yet.</p>}
        {approvers.map((approver) => (
          <li key={approver.userId} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-primary">{approver.userName}</p>
              <p className="text-xs text-slate-500">
                {approver.approvedAt ? `Approved ${formatDateTime(approver.approvedAt)}` : "Waiting"}
              </p>
              {approver.isActive === false && !approver.approvedAt && (
                <p className="text-xs font-medium text-red-600">Deactivated — this person can no longer approve. Remove them to unblock this response.</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {approver.userId === currentUserId && !approver.approvedAt && (
                <Button isLoading={approveMutation.isPending} onClick={() => approveMutation.mutate()}>
                  Approve
                </Button>
              )}
              {canManage && (
                <button
                  type="button"
                  aria-label={`Remove ${approver.userName}`}
                  className="cursor-pointer text-slate-400 hover:text-red-600"
                  onClick={() => removeMutation.mutate(approver.userId)}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {canManage && !showAssignForm && (
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            className="cursor-pointer text-sm font-medium text-cta hover:underline"
            onClick={() => setAssignFormOpen(true)}
          >
            Assign approvers
          </button>
        </div>
      )}

      {canManage && showAssignForm && (
        <div className="mt-4">
          {assignError && <div className="banner-error mb-2">{assignError}</div>}
          <TargetPicker
            subdomain={subdomain}
            label="Assign approver"
            queryKey="tna-response-approver-candidates"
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

      <Modal open={revisionOpen} onClose={() => setRevisionOpen(false)} title="Request a revision">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            This sends the response back to its author as an editable draft and clears the approvals so far. They&apos;ll be notified with your note, and
            you&apos;ll be asked to review again once they resubmit.
          </p>
          {revisionError && <div className="banner-error">{revisionError}</div>}
          <div>
            <label className="field-label" htmlFor="tna-revision-note">
              What needs to change?
            </label>
            <textarea
              id="tna-revision-note"
              className="field-input"
              rows={4}
              maxLength={2000}
              value={revisionNote}
              onChange={(e) => setRevisionNote(e.target.value)}
              placeholder="Be specific so the author knows what to update."
            />
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setRevisionOpen(false)}>
              Cancel
            </Button>
            <Button isLoading={revisionMutation.isPending} disabled={!revisionNote.trim()} onClick={() => revisionMutation.mutate()}>
              Send back
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={reopenConfirmOpen} onClose={() => setReopenConfirmOpen(false)} title="Reopen for review?">
        <div className="space-y-4">
          <p className="text-sm text-secondary">
            This discards every existing approval on this response — every assigned approver will need to approve again. This can&apos;t
            be undone on its own.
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

/**
 * Threaded discussion on a response, separate from the approve decision itself. Only one level of
 * nesting — a reply's own `parentCommentId` always points at a top-level comment, never another
 * reply, so grouping replies under their parent is a single pass, not a recursive tree build.
 * Renders nothing if the GET fails, same "hide what would 404 anyway" reasoning as `ApprovalSection`.
 */
function CommentsSection({ responseId, subdomain }: { responseId: string; subdomain: string }) {
  const queryClient = useQueryClient();
  const [newComment, setNewComment] = useState("");
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");

  const commentsQueryKey = ["tna-response-comments", responseId, subdomain];
  const commentsQuery = useQuery({
    queryKey: commentsQueryKey,
    queryFn: () => tenantFetch<{ data: CommentRow[] }>(`/tna-responses/${responseId}/comments`, { subdomain }),
    retry: false,
  });

  const postMutation = useMutation({
    mutationFn: async ({ body, parentCommentId }: { body: string; parentCommentId?: string }) => {
      await tenantFetch(`/tna-responses/${responseId}/comments`, { method: "POST", subdomain, body: { body, parentCommentId } });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: commentsQueryKey });
      setNewComment("");
      setReplyBody("");
      setReplyingToId(null);
    },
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
                <input
                  className="field-input"
                  placeholder="Write a reply…"
                  value={replyBody}
                  onChange={(e) => setReplyBody(e.target.value)}
                />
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

/** The right-hand (or, with only one submitted response, full-width) detail panel — just the
 * read-only field breakdown now; the approval decision and comments live in `ResponseReviewDrawer`
 * instead, opened from the header, since they're metadata about the review process rather than
 * part of the response's own answers. */
function ResponseDetailPane({
  response,
  title,
  fields,
  objectiveTitleById,
}: {
  response: AdminResponseSummary;
  title: string;
  fields: FormField[];
  objectiveTitleById: Map<string, string>;
}) {
  const badgeField = pickBadgeField(fields, response.values);
  const employeesAffected = pickEmployeesAffectedCount(fields, response.values);

  return (
    <Card className="overflow-hidden border-l-4 border-l-amber-400 p-6">
      <h2 className="text-lg font-semibold text-primary">{title}</h2>
      {response.submittedAt && <p className="mt-1 text-xs text-slate-500">Submitted {formatDateTime(response.submittedAt)}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {badgeField && (
          <Badge variant={pickBadgeVariant(badgeField, response.values[badgeField.fieldKey])}>
            {formatFieldValue(badgeField.fieldType, response.values[badgeField.fieldKey], objectiveTitleById)}
          </Badge>
        )}
        {employeesAffected !== null && (
          <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
            <Users className="h-3.5 w-3.5" />
            {employeesAffected} employees affected
          </span>
        )}
      </div>
      <div className="mt-5 space-y-4 border-t border-border pt-4">
        {fields.map((field) => {
          const value = response.values[field.fieldKey];
          return (
            <div key={field.fieldKey}>
              <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">{field.label}</p>
              <p className="mt-1 text-sm text-primary whitespace-pre-wrap">{formatFieldValue(field.fieldType, value, objectiveTitleById)}</p>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/** The Approvers + Comments drawer for the currently-selected response — opened from the header's
 * own button (see `TnaResponseViewClient`) rather than living inline in the detail pane, since both
 * sections are about the review process around a response, not its answers. Switching the selected
 * sidebar row swaps which response this drawer reviews, same as the detail pane beside it. */
function ResponseReviewDrawer({
  open,
  onClose,
  response,
  title,
  subdomain,
  canManage,
  currentUserId,
  responseQueryKey,
}: {
  open: boolean;
  onClose: () => void;
  response: AdminResponseSummary;
  title: string;
  subdomain: string;
  canManage: boolean;
  currentUserId: string;
  responseQueryKey: QueryKey;
}) {
  return (
    <Drawer open={open} onClose={onClose} side="right" title={`Approvals & comments — ${capitalizeFirst(title)}`}>
      <CommentsSection responseId={response.id} subdomain={subdomain} />
      <ApprovalSection
        responseId={response.id}
        approvalStatus={response.approvalStatus}
        subdomain={subdomain}
        canManage={canManage}
        currentUserId={currentUserId}
        responseQueryKey={responseQueryKey}
      />
    </Drawer>
  );
}

/**
 * Full-screen view of one participant's submitted TNA responses — step one of a two-step change:
 * this only moves `ResponseViewDrawer`'s content (formerly a right-side Drawer in
 * tna-exercise-detail-client.tsx) into its own route/page, same data-fetching and same response-card
 * rendering unchanged. A follow-up pass redesigns the cards/fields themselves.
 *
 * A department can have more than one training need, so one participant's assignment can hold any
 * number of submitted responses — every one of them is listed, numbered in submission order, rather
 * than assuming exactly one (see tna-shared.ts's `listTnaResponses`). A `draft` response (one still
 * in progress, not yet submitted) is intentionally excluded — HR only ever reviews finished answers
 * here.
 */
export default function TnaResponseViewClient({
  subdomain,
  exerciseId,
  assignmentId,
  canManage,
  currentUserId,
}: {
  subdomain: string;
  exerciseId: string;
  assignmentId: string;
  canManage: boolean;
  currentUserId: string;
}) {
  const router = useRouter();
  const { form: effectiveForm } = useEffectiveForm("tna_response", subdomain);

  const [drawerOpen, setDrawerOpen] = useState(false);

  const responseQueryKey = ["tna-response", exerciseId, assignmentId, subdomain];
  const responseQuery = useQuery({
    queryKey: responseQueryKey,
    queryFn: async () => {
      const { data } = await tenantFetch<{
        data: { userName: string | null; userEmail: string | null; departmentName: string | null; responses: AdminResponseSummary[] };
      }>(`/tna-exercises/${exerciseId}/assignments/${assignmentId}`, { subdomain });
      return data;
    },
  });

  // Same session-only, no-extra-permission source the fill-in forms' own `BusinessObjectiveField`
  // use (`GET /tenant/tna-assignments/business-objectives`) — a TNA reviewer doesn't necessarily
  // hold `business_objective.view`, so this deliberately isn't `GET /tenant/business-objectives`.
  const objectivesQuery = useQuery({
    queryKey: ["tna-response-business-objectives", subdomain],
    queryFn: () => tenantFetch<{ data: { id: string; title: string }[] }>("/tna-assignments/business-objectives", { subdomain }),
  });
  const objectiveTitleById = new Map((objectivesQuery.data?.data ?? []).map((o) => [o.id, o.title]));

  const fields = effectiveForm?.steps.flatMap((s) => s.sections.flatMap((sec) => sec.fields)) ?? [];
  const submittedResponses = responseQuery.data?.responses.filter((r) => r.status === "submitted") ?? [];
  const withParticipant = responseQuery.data?.responses.filter((r) => r.status === "draft" && r.revisionRequestedAt) ?? [];

  // Selecting a row IS the expansion now (no more per-card collapse/expand) — the first response is
  // selected automatically the first time data arrives, but only if nothing's selected yet, so this
  // doesn't fight a user's own click on a background refetch.
  const [selectedResponseId, setSelectedResponseId] = useState<string | null>(null);
  useEffect(() => {
    if (selectedResponseId !== null) return;
    const first = responseQuery.data?.responses.find((r) => r.status === "submitted");
    if (first) setSelectedResponseId(first.id);
  }, [responseQuery.data, selectedResponseId]);

  const selectedResponse = (submittedResponses.find((r) => r.id === selectedResponseId) ?? submittedResponses[0])!;
  const selectedIndex = submittedResponses.indexOf(selectedResponse);

  function backToExercise() {
    router.push(`/strategy/training-needs-analysis/${exerciseId}`);
  }

  const isSidebarLayout = submittedResponses.length > 1;

  return (
    <div className="flex h-screen flex-col bg-slate-50">
      <header className="z-20 flex shrink-0 items-center justify-between gap-4 border-b border-border bg-white px-8 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            aria-label="Back to exercise"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-50 hover:text-primary"
            onClick={backToExercise}
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="shell-page-header-title truncate text-xl">{responseQuery.data?.userName ?? "Response"}</h1>
              {responseQuery.data?.departmentName && (
                <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                  {responseQuery.data.departmentName}
                </span>
              )}
            </div>
            {responseQuery.data?.userEmail && <p className="truncate text-xs text-slate-500">{responseQuery.data.userEmail}</p>}
          </div>
        </div>

        {submittedResponses.length > 0 && (
          <div className="flex shrink-0 items-center gap-3">
            <Badge variant={APPROVAL_STATUS_BADGE[selectedResponse.approvalStatus]}>
              {APPROVAL_STATUS_LABEL[selectedResponse.approvalStatus]}
            </Badge>
            <Button variant="secondary" onClick={() => setDrawerOpen(true)}>
              <MessageSquare className="h-4 w-4" />
              Approvals & comments
            </Button>
          </div>
        )}
      </header>

      {withParticipant.length > 0 && (
        <div className="border-b border-amber-300 bg-amber-50 px-8 py-2 text-sm text-amber-900">
          {withParticipant.length === 1 ? "1 response is" : `${withParticipant.length} responses are`} back with the participant for revision
          {withParticipant[0].revisionNote ? ` — “${withParticipant[0].revisionNote}”` : ""}. {withParticipant.length === 1 ? "It" : "They"} will return here once resubmitted.
        </div>
      )}

      {responseQuery.isPending ? (
        <main className="mx-auto w-full max-w-4xl px-8 py-8">
          <div className="p-8 text-center text-sm text-slate-500">Loading…</div>
        </main>
      ) : submittedResponses.length === 0 ? (
        <main className="mx-auto w-full max-w-4xl px-8 py-8">
          <div className="p-8 text-center text-sm text-slate-500">No submitted responses.</div>
        </main>
      ) : !isSidebarLayout ? (
        <main className="mx-auto w-full max-w-4xl px-8 py-8">
          <ResponseDetailPane
            response={submittedResponses[0]}
            title={getResponseTitle(submittedResponses[0], 0, fields)}
            fields={fields}
            objectiveTitleById={objectiveTitleById}
          />
        </main>
      ) : (
        // Full-height sidebar flush with the viewport's left edge (no centered/padded container
        // around it), matching the Assessment Builder's Questions tab (quiz-form.tsx) — the detail
        // pane keeps its own centered, padded reading width instead.
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="h-full w-72 shrink-0 overflow-y-auto border-r border-border bg-white sm:w-80">
            <ul>
              {submittedResponses.map((response, index) => (
                <ResponseListRow
                  key={response.id}
                  response={response}
                  title={getResponseTitle(response, index, fields)}
                  selected={response.id === selectedResponse.id}
                  onSelect={() => setSelectedResponseId(response.id)}
                  fields={fields}
                  objectiveTitleById={objectiveTitleById}
                />
              ))}
            </ul>
          </aside>
          <main className="min-w-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-4xl px-8 py-8">
              <ResponseDetailPane
                response={selectedResponse}
                title={getResponseTitle(selectedResponse, selectedIndex, fields)}
                fields={fields}
                objectiveTitleById={objectiveTitleById}
              />
            </div>
          </main>
        </div>
      )}

      {submittedResponses.length > 0 && (
        <ResponseReviewDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          response={selectedResponse}
          title={getResponseTitle(selectedResponse, selectedIndex, fields)}
          subdomain={subdomain}
          canManage={canManage}
          currentUserId={currentUserId}
          responseQueryKey={responseQueryKey}
        />
      )}
    </div>
  );
}
