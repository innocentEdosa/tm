import { randomBytes } from "node:crypto";

/** How long a one-time password stays valid — the single source of truth: the stored expiry below
 * and the "expires in N hours" copy in the invite/welcome emails (mailer.ts) both derive from it. */
export const OTP_VALIDITY_HOURS = 72;
const OTP_VALIDITY_MS = OTP_VALIDITY_HOURS * 60 * 60 * 1000;

/**
 * A one-time password (research.md §6) — a short, URL-safe-encoded random string. Hashed and stored
 * in the same `users.password_hash` column as a real password (data-model.md); login verification
 * has no separate code path for "is this an OTP."
 */
export function generateOneTimePassword(): string {
  return randomBytes(9).toString("base64url");
}

export function otpExpiryFromNow(): Date {
  return new Date(Date.now() + OTP_VALIDITY_MS);
}
