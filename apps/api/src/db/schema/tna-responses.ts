import { pgTable, uuid, text, timestamp, index, uniqueIndex, check, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { tnaAssignments } from "./tna-assignments";
import { users } from "./users";

/**
 * One filled-out TNA response, child of `tna_assignments` — a department can have more than one
 * training need, so a single assignment (one roster slot for one participant) may accumulate many
 * of these over the life of the exercise rather than exactly one. Response content itself still
 * lives in the Custom Fields Framework (`custom_field_values`, `entityId` = this row's `id`,
 * `formKey` = `tna_response`), exactly as `tna_assignments` used to hold it directly before this
 * table existed (see `0150_backfill_tna_responses.sql` for the one-time migration of pre-existing
 * assignment-keyed values onto their own response row).
 *
 * `status` mirrors `tna_assignments.status`'s old pending/submitted shape but scoped to one
 * response: `draft` while the participant is still filling it in, `submitted` once locked — never
 * reopened afterward (no reopen workflow exists anywhere in this feature). At most one `draft` row
 * may exist per assignment at a time (`tna_responses_one_draft_per_assignment_unique`) — the UI only
 * ever shows one open form at once; a participant finishes or the deadline passes before starting
 * another. `tna_assignments.status` itself now means "has at least one submitted response" (flips to
 * `submitted` once, on the first response's submit, and never reverts even though more responses can
 * still be added afterward) rather than "the one response is submitted".
 */
export const tnaResponses = pgTable(
  "tna_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    tnaAssignmentId: uuid("tna_assignment_id")
      .notNull()
      .references((): AnyPgColumn => tnaAssignments.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("draft"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    // Deliberately separate from `status` above: `status` is about whether the participant has
    // finished filling the form in (draft/submitted), while `approvalStatus` is the admin-side
    // review workflow that only ever starts once `status = 'submitted'` — a draft response is
    // never assigned approvers. Recomputed from `tna_response_approvers` by
    // `recomputeResponseApprovalStatus` (tna-shared.ts) after every assign/unassign/approve/reopen
    // action, never hand-set ad hoc by a route: `pending` (no approver assigned yet), `under_review`
    // (at least one assigned, not all approved), `approved` (one or more assigned and every one has
    // `approvedAt` set).
    approvalStatus: text("approval_status").notNull().default("pending"),
    // Audit trail for the most recent "reopen for review" action (mirrors `tna_exercises`'
    // `committedByUserId`/`committedAt` pair) — only ever set together, by the reopen route, and
    // only meaningful once a response has been `approved` at least once.
    reopenedAt: timestamp("reopened_at", { withTimezone: true }),
    reopenedByUserId: uuid("reopened_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // "Request revision": an approver or HR sends a submitted response back to its author as an
    // editable draft with a note. Set while the response is back with the participant; cleared again
    // when they resubmit. `status` is `draft` again in the meantime (approvals cleared), so
    // `tna_responses_one_draft_per_assignment_unique` still means "at most one open form".
    revisionRequestedAt: timestamp("revision_requested_at", { withTimezone: true }),
    revisionRequestedByUserId: uuid("revision_requested_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    revisionNote: text("revision_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("tna_responses_tenant_id_assignment_id_idx").on(table.tenantId, table.tnaAssignmentId),
    index("tna_responses_tenant_id_approval_status_idx").on(table.tenantId, table.approvalStatus),
    uniqueIndex("tna_responses_one_draft_per_assignment_unique")
      .on(table.tnaAssignmentId)
      .where(sql`${table.status} = 'draft'`),
    check("tna_responses_status_check", sql`${table.status} in ('draft', 'submitted')`),
    check(
      "tna_responses_approval_status_check",
      sql`${table.approvalStatus} in ('pending', 'under_review', 'approved')`,
    ),
  ],
);
