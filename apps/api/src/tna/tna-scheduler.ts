import type { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { and, eq, lt, sql } from "drizzle-orm";
import { withTenantConnection } from "../db/with-tenant-connection";
import { runInSavepoint } from "../db/run-in-savepoint";
import { tnaExercises } from "../db/schema/tna-exercises";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaReminders } from "../db/schema/tna-reminders";
import { listUsersWithPermission } from "../permissions/require-permission";
import { createNotification, createNotifications, truncateForNotification } from "../notifications/notification-service";
import { recordTnaAudit } from "./tna-audit";
import { todayInDeadlineZone, transitionExercise } from "./tna-shared";
import { prepareTnaReminderEmails, dispatchTnaAssignmentEmails, type PreparedTnaEmail, type TnaEmailKind } from "./tna-assignment-mailer";
import type { Db } from "../db/client";

/** A participant who still hasn't responded is reminded once this many days (or fewer) remain, and
 * again on the deadline day itself. */
export const REMINDER_DAYS_BEFORE = 3;

/** Arbitrary constant: the Postgres advisory-lock key that makes the sweep single-flight across API
 * instances (two instances ticking at once would otherwise both send the same reminders). */
const SCHEDULER_LOCK_KEY = 74_100_011;

const HOUR_MS = 60 * 60 * 1000;

interface PendingEmail {
  emails: PreparedTnaEmail[];
  exerciseTitle: string;
  endDate: string;
  kind: TnaEmailKind;
}

export interface TnaSweepResult {
  tenants: number;
  autoClosed: number;
  reminders: number;
  escalations: number;
}

function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

/** Who should hear about an exercise as a whole: everyone who can manage TNA, or — if nobody holds the
 * permission any more — the person who created it. */
async function exerciseOwners(tenantDb: Db, createdByUserId: string | null): Promise<string[]> {
  const managers = await listUsersWithPermission(tenantDb, "tna.manage");
  const ids = new Set(managers.map((m) => m.id));
  if (ids.size === 0 && createdByUserId) ids.add(createdByUserId);
  return Array.from(ids);
}

/** One tenant's share of the hourly sweep. Runs inside that tenant's own transaction; returns the
 * emails to send once it has committed (so no email goes out for work that ends up rolled back). */
async function sweepTenant(tenantDb: Db, tenantId: string, today: string, totals: TnaSweepResult): Promise<PendingEmail[]> {
  const pendingEmails: PendingEmail[] = [];

  // 1. Auto-close: an active exercise whose deadline day has fully passed can't accept responses any
  //    more, so its status should say so instead of waiting for someone to click Close.
  const overdue = await tenantDb
    .select({ id: tnaExercises.id, title: tnaExercises.title, createdByUserId: tnaExercises.createdByUserId })
    .from(tnaExercises)
    .where(and(eq(tnaExercises.status, "active"), lt(tnaExercises.endDate, today)));
  for (const exercise of overdue) {
    if (!(await transitionExercise(tenantDb, exercise.id, "active", { status: "closed", closedAt: new Date() }))) continue;
    totals.autoClosed++;
    const [{ pending }] = await tenantDb
      .select({ pending: sql<number>`count(*) filter (where ${tnaAssignments.status} = 'pending')::int` })
      .from(tnaAssignments)
      .where(eq(tnaAssignments.tnaExerciseId, exercise.id));
    await recordTnaAudit(tenantDb, { tenantId, exerciseId: exercise.id, actorUserId: null, action: "exercise_auto_closed", details: { pendingAtClose: pending } });
    const recipientIds = await exerciseOwners(tenantDb, exercise.createdByUserId);
    if (recipientIds.length > 0) {
      await runInSavepoint(tenantDb, "Failed to create TNA auto-close notifications", () =>
        createNotifications(tenantDb, {
          tenantId,
          recipientIds,
          type: "tna_exercise_auto_closed",
          title: "Training Needs Analysis closed automatically",
          message: `"${truncateForNotification(exercise.title)}" passed its deadline and was closed${pending > 0 ? ` with ${pending} participant(s) still pending` : ""}.`,
          metadata: { entityType: "tna_exercise", entityId: exercise.id },
          actionUrl: `/strategy/training-needs-analysis/${exercise.id}`,
        }),
      );
    }
  }

  // 2. Reminders for participants who haven't responded yet, and a single HR escalation on the
  //    deadline day. Each is recorded in `tna_reminders` first (unique per assignment+kind), so a
  //    repeat sweep finds the row already there and sends nothing.
  const active = await tenantDb
    .select({ id: tnaExercises.id, title: tnaExercises.title, endDate: tnaExercises.endDate, createdByUserId: tnaExercises.createdByUserId })
    .from(tnaExercises)
    .where(eq(tnaExercises.status, "active"));
  for (const exercise of active) {
    const daysLeft = daysBetween(today, exercise.endDate);
    if (daysLeft < 0 || daysLeft > REMINDER_DAYS_BEFORE) continue;
    const kind = daysLeft === 0 ? "due_today" : "due_soon";

    const pendingAssignments = await tenantDb
      .select({ id: tnaAssignments.id, userId: tnaAssignments.userId })
      .from(tnaAssignments)
      .where(and(eq(tnaAssignments.tnaExerciseId, exercise.id), eq(tnaAssignments.status, "pending")));

    const toRemind: { id: string; userId: string }[] = [];
    for (const assignment of pendingAssignments) {
      const inserted = await tenantDb
        .insert(tnaReminders)
        .values({ tenantId, tnaExerciseId: exercise.id, tnaAssignmentId: assignment.id, kind })
        .onConflictDoNothing()
        .returning({ id: tnaReminders.id });
      if (inserted.length > 0) toRemind.push(assignment);
    }

    if (toRemind.length > 0) {
      totals.reminders += toRemind.length;
      await runInSavepoint(tenantDb, "Failed to create TNA reminder notifications", async () => {
        for (const assignment of toRemind) {
          await createNotification(tenantDb, {
            tenantId,
            recipientId: assignment.userId,
            type: "tna_reminder",
            title: kind === "due_today" ? "Training Needs Analysis due today" : "Training Needs Analysis reminder",
            message:
              kind === "due_today"
                ? `"${truncateForNotification(exercise.title)}" is due today and you haven't responded yet.`
                : `"${truncateForNotification(exercise.title)}" is due in ${daysLeft} day${daysLeft === 1 ? "" : "s"} (${exercise.endDate}).`,
            metadata: { entityType: "tna_assignment", entityId: assignment.id },
            actionUrl: `/strategy/training-needs-analysis/my/${assignment.id}`,
          });
        }
      });
      const emails = await prepareTnaReminderEmails(
        tenantDb,
        tenantId,
        toRemind.map((a) => ({ userId: a.userId, assignmentId: a.id })),
      );
      pendingEmails.push({ emails, exerciseTitle: exercise.title, endDate: exercise.endDate, kind: { type: "reminder", kind } });
    }

    if (kind === "due_today" && pendingAssignments.length > 0) {
      const escalated = await tenantDb
        .insert(tnaReminders)
        .values({ tenantId, tnaExerciseId: exercise.id, tnaAssignmentId: null, kind: "escalation" })
        .onConflictDoNothing()
        .returning({ id: tnaReminders.id });
      if (escalated.length > 0) {
        totals.escalations++;
        const recipientIds = await exerciseOwners(tenantDb, exercise.createdByUserId);
        if (recipientIds.length > 0) {
          await runInSavepoint(tenantDb, "Failed to create TNA escalation notifications", () =>
            createNotifications(tenantDb, {
              tenantId,
              recipientIds,
              type: "tna_deadline_escalation",
              title: "Training Needs Analysis due today with responses outstanding",
              message: `"${truncateForNotification(exercise.title)}" is due today and ${pendingAssignments.length} participant(s) haven't responded.`,
              metadata: { entityType: "tna_exercise", entityId: exercise.id },
              actionUrl: `/strategy/training-needs-analysis/${exercise.id}`,
            }),
          );
        }
      }
    }
  }

  return pendingEmails;
}

/** Tenants the sweep should visit. Reads `tenants` under the same super-admin RLS allowance the Super
 * Admin console uses, since this runs outside any tenant's request. */
async function listActiveTenantIds(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)");
    await client.query("SELECT set_config('app.is_super_admin', 'true', true)");
    const result = await client.query<{ id: string }>("SELECT id FROM tenants WHERE status IN ('trial', 'active') AND archived_at IS NULL AND NOT is_platform_workspace");
    await client.query("COMMIT");
    return result.rows.map((row) => row.id);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The hourly TNA sweep: auto-close exercises past their deadline, remind participants who haven't
 * responded, and escalate to HR on the deadline day. Safe to call from several API instances at once
 * (an advisory lock makes all but one return immediately) and safe to call repeatedly (every reminder
 * is recorded first). Exported so tests can drive it with a chosen `now`.
 */
export async function runTnaScheduledJobs(pool: Pool, now: Date = new Date(), options: { tenantIds?: string[] } = {}): Promise<TnaSweepResult | null> {
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [SCHEDULER_LOCK_KEY]);
    if (!rows[0].locked) return null;
    try {
      const totals: TnaSweepResult = { tenants: 0, autoClosed: 0, reminders: 0, escalations: 0 };
      const today = todayInDeadlineZone(now);
      // `tenantIds` narrows the sweep to specific tenants — used by tests sharing one database.
      const tenantIds = options.tenantIds ?? (await listActiveTenantIds(pool));
      for (const tenantId of tenantIds) {
        totals.tenants++;
        try {
          const pending = await withTenantConnection(pool, tenantId, (tenantDb) => sweepTenant(tenantDb, tenantId, today, totals));
          for (const email of pending) dispatchTnaAssignmentEmails(email.emails, email.exerciseTitle, email.endDate, email.kind);
        } catch (err) {
          // One tenant's failure (rolled back above) never stops the sweep for the others.
          console.error(`TNA scheduled sweep failed for tenant ${tenantId}:`, err);
        }
      }
      return totals;
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [SCHEDULER_LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
}

/** Starts the in-process hourly timer (not used by tests, which call `runTnaScheduledJobs` directly).
 * `TNA_SCHEDULER_ENABLED=false` turns it off, e.g. on a second instance you don't want sweeping. */
export function startTnaScheduler(server: FastifyInstance): void {
  if (process.env.TNA_SCHEDULER_ENABLED === "false") return;
  const run = () => {
    runTnaScheduledJobs(server.pg.pool)
      .then((result) => result && server.log.info({ result }, "TNA scheduled sweep finished"))
      .catch((err) => server.log.error({ err }, "TNA scheduled sweep failed"));
  };
  const first = setTimeout(run, 60_000);
  const interval = setInterval(run, HOUR_MS);
  first.unref();
  interval.unref();
  // `server.addHook` is no longer allowed once the server is listening (this runs from the listen
  // callback), so stop the timers when the underlying HTTP server closes instead.
  server.server.once("close", () => {
    clearTimeout(first);
    clearInterval(interval);
  });
}
