import { pgTable, uuid, text, timestamp, jsonb, index, type AnyPgColumn } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { tnaExercises } from "./tna-exercises";
import { users } from "./users";

/**
 * Append-only history of what happened to a TNA exercise and the responses under it: lifecycle
 * changes, deadline edits, roster changes, submissions, approvals, revision requests. `actorUserId`
 * is null for events the system performs itself (auto-close). Written in the same transaction as the
 * change it records, so an event exists if and only if the change was committed. `details` carries a
 * small, event-specific payload (e.g. the old and new deadline) — never answer content.
 */
export const tnaAuditEvents = pgTable(
  "tna_audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    tnaExerciseId: uuid("tna_exercise_id")
      .notNull()
      .references((): AnyPgColumn => tnaExercises.id, { onDelete: "cascade" }),
    tnaAssignmentId: uuid("tna_assignment_id"),
    tnaResponseId: uuid("tna_response_id"),
    actorUserId: uuid("actor_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("tna_audit_events_tenant_id_exercise_id_created_at_idx").on(table.tenantId, table.tnaExerciseId, table.createdAt)],
);
