import { eq, inArray } from "drizzle-orm";
import { buildTnaAssignmentEmail, buildTnaRevisionEmail, buildTnaReminderEmail } from "../mail/email-templates";
import { trySendMail } from "../mail/send-mail";
import { users } from "../db/schema/users";
import { tenants } from "../db/schema/tenants";
import type { Db } from "../db/client";

/**
 * Training Needs Analysis assignment emails, in two deliberate steps:
 *
 *  1. `prepareTnaAssignmentEmails` — runs INSIDE the request, while the tenant-scoped transaction is
 *     still open, and resolves everything that needs the database (recipient emails, the tenant's
 *     subdomain) into plain data.
 *  2. `dispatchTnaAssignmentEmails` — runs AFTER the response, touches no database handle at all, and
 *     retries transient failures.
 *
 * The earlier version did both after the handler returned, on a connection `tenant-context.ts` was
 * already committing and releasing: row-level security then returned no rows and the emails were
 * skipped silently.
 */
export interface PreparedTnaEmail {
  to: string;
  respondUrl: string;
}

/** What an email says; defaults to the original invitation. */
export type TnaEmailKind = { type: "assignment" } | { type: "revision"; note: string } | { type: "reminder"; kind: "due_soon" | "due_today" };

/** Public base URL for links sent in email. `https` in production, `http` for local development;
 * `PUBLIC_URL_PROTOCOL` overrides either. */
export function buildTenantUrl(subdomain: string, pathAndQuery: string): string {
  const protocol = process.env.PUBLIC_URL_PROTOCOL ?? (process.env.NODE_ENV === "production" ? "https" : "http");
  const rootDomain = process.env.ROOT_DOMAIN ?? "tm.com";
  return `${protocol}://${subdomain}.${rootDomain}${pathAndQuery}`;
}

export async function prepareTnaAssignmentEmails(
  tenantDb: Db,
  tenantId: string,
  assignments: { id: string; userId: string; token: string }[],
): Promise<PreparedTnaEmail[]> {
  if (assignments.length === 0) return [];
  const userIds = Array.from(new Set(assignments.map((a) => a.userId)));
  const recipients = await tenantDb.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, userIds));
  const emailByUserId = new Map(recipients.map((r) => [r.id, r.email]));

  const [tenant] = await tenantDb.select({ subdomain: tenants.subdomain }).from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) {
    console.error(`TNA assignment emails not prepared: tenant ${tenantId} not found.`);
    return [];
  }

  const prepared: PreparedTnaEmail[] = [];
  for (const assignment of assignments) {
    const to = emailByUserId.get(assignment.userId);
    if (!to) continue;
    prepared.push({ to, respondUrl: buildTenantUrl(tenant.subdomain, `/tna-response?token=${assignment.token}&subdomain=${tenant.subdomain}`) });
  }
  return prepared;
}

/** Reminder emails link to the in-app page (login required): the no-login link's raw token is only
 * ever shown once, in the original invitation, so it can't be repeated here. */
export async function prepareTnaReminderEmails(
  tenantDb: Db,
  tenantId: string,
  items: { userId: string; assignmentId: string }[],
): Promise<PreparedTnaEmail[]> {
  if (items.length === 0) return [];
  const recipients = await tenantDb.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, Array.from(new Set(items.map((i) => i.userId)))));
  const emailByUserId = new Map(recipients.map((r) => [r.id, r.email]));
  const [tenant] = await tenantDb.select({ subdomain: tenants.subdomain }).from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) return [];
  const prepared: PreparedTnaEmail[] = [];
  for (const item of items) {
    const to = emailByUserId.get(item.userId);
    if (to) prepared.push({ to, respondUrl: buildTenantUrl(tenant.subdomain, `/strategy/training-needs-analysis/my/${item.assignmentId}`) });
  }
  return prepared;
}

const SEND_ATTEMPTS = 3;
const SEND_CONCURRENCY = 10;

function buildEmail(email: PreparedTnaEmail, exerciseTitle: string, endDate: string, kind: TnaEmailKind) {
  if (kind.type === "revision") return buildTnaRevisionEmail({ exerciseTitle, endDate, note: kind.note, respondUrl: email.respondUrl });
  if (kind.type === "reminder") return buildTnaReminderEmail({ exerciseTitle, endDate, kind: kind.kind, respondUrl: email.respondUrl });
  return buildTnaAssignmentEmail({ exerciseTitle, endDate, respondUrl: email.respondUrl });
}

async function sendWithRetry(email: PreparedTnaEmail, exerciseTitle: string, endDate: string, kind: TnaEmailKind): Promise<void> {
  const { subject, text, html } = buildEmail(email, exerciseTitle, endDate, kind);
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
    if (await trySendMail({ to: email.to, subject, text, html })) return;
    if (attempt === SEND_ATTEMPTS) {
      console.error(`TNA assignment email to ${email.to} failed after ${SEND_ATTEMPTS} attempts.`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
  }
}

/** Fire-and-forget: never throws, never blocks the response, sends in bounded batches. */
export function dispatchTnaAssignmentEmails(emails: PreparedTnaEmail[], exerciseTitle: string, endDate: string, kind: TnaEmailKind = { type: "assignment" }): void {
  if (emails.length === 0) return;
  void (async () => {
    for (let i = 0; i < emails.length; i += SEND_CONCURRENCY) {
      await Promise.all(emails.slice(i, i + SEND_CONCURRENCY).map((email) => sendWithRetry(email, exerciseTitle, endDate, kind)));
    }
  })().catch((err) => console.error("TNA assignment email dispatch failed:", err));
}
