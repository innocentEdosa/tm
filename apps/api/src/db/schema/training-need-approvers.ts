import { pgTable, uuid, timestamp, index, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { trainingNeeds } from "./training-needs";
import { users } from "./users";

/**
 * One assigned approver on one training request — a request can require any number of approvers and
 * is only `approved` (`training_needs.status`) once every one of them has individually approved it
 * (recomputed by `recomputeTrainingNeedApproval`, training-need-approval-shared.ts, never hand-set by
 * a route). `approvedAt` null means still waiting on this person. Mirrors `tna_response_approvers`.
 */
export const trainingNeedApprovers = pgTable(
  "training_need_approvers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    trainingNeedId: uuid("training_need_id")
      .notNull()
      .references((): AnyPgColumn => trainingNeeds.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "restrict" }),
    assignedByUserId: uuid("assigned_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (table) => [
    index("training_need_approvers_tenant_id_training_need_id_idx").on(table.tenantId, table.trainingNeedId),
    uniqueIndex("training_need_approvers_training_need_id_user_id_unique").on(table.trainingNeedId, table.userId),
  ],
);
