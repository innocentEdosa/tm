import { eq, and, asc, inArray, ilike, sql } from "drizzle-orm";
import { customFieldValues, formFields } from "../db/schema/custom-fields";
import { tnaResponses } from "../db/schema/tna-responses";
import { tnaResponseApprovers } from "../db/schema/tna-response-approvers";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaExercises } from "../db/schema/tna-exercises";
import { users } from "../db/schema/users";
import { departments } from "../db/schema/departments";
import { userHasAnyPermission } from "../permissions/require-permission";
import type { Db } from "../db/client";

/** Shared by both the session-authenticated `/tenant/tna-assignments/*` routes
 * (tenant-tna-routes.ts) and the no-login magic-link routes (public-tna-routes.ts) — the same
 * business rules apply to a response regardless of how the caller authenticated to reach it. */
export const TNA_RESPONSE_FORM_KEY = "tna_response";

export function isExerciseOpenForSubmission(exerciseStatus: string, endDate: string): boolean {
  if (exerciseStatus !== "active") return false;
  const today = new Date().toISOString().slice(0, 10);
  return today <= endDate;
}

export async function getTnaResponseValues(tenantDb: Db, responseId: string): Promise<Record<string, unknown>> {
  const rows = await tenantDb
    .select({ fieldKey: formFields.fieldKey, value: customFieldValues.value })
    .from(customFieldValues)
    .innerJoin(formFields, eq(formFields.id, customFieldValues.fieldId))
    .where(eq(customFieldValues.entityId, responseId));
  return Object.fromEntries(rows.map((r) => [r.fieldKey, r.value]));
}

export interface TnaResponseRow {
  id: string;
  status: "draft" | "submitted";
  submittedAt: string | null;
  createdAt: string;
  approvalStatus?: "pending" | "under_review" | "approved";
}

export interface TnaResponseWithValues extends TnaResponseRow {
  values: Record<string, unknown>;
}

/** Every response ever filed against one assignment — a department can have more than one training
 * need, so a participant may submit any number of these, not just one. Ordered oldest-first so the
 * UI can number them "Response 1", "Response 2", ... in submission order. */
export async function listTnaResponses(tenantDb: Db, assignmentId: string): Promise<TnaResponseWithValues[]> {
  const rows = await tenantDb
    .select({
      id: tnaResponses.id,
      status: tnaResponses.status,
      submittedAt: tnaResponses.submittedAt,
      createdAt: tnaResponses.createdAt,
      approvalStatus: tnaResponses.approvalStatus,
    })
    .from(tnaResponses)
    .where(eq(tnaResponses.tnaAssignmentId, assignmentId))
    .orderBy(asc(tnaResponses.createdAt));
  if (rows.length === 0) return [];

  const valueRows = await tenantDb
    .select({ entityId: customFieldValues.entityId, fieldKey: formFields.fieldKey, value: customFieldValues.value })
    .from(customFieldValues)
    .innerJoin(formFields, eq(formFields.id, customFieldValues.fieldId))
    .where(inArray(customFieldValues.entityId, rows.map((r) => r.id)));
  const valuesByResponseId = new Map<string, Record<string, unknown>>();
  for (const row of valueRows) {
    const bucket = valuesByResponseId.get(row.entityId) ?? {};
    bucket[row.fieldKey] = row.value;
    valuesByResponseId.set(row.entityId, bucket);
  }

  return rows.map((r) => ({
    id: r.id,
    status: r.status as "draft" | "submitted",
    submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    approvalStatus: r.approvalStatus as "pending" | "under_review" | "approved",
    values: valuesByResponseId.get(r.id) ?? {},
  }));
}

/** The one response a participant is currently filling in, if any — at most one `draft` row can
 * exist per assignment (`tna_responses_one_draft_per_assignment_unique`), since the UI only ever
 * shows one open form at a time. */
export async function getDraftResponse(tenantDb: Db, assignmentId: string): Promise<TnaResponseRow | null> {
  const [row] = await tenantDb
    .select({ id: tnaResponses.id, status: tnaResponses.status, submittedAt: tnaResponses.submittedAt, createdAt: tnaResponses.createdAt })
    .from(tnaResponses)
    .where(eq(tnaResponses.tnaAssignmentId, assignmentId));
  if (!row || row.status !== "draft") return null;
  return { id: row.id, status: "draft", submittedAt: null, createdAt: row.createdAt.toISOString() };
}

/** Starts a new response — the "Add a response" / "Add another response" action. Idempotent: if a
 * draft is already open (e.g. a double-click, or the participant never finished a prior one), that
 * same row is returned instead of erroring, matching `tna_responses_one_draft_per_assignment_unique`
 * rather than fighting it. */
export async function getOrCreateDraftResponse(tenantDb: Db, tenantId: string, assignmentId: string): Promise<TnaResponseRow> {
  const existing = await getDraftResponse(tenantDb, assignmentId);
  if (existing) return existing;
  const [created] = await tenantDb
    .insert(tnaResponses)
    .values({ tenantId, tnaAssignmentId: assignmentId })
    .returning({ id: tnaResponses.id, createdAt: tnaResponses.createdAt });
  return { id: created.id, status: "draft", submittedAt: null, createdAt: created.createdAt.toISOString() };
}

/** Confirms `responseId` is actually a still-open (`draft`) response belonging to this assignment —
 * every write route (save-progress, submit) must check this before touching it, since a stale/foreign
 * responseId or an already-submitted one must never be writable again. */
export async function getWritableResponse(tenantDb: Db, assignmentId: string, responseId: string): Promise<TnaResponseRow | null> {
  const [row] = await tenantDb
    .select({ id: tnaResponses.id, status: tnaResponses.status, tnaAssignmentId: tnaResponses.tnaAssignmentId })
    .from(tnaResponses)
    .where(eq(tnaResponses.id, responseId));
  if (!row || row.tnaAssignmentId !== assignmentId || row.status !== "draft") return null;
  return { id: row.id, status: "draft", submittedAt: null, createdAt: "" };
}

export interface TnaSubmission {
  responseId: string;
  status: "draft" | "submitted";
  submittedAt: string | null;
  createdAt: string;
  exerciseId: string;
  exerciseTitle: string;
  respondentName: string | null;
  respondentEmail: string | null;
  departmentName: string | null;
  values: Record<string, unknown>;
}

export interface ListTnaResponseSubmissionsOptions {
  /** The exercise's own immutable id — the preferred, precise selector (AI Page/Resource Context
   * follow-up: "titles are mutable and may not be unique"). Takes precedence over
   * `exerciseTitleFilter` when both are given, rather than ANDing them together — an id is already
   * exact, so combining it with a fuzzy title match could only ever narrow a correct id-match down
   * to zero rows over a stale/mismatched title, never usefully refine it. */
  exerciseId?: string;
  /** Fuzzy exercise-title match — kept as the fallback selector for a request naming an exercise
   * the caller has no id for yet (an explicit "show me the Customer Service TNA instead" while
   * viewing a different exercise, e.g. — nothing before this call would have resolved that title to
   * an id). Ignored when `exerciseId` is given. */
  exerciseTitleFilter?: string;
  limit?: number;
}

/** Every response filed across every TNA exercise this tenant has ever run, or — with `exerciseId`
 * (preferred) or `exerciseTitleFilter` (fallback) — just one exercise's own — the tenant-wide
 * counterpart to `listTnaResponses`' single-assignment scope, added for the AI assistant's own
 * `list_form_submissions` tool (`ai/tools/forms.ts`). `exerciseId` is never trusted as authorization
 * by itself — it's a plain equality filter evaluated through `tenantDb`, so a cross-tenant or
 * made-up id simply matches zero rows (RLS already scopes `tna_exercises`/`tna_assignments`/
 * `tna_responses` to the caller's own tenant), never a different tenant's data. Ordered newest-first
 * and capped at `limit` — an AI tool result is a context budget, not a full export; a caller that
 * needs more should narrow the selector rather than page through this. Both `draft` and `submitted`
 * responses are included, each tagged by its own `status` — same "never hide a respondent's status,
 * let the caller decide what counts as 'responded'" precedent `listTnaResponses` already set for its
 * own single-assignment view. */
export async function listTnaResponseSubmissions(tenantDb: Db, options: ListTnaResponseSubmissionsOptions = {}): Promise<{ submissions: TnaSubmission[]; truncated: boolean }> {
  const { exerciseId, exerciseTitleFilter, limit = 200 } = options;
  const whereCondition = exerciseId ? eq(tnaExercises.id, exerciseId) : exerciseTitleFilter ? ilike(tnaExercises.title, `%${exerciseTitleFilter}%`) : undefined;

  const rows = await tenantDb
    .select({
      responseId: tnaResponses.id,
      status: tnaResponses.status,
      submittedAt: tnaResponses.submittedAt,
      createdAt: tnaResponses.createdAt,
      exerciseId: tnaExercises.id,
      exerciseTitle: tnaExercises.title,
      respondentName: users.fullName,
      respondentEmail: users.email,
      departmentName: departments.name,
    })
    .from(tnaResponses)
    .innerJoin(tnaAssignments, eq(tnaAssignments.id, tnaResponses.tnaAssignmentId))
    .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
    .leftJoin(users, eq(users.id, tnaAssignments.userId))
    .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
    .where(whereCondition)
    .orderBy(asc(tnaResponses.createdAt))
    .limit(limit + 1);

  const truncated = rows.length > limit;
  const page = truncated ? rows.slice(0, limit) : rows;
  if (page.length === 0) return { submissions: [], truncated: false };

  const valueRows = await tenantDb
    .select({ entityId: customFieldValues.entityId, fieldKey: formFields.fieldKey, value: customFieldValues.value })
    .from(customFieldValues)
    .innerJoin(formFields, eq(formFields.id, customFieldValues.fieldId))
    .where(inArray(customFieldValues.entityId, page.map((r) => r.responseId)));
  const valuesByResponseId = new Map<string, Record<string, unknown>>();
  for (const row of valueRows) {
    const bucket = valuesByResponseId.get(row.entityId) ?? {};
    bucket[row.fieldKey] = row.value;
    valuesByResponseId.set(row.entityId, bucket);
  }

  return {
    submissions: page.map((r) => ({
      responseId: r.responseId,
      status: r.status as "draft" | "submitted",
      submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      exerciseId: r.exerciseId,
      exerciseTitle: r.exerciseTitle,
      respondentName: r.respondentName,
      respondentEmail: r.respondentEmail,
      departmentName: r.departmentName,
      values: valuesByResponseId.get(r.responseId) ?? {},
    })),
    truncated,
  };
}

/** Marks the assignment as having engaged at all, the first time (and only the first time) one of
 * its responses is submitted — `tna_assignments.status`/`submittedAt` deliberately track "first
 * response submitted", not "latest", since they exist purely for roster/completion reporting. */
export async function markAssignmentRespondedIfFirst(tenantDb: Db, assignmentId: string): Promise<void> {
  // Scoped to `status = 'pending'` so a later response's submit is a no-op here — the update only
  // ever fires (and thus only ever sets submittedAt) the first time.
  await tenantDb
    .update(tnaAssignments)
    .set({ status: "submitted", submittedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(tnaAssignments.id, assignmentId), eq(tnaAssignments.status, "pending")));
}

export type TnaApprovalStatus = "pending" | "under_review" | "approved";

/** The single place `tna_responses.approvalStatus` is ever written — every assign/unassign/approve/
 * reopen action in tenant-tna-approval-routes.ts calls this afterward rather than computing the
 * status ad hoc itself: zero approvers assigned → `pending`; at least one assigned but not all
 * approved → `under_review`; one or more assigned AND every one has `approvedAt` set → `approved`.
 * Returns the status it just persisted, so a caller (e.g. the approve route, to decide whether to
 * fire the "fully approved" notification) doesn't need a second read. */
export async function recomputeResponseApprovalStatus(tenantDb: Db, responseId: string): Promise<TnaApprovalStatus> {
  const approvers = await tenantDb
    .select({ approvedAt: tnaResponseApprovers.approvedAt })
    .from(tnaResponseApprovers)
    .where(eq(tnaResponseApprovers.responseId, responseId));

  const status: TnaApprovalStatus =
    approvers.length === 0 ? "pending" : approvers.every((a) => a.approvedAt !== null) ? "approved" : "under_review";

  await tenantDb.update(tnaResponses).set({ approvalStatus: status, updatedAt: new Date() }).where(eq(tnaResponses.id, responseId));
  return status;
}

/**
 * Gates every one of the new approval-workflow routes (view approvers/comments, add a comment,
 * approve) — mirrors the shape of `isContentItemVisibleToCaller` (tenant-course-routes.ts): a
 * `tna.manage` holder can always act, and so can someone with no TNA permission at all as long as
 * they're personally one of this response's assigned approvers (e.g. a CEO assigned to review one
 * response has no reason to hold `tna.manage`/`tna.view`). The route calling this returns 404 (not
 * 403) when neither applies — "you can't see this exists", the same convention this codebase uses
 * everywhere else for that distinction.
 */
export async function isResponseApproverOrManager(tenantDb: Db, userId: string, responseId: string): Promise<boolean> {
  const canManage = await userHasAnyPermission(tenantDb, userId, ["tna.manage"]);
  if (canManage) return true;
  const [row] = await tenantDb
    .select({ id: tnaResponseApprovers.id })
    .from(tnaResponseApprovers)
    .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)));
  return !!row;
}

/**
 * Gates the admin drill-in `GET /tenant/tna-exercises/:exerciseId/assignments/:assignmentId` —
 * that route returns every response filed against one assignment, so unlike
 * `isResponseApproverOrManager` (scoped to one response) this checks "assigned approver on *any*
 * response under this assignment", since a caller who can review one of them needs to load the
 * assignment payload that response lives inside of. Same `tna.manage`/`tna.view`-first, then
 * approver-fallback shape as every other visibility check in this codebase.
 */
export async function isAssignmentVisibleToCaller(tenantDb: Db, userId: string, assignmentId: string): Promise<boolean> {
  const canView = await userHasAnyPermission(tenantDb, userId, ["tna.manage", "tna.view"]);
  if (canView) return true;
  const result = await tenantDb.execute(sql`
    SELECT 1
    FROM tna_response_approvers ra
    JOIN tna_responses r ON r.id = ra.response_id
    WHERE r.tna_assignment_id = ${assignmentId} AND ra.user_id = ${userId}
    LIMIT 1
  `);
  return result.rows.length > 0;
}
