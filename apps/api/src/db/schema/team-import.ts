import { pgTable, uuid, text, integer, jsonb, timestamp, check, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "./tenants";
import { users } from "./users";
import { superAdmins } from "./super-admins";

/**
 * CSV Bulk Import of Team Members — durable, pollable record of a background import, mirroring
 * `aiGenerationJobs`' own shape and reasoning (`db/schema/ai.ts`) for the identical underlying
 * problem: `POST /tenant-auth/team/bulk-import` used to create every row correctly but then send
 * invite emails one at a time, serially, inside the same request — each SMTP send opens its own
 * connection with a ~2.5-3s timeout (`mail/smtp-mail-sender.ts`), so a 15-row import measured at
 * ~45s, and anything past a handful of rows risked the response never arriving even though every row
 * had already committed independently (confirmed empirically: a 20-row import's rows were all
 * created in Postgres, but the browser never saw the response). A dedicated table rather than reusing
 * `aiGenerationJobs` — bulk-import's per-row progress/results don't fit that table's single
 * result-id/AI-conversation shape.
 *
 * Tenant-scoped like every other job/audit table — same `ENABLE/FORCE ROW LEVEL SECURITY` +
 * `tenant_isolation` policy as `aiGenerationJobs` (see the migration).
 */
export const teamImportJobs = pgTable(
  "team_import_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** Who triggered the import — recorded for audit purposes, but reads of this table are
     * tenant-scoped, not user-scoped (unlike `aiGenerationJobs`): a bulk import another admin started
     * still affects the same team list everyone managing it is looking at, so it's worth surfacing to
     * any `manage_team_members`/`team.create` holder, not just the admin who ran it. Exactly one of
     * `userId`/`superAdminId` is ever set, mirroring `member_action_log`'s own two-actor-column
     * shape (`db/schema/member-action-log.ts`) for the same reason: a Super Admin triggering this
     * from the Tenant Console (`super-admin-tenant-console/bulk-import-tenant-members.ts`) has no
     * tenant-scoped `users.id` to attribute the job to, the same gap `add-tenant-member.ts` already
     * has to work around for a single add (`invitedBy: null`). */
    userId: uuid("user_id").references(() => users.id),
    superAdminId: uuid("super_admin_id").references(() => superAdmins.id, { onDelete: "set null" }),
    /** `'processing' | 'completed'` — deliberately no job-level `'failed'` state. Partial per-row
     * failure (a bad role name, a duplicate email, etc.) is the normal case here, not a job failure —
     * it's recorded per-row in `results` instead. The background job always reaches `'completed'`
     * once every row has been attempted, even if every single row failed. */
    status: text("status").notNull().default("processing"),
    totalRows: integer("total_rows").notNull(),
    /** Incremented as each row finishes (regardless of outcome) so polling can show live progress
     * ("12 of 20 processed") before the whole job reaches `'completed'`. */
    processedRows: integer("processed_rows").notNull().default(0),
    /** `{ row: number; email: string; status: "created" | "error"; message?: string }[]` — appended
     * to as each row finishes, one entry per row, in whatever order rows happen to complete (this
     * route processes sequentially, so in practice row order, but nothing depends on that). */
    results: jsonb("results").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("team_import_jobs_status_check", sql`${table.status} IN ('processing', 'completed')`),
    // `GET /tenant-auth/team/bulk-import/jobs?status=processing` filters on exactly this pair on
    // every poll and every page-mount recovery check — unindexed until now.
    index("team_import_jobs_tenant_id_status_idx").on(table.tenantId, table.status),
  ],
);
