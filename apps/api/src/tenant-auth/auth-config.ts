/**
 * Central, env-driven configuration for verification-code login (not per-tenant). Read lazily
 * (functions, not module constants) so tests can change env between cases.
 */
function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const authCodeConfig = {
  /** Code lifetime. Default 5 minutes. */
  ttlSeconds: () => intEnv("AUTH_CODE_TTL_SECONDS", 300),
  /** Minimum gap between two sends to the same identifier. Default 60 seconds. */
  resendCooldownSeconds: () => intEnv("AUTH_CODE_RESEND_COOLDOWN_SECONDS", 60),
  /** Wrong guesses allowed per challenge. Default 5. */
  maxAttempts: () => intEnv("AUTH_CODE_MAX_ATTEMPTS", 5),
  /** Send limits (sliding fixed windows, Redis). */
  sendPerIdentifierPerHour: () => intEnv("AUTH_CODE_SEND_PER_IDENTIFIER_HOUR", 5),
  sendPerAccountPerDay: () => intEnv("AUTH_CODE_SEND_PER_ACCOUNT_DAY", 10),
  sendPerIpPerHour: () => intEnv("AUTH_CODE_SEND_PER_IP_HOUR", 20),
  /** Hard daily ceiling per tenant — caps SMS/WhatsApp spend if an attacker rotates identifiers and IPs. */
  sendPerTenantPerDay: () => intEnv("AUTH_CODE_SEND_PER_TENANT_DAY", 1000),
  verifyPerIpPerHour: () => intEnv("AUTH_CODE_VERIFY_PER_IP_HOUR", 60),
  /** The HMAC key. Without it code login is unavailable (503) — there is no insecure default. */
  hmacSecret: (): string | null => process.env.AUTH_CODE_HMAC_SECRET || null,
};
