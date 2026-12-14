import { parsePhoneNumberFromString } from "libphonenumber-js";

export type IdentifierType = "email" | "phone";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return value && value.length <= 254 && EMAIL_PATTERN.test(value) ? value : null;
}

/** Normalizes to E.164 (`+2348012345678`). Requires international form (leading `+` / country code
 * chosen in the UI) — a bare national number is ambiguous across tenants, so it's rejected, never
 * guessed. Returns null for anything libphonenumber doesn't consider a valid number. */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("+")) return null;
  const parsed = parsePhoneNumberFromString(trimmed);
  return parsed && parsed.isValid() ? parsed.number : null;
}

export function normalizeIdentifier(type: unknown, raw: unknown): { type: IdentifierType; value: string } | null {
  if (type === "email") {
    const value = normalizeEmail(raw);
    return value ? { type, value } : null;
  }
  if (type === "phone") {
    const value = normalizePhone(raw);
    return value ? { type, value } : null;
  }
  return null;
}

/** `a•••@example.com` */
export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}•••@${domain}`;
}

/** `+234•••••678` — country code and last three digits only. */
export function maskPhone(e164: string): string {
  const parsed = parsePhoneNumberFromString(e164);
  const cc = parsed ? `+${parsed.countryCallingCode}` : e164.slice(0, 4);
  return `${cc}•••••${e164.slice(-3)}`;
}

export function maskIdentifier(type: IdentifierType, value: string): string {
  return type === "email" ? maskEmail(value) : maskPhone(value);
}
