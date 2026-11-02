import { pgTable, uuid, text, timestamp, index, uniqueIndex, check, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { tnaExercises } from "./tna-exercises";
import { tnaAssignments } from "./tna-assignments";

/**
 * Remembers which scheduled reminders/escalations have already gone out, so the hourly sweep
 * (`tna/tna-scheduler.ts`) is idempotent: running it twice, or from two API instances, never sends
 * the same reminder twice. A participant-level kind (`due_soon`, `due_today`, `overdue`) is keyed by
 * `(tna_assignment_id, kind)`; the HR-level `escalation` kind has no assignment and is keyed by
 * `(tna_exercise_id, kind)`.
 */
export const tnaReminders = pgTable(
  "tna_reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    tnaExerciseId: uuid("tna_exercise_id")
      .notNull()
      .references((): AnyPgColumn => tnaExercises.id, { onDelete: "cascade" }),
    tnaAssignmentId: uuid("tna_assignment_id").references((): AnyPgColumn => tnaAssignments.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("tna_reminders_tenant_id_exercise_id_idx").on(table.tenantId, table.tnaExerciseId),
    uniqueIndex("tna_reminders_assignment_kind_unique").on(table.tnaAssignmentId, table.kind).where(sql`${table.tnaAssignmentId} is not null`),
    uniqueIndex("tna_reminders_exercise_kind_unique").on(table.tnaExerciseId, table.kind).where(sql`${table.tnaAssignmentId} is null`),
    check("tna_reminders_kind_check", sql`${table.kind} in ('due_soon', 'due_today', 'overdue', 'escalation')`),
  ],
);
