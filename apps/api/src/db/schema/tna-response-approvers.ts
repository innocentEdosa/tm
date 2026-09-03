import { pgTable, uuid, timestamp, index, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { tnaResponses } from "./tna-responses";
import { users } from "./users";

/**
 * One assigned approver on one TNA response — a response can require any number of approvers, and
 * is only fully "approved" once every one of them has individually signed off
 * (`tna_responses.approvalStatus`, recomputed from this table by
 * `recomputeResponseApprovalStatus` in tna-shared.ts, never hand-set). `approvedAt` null means
 * still waiting on this person; set means they've recorded their own attestation — an admin can
 * never set this on someone else's behalf (see the `/approve` route's own-identity check).
 *
 * Unassigning (or reopening the response) never deletes this row's identity as "who's expected to
 * review" — reopening only clears `approvedAt` back to null, keeping the same assigned people.
 * Actual removal (the DELETE route) does delete the row, since that person is no longer expected to
 * review at all.
 */
export const tnaResponseApprovers = pgTable(
  "tna_response_approvers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    responseId: uuid("response_id")
      .notNull()
      .references((): AnyPgColumn => tnaResponses.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "restrict" }),
    assignedByUserId: uuid("assigned_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (table) => [
    index("tna_response_approvers_tenant_id_response_id_idx").on(table.tenantId, table.responseId),
    // The same person can't be assigned twice on the same response.
    uniqueIndex("tna_response_approvers_response_id_user_id_unique").on(table.responseId, table.userId),
  ],
);
