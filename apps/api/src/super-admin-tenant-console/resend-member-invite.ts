import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { users } from "../db/schema/users";
import { tenants } from "../db/schema/tenants";
import { memberActionLog } from "../db/schema/member-action-log";
import { hashPassword } from "../platform-auth/password";
import { generateOneTimePassword, otpExpiryFromNow } from "../tenant-auth/otp";
import { sendMemberInviteEmail } from "../tenant-auth/mailer";
import { sendInviteSms, type InviteSmsOutcome } from "../tenant-auth/invite-links";
import { MemberNotFoundError } from "./errors";

/** The member has already activated their account (or is archived), so there is no invitation to resend. */
export class MemberAlreadyActiveError extends Error {}

export interface ResendInviteResult {
  email: "sent" | "failed" | "not_applicable";
  sms: InviteSmsOutcome | "not_applicable";
}

/**
 * A Super Admin re-sends a not-yet-activated member's invitation on every channel they have — the same
 * thing a tenant admin's "Resend invite" does (tenant-team-routes.ts): a fresh one-time-password email
 * (replacing the earlier one) and, when they have a phone number, a verify-and-set-password text link.
 * `db` must be `request.superAdminDb`. Each channel reports its own outcome rather than throwing.
 */
export async function resendMemberInvite(
  db: Db,
  params: { tenantId: string; memberId: string; superAdminId: string },
  log?: { error: (obj: unknown, msg: string) => void },
): Promise<ResendInviteResult> {
  const [member] = await db
    .select({ email: users.email, phone: users.phone, mustChangePassword: users.mustChangePassword, archivedAt: users.archivedAt })
    .from(users)
    .where(and(eq(users.tenantId, params.tenantId), eq(users.id, params.memberId)));
  if (!member) throw new MemberNotFoundError(`No member ${params.memberId} for tenant ${params.tenantId}`);
  if (!member.mustChangePassword || member.archivedAt) throw new MemberAlreadyActiveError();

  const [tenant] = await db.select({ name: tenants.name, subdomain: tenants.subdomain }).from(tenants).where(eq(tenants.id, params.tenantId));

  let email: ResendInviteResult["email"] = "not_applicable";
  if (member.email) {
    try {
      const oneTimePassword = generateOneTimePassword();
      await db
        .update(users)
        .set({ passwordHash: await hashPassword(oneTimePassword), otpExpiresAt: otpExpiryFromNow() })
        .where(eq(users.id, params.memberId));
      await sendMemberInviteEmail(member.email, oneTimePassword, tenant.name, tenant.subdomain);
      email = "sent";
    } catch (err) {
      log?.error(err, "Failed to resend member invite email");
      email = "failed";
    }
  }

  let sms: ResendInviteResult["sms"] = "not_applicable";
  if (member.phone) {
    // Invite links are tenant-isolated (RLS keyed on app.tenant_id), which a Super Admin connection doesn't set.
    // Pin it to this tenant for the rest of the request's transaction.
    await db.execute(sql`select set_config('app.tenant_id', ${params.tenantId}, true)`);
    sms = await sendInviteSms(
      db,
      { tenantId: params.tenantId, userId: params.memberId, phone: member.phone, inviterName: tenant.name, companyName: tenant.name, subdomain: tenant.subdomain },
      log,
    );
  }

  await db.insert(memberActionLog).values({
    tenantId: params.tenantId,
    memberId: params.memberId,
    superAdminId: params.superAdminId,
    action: "invite_resent",
  });

  return { email, sms };
}
