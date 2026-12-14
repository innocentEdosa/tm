import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { eq, sql } from "drizzle-orm";
import { teamImportJobs } from "../db/schema/team-import";
import { withTenantConnection } from "../db/with-tenant-connection";
import { findRoleByName, findDepartmentByName } from "./team-write-validation";
import { createTeamMember } from "./create-team-member";
import { sendMemberInviteEmail } from "./mailer";
import { INVITE_LINK_VALIDITY_DAYS, buildInviteUrl, issueInviteLink } from "./invite-links";
import { canSendInvite, sendInviteMessage } from "../messaging/registry";
import { users } from "../db/schema/users";

// CSV bulk-import (Team Members) — a soft cap enforced both client-side (an immediate, clear
// message the moment a too-large file is parsed, before ever uploading) and server-side (a real
// 422, never a silent truncation to the first N rows). Even with the async-job shape below, a
// worst-case-sized import should still finish in a reasonable few minutes, not tie up the background
// job indefinitely — this cap is what keeps that bounded. Shared by both `POST /tenant-auth/team/
// bulk-import` (tenant-team-routes.ts) and the Super Admin Tenant Console's own bulk-import route
// (super-admin-tenant-console/bulk-import-tenant-members.ts) — kept in sync with the client-side
// `MAX_ROWS` in apps/web/app/_shared/team-bulk-import-modal.tsx by hand (no shared package boundary
// between apps/api and apps/web for a single constant like this).
export const BULK_IMPORT_MAX_ROWS = 500;

// Invite emails are sent in small concurrent batches rather than one at a time — each SMTP send opens
// its own connection with a ~2.5-3s timeout (mail/smtp-mail-sender.ts's CONNECTION_TIMEOUT_MS), so a
// plain serial loop turns into multiple seconds *per row* (measured: 15 rows took 45.3s serially).
// Independent SMTP connections can run in parallel safely; 8 at a time keeps this well short of
// exhausting any per-provider rate limit while still cutting a 500-row worst case from ~25 minutes
// down to a few.
const EMAIL_CONCURRENCY = 8;

export interface BulkImportRowInput {
  rowNumber?: number;
  fullName?: string;
  email?: string;
  roleName?: string;
  departmentName?: string;
  customFieldValues?: Record<string, unknown>;
  /** Optional sign-in phone (E.164 with country code); imported unverified. */
  phone?: string;
}

export interface BulkImportResultEntry {
  row: number;
  email: string;
  status: "created" | "error";
  message?: string;
}

/**
 * The slow part of bulk import — row processing and email sending, run as a detached background
 * continuation rather than inline inside the triggering request (both callers reply `202` with
 * `{ jobId }` immediately and invoke this unawaited — see each route's own doc comment on why).
 * Extracted out of `tenant-team-routes.ts` (CSV Bulk Import of Team Members fix) so the Super Admin
 * Tenant Console's own "bulk-import members into a tenant" route can trigger the exact same
 * row-processing/email-sending logic instead of a second copy drifting apart — the only thing that
 * differs between the two callers is who gets attributed as the inviter (`invitedByUserId`, `null`
 * for a Super-Admin-triggered run — see `createTeamMember`'s own doc comment) and which `pool`/
 * `logger` they pass in.
 *
 * Each row still runs through its own `withTenantConnection`-scoped connection — critical
 * correctness point: `createTeamMember`'s duplicate-email path lets a real Postgres unique-violation
 * happen (caught internally, returned as a typed result rather than thrown), and once any statement
 * inside a transaction fails, Postgres marks that whole transaction aborted — no further statement
 * can run in it, even one whose own JS-level error was already handled. A dedicated connection per
 * row keeps one row's failure fully independent of every other row's outcome.
 *
 * The progress-recording write after each row (`recordRowProgress`) deliberately runs through its OWN
 * separate `withTenantConnection` call, never inside the same transaction as the row-processing one
 * above — for the exact same reason: if that row's own transaction hit a caught Postgres error, trying
 * to write the progress update in the same transaction would itself fail with "current transaction is
 * aborted", losing the very progress record meant to capture that row's failure.
 *
 * Always reaches `status: 'completed'` once every row has been attempted and every invite email
 * attempted — even if the loop itself throws unexpectedly partway through (the outer try/catch below
 * still marks the job completed afterward), so polling can never hang forever waiting on a job that
 * silently died. Per-row failure is normal and expected here, not a job-level failure — this table has
 * no `'failed'` status at all (see `db/schema/team-import.ts`'s own doc comment).
 */
export async function runBulkImportJob({
  pool,
  logger,
  jobId,
  tenantId,
  invitedByUserId,
  tenantName,
  tenantSubdomain,
  rows,
}: {
  pool: Pool;
  logger: FastifyBaseLogger;
  jobId: string;
  tenantId: string;
  invitedByUserId: string | null;
  tenantName: string;
  /** Used to build the tenant login link in each invite email. */
  tenantSubdomain?: string;
  rows: BulkImportRowInput[];
}): Promise<void> {
  const invitesToSend: { email: string; oneTimePassword: string }[] = [];
  // Members with a phone number get the SMS link (they're all brand new, hence unverified). The link is
  // created inside the row's own transaction; the text itself goes out after the loop, like the emails.
  const smsToSend: { phone: string; code: string }[] = [];
  const smsAvailable = canSendInvite();
  let inviterName = tenantName;
  if (invitedByUserId) {
    const found = await withTenantConnection(pool, tenantId, (tenantDb) =>
      tenantDb.select({ fullName: users.fullName }).from(users).where(eq(users.id, invitedByUserId)),
    ).catch(() => []);
    if (found[0]) inviterName = found[0].fullName;
  }

  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = row.rowNumber ?? i + 1;
      const fullName = row.fullName?.trim();
      const email = row.email?.trim() ?? "";
      const phoneInput = row.phone?.trim() ?? "";
      const roleName = row.roleName?.trim();

      let resultEntry: BulkImportResultEntry;

      // Defense in depth — the client's own preview step already filters these out, but this
      // endpoint never trusts that; a malformed row here is a real per-row error, not something that
      // aborts the rest of the batch.
      if (!fullName || (!email && !phoneInput) || !roleName) {
        resultEntry = { row: rowNumber, email: email || phoneInput, status: "error", message: "Full name, role, and an email or phone number are required." };
      } else {
        try {
          const rowResult = await withTenantConnection(pool, tenantId, async (tenantDb) => {
            const role = await findRoleByName(tenantDb, roleName);
            if (!role) {
              return { ok: false as const, message: `Role "${roleName}" not found — check spelling or create it first in Settings → Roles.` };
            }

            let departmentId: string | undefined;
            if (row.departmentName?.trim()) {
              const department = await findDepartmentByName(tenantDb, row.departmentName.trim());
              if (!department) {
                return {
                  ok: false as const,
                  message: `Department "${row.departmentName.trim()}" not found or not active — check spelling or create it first in Settings → Departments.`,
                };
              }
              departmentId = department.id;
            }

            const created = await createTeamMember(
              tenantDb,
              { tenantId, invitedByUserId },
              { fullName, email: email || null, roleId: role.id, departmentId, customFieldValues: row.customFieldValues, phone: row.phone },
            );
            if (!created.ok) {
              return { ok: false as const, message: created.message };
            }
            const inviteCode =
              created.phone && smsAvailable ? await issueInviteLink(tenantDb, { tenantId, userId: created.id }) : null;
            return {
              ok: true as const,
              email: created.email,
              phone: created.phone,
              oneTimePassword: created.oneTimePassword,
              inviteCode,
            };
          });

          if (!rowResult.ok) {
            resultEntry = { row: rowNumber, email: email || phoneInput, status: "error", message: rowResult.message };
          } else {
            resultEntry = { row: rowNumber, email: rowResult.email ?? rowResult.phone ?? "", status: "created" };
            if (rowResult.email) invitesToSend.push({ email: rowResult.email, oneTimePassword: rowResult.oneTimePassword });
            if (rowResult.phone && rowResult.inviteCode) smsToSend.push({ phone: rowResult.phone, code: rowResult.inviteCode });
          }
        } catch (err) {
          // An unexpected failure (not one of createTeamMember's own typed results) — still recorded
          // as a per-row error rather than aborting the rest of the batch.
          logger.error({ err, rowNumber }, "Bulk team import: row failed unexpectedly");
          resultEntry = { row: rowNumber, email: email || phoneInput, status: "error", message: "Something went wrong importing this row." };
        }
      }

      await recordRowProgress(pool, tenantId, jobId, resultEntry).catch((err) =>
        logger.error({ err, jobId, rowNumber }, "Bulk team import: failed to record row progress"),
      );
    }
  } catch (err) {
    logger.error({ err, jobId }, "Bulk team import: row-processing loop failed unexpectedly");
  }

  // Sent after every row has been processed — small concurrent batches rather than one at a time (see
  // `EMAIL_CONCURRENCY`'s own doc comment for why). Best-effort per email either way: a failed send
  // must never retroactively mark an already-created row as failed — `sendMemberInviteEmail` itself
  // never throws (mail/send-mail.ts's `sendMail` catches and logs internally), the `.catch()` here is
  // defense in depth only.
  for (let i = 0; i < invitesToSend.length; i += EMAIL_CONCURRENCY) {
    const batch = invitesToSend.slice(i, i + EMAIL_CONCURRENCY);
    await Promise.all(
      batch.map((invite) =>
        sendMemberInviteEmail(invite.email, invite.oneTimePassword, tenantName, tenantSubdomain).catch((err) =>
          logger.error(err, "Failed to send team-member invite email (bulk import)"),
        ),
      ),
    );
  }

  for (let i = 0; i < smsToSend.length; i += EMAIL_CONCURRENCY) {
    const batch = smsToSend.slice(i, i + EMAIL_CONCURRENCY);
    await Promise.all(
      batch.map((sms) =>
        sendInviteMessage({
          channel: "sms",
          to: sms.phone,
          inviterName,
          companyName: tenantName,
          link: tenantSubdomain ? buildInviteUrl(tenantSubdomain, sms.code) : sms.code,
          validityDays: INVITE_LINK_VALIDITY_DAYS,
        }).catch((err) => logger.error({ err: err instanceof Error ? err.message : "unknown" }, "Failed to send invite SMS (bulk import)")),
      ),
    );
  }

  await withTenantConnection(pool, tenantId, (tenantDb) =>
    tenantDb.update(teamImportJobs).set({ status: "completed", updatedAt: new Date() }).where(eq(teamImportJobs.id, jobId)),
  ).catch((err) => logger.error({ err, jobId }, "Bulk team import: failed to mark job completed"));
}

/** Appends one row's outcome to the job's `results` array and increments `processedRows` by exactly
 * one — always through its own fresh connection (see `runBulkImportJob`'s own doc comment on why it
 * can never share a transaction with that row's own processing). Uses a raw `||` jsonb-concat plus an
 * arithmetic increment, both computed server-side in the same statement, so concurrent-looking calls
 * (there aren't any today — rows are processed sequentially — but nothing here assumes that) can never
 * clobber each other the way a read-modify-write from the application side could. */
async function recordRowProgress(pool: Pool, tenantId: string, jobId: string, result: BulkImportResultEntry): Promise<void> {
  await withTenantConnection(pool, tenantId, (tenantDb) =>
    tenantDb
      .update(teamImportJobs)
      .set({
        processedRows: sql`${teamImportJobs.processedRows} + 1`,
        results: sql`${teamImportJobs.results} || ${JSON.stringify([result])}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(teamImportJobs.id, jobId)),
  );
}
