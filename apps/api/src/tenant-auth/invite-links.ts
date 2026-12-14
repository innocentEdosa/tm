import { createHash, randomInt } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { memberInviteLinks } from "../db/schema/member-invite-links";
import { buildTenantUrl } from "../mail/tenant-url";
import { canSendInvite, sendInviteMessage } from "../messaging/registry";

/** SMS links are shorter-lived than the 72h emailed one-time password: a phone is easier to lose or
 * borrow than a mailbox. */
export const INVITE_LINK_VALIDITY_DAYS = 3;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"; // no 0/O/1/l/I lookalikes
const CODE_LENGTH = 10;

/** 10 random characters from a 57-symbol alphabet (~58 bits) — short enough for a one-segment SMS. The
 * link alone grants nothing: the member must still prove the number with an SMS code. */
export function generateInviteCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += ALPHABET[randomInt(0, ALPHABET.length)];
  return out;
}

export function hashInviteCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export function isWellFormedInviteCode(code: unknown): code is string {
  return typeof code === "string" && code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c));
}

export function buildInviteUrl(subdomain: string, code: string): string {
  return buildTenantUrl(subdomain, `/i/${code}`);
}

/** Creates a fresh link for the member, invalidating any earlier unused one. Returns the plaintext code
 * exactly once — it exists only in the SMS. */
export async function issueInviteLink(db: Db, p: { tenantId: string; userId: string }): Promise<string> {
  await db
    .update(memberInviteLinks)
    .set({ invalidatedAt: new Date() })
    .where(and(eq(memberInviteLinks.userId, p.userId), isNull(memberInviteLinks.usedAt), isNull(memberInviteLinks.invalidatedAt)));
  const code = generateInviteCode();
  await db.insert(memberInviteLinks).values({
    tenantId: p.tenantId,
    userId: p.userId,
    tokenHash: hashInviteCode(code),
    expiresAt: new Date(Date.now() + INVITE_LINK_VALIDITY_DAYS * 24 * 60 * 60 * 1000),
  });
  return code;
}

export type InviteSmsOutcome = "sent" | "unavailable" | "failed";

/**
 * Issues a link and texts it to the member. Never throws — the admin's save has already succeeded, so a
 * delivery problem is reported back ("unavailable" = no SMS provider that can send it, "failed" = the
 * provider rejected it) and the admin can resend, rather than turned into an error.
 */
export async function sendInviteSms(
  db: Db,
  p: { tenantId: string; userId: string; phone: string; inviterName: string; companyName: string; subdomain: string },
  log?: { error: (obj: unknown, msg: string) => void },
): Promise<InviteSmsOutcome> {
  if (!canSendInvite()) return "unavailable";
  try {
    const code = await issueInviteLink(db, { tenantId: p.tenantId, userId: p.userId });
    await sendInviteMessage({
      channel: "sms",
      to: p.phone,
      inviterName: p.inviterName,
      companyName: p.companyName,
      link: buildInviteUrl(p.subdomain, code),
      validityDays: INVITE_LINK_VALIDITY_DAYS,
    });
    return "sent";
  } catch (err) {
    log?.error({ err: err instanceof Error ? err.message : "unknown" }, "Invite SMS failed");
    return "failed";
  }
}
