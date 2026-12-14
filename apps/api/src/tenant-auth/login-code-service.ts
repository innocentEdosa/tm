import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { authCodeConfig } from "./auth-config";

export type CodePurpose = "login" | "phone_verify" | "phone_change" | "password_reset" | "email_verify";
export type CodeChannel = "email" | "sms" | "whatsapp";

/** `AUTH_CODE_HMAC_SECRET` is missing — code features are unavailable (503); there is no weak default. */
export class AuthCodeConfigError extends Error {
  constructor() {
    super("AUTH_CODE_HMAC_SECRET is not configured");
    this.name = "AuthCodeConfigError";
  }
}

function secret(): string {
  const value = authCodeConfig.hmacSecret();
  if (!value) throw new AuthCodeConfigError();
  return value;
}

function hmac(...parts: string[]): string {
  // Length-prefixed so ("ab","c") and ("a","bc") can never collide.
  return createHmac("sha256", secret())
    .update(parts.map((p) => `${p.length}:${p}`).join("|"))
    .digest("hex");
}

/** Keyed hash of the normalized identifier a code was sent to — the "identifier" a challenge is bound to. */
export function identifierHash(tenantId: string, identifier: string): string {
  return hmac("identifier", tenantId, identifier);
}

/** The stored value. Binds tenant, purpose, channel, identifier and the challenge itself, so a hash can
 * never validate in another tenant, for another purpose/channel/identifier, or on another row. */
function codeHash(p: { tenantId: string; purpose: CodePurpose; channel: CodeChannel; identifierHash: string; challengeId: string; code: string }): string {
  return hmac("code", p.tenantId, p.purpose, p.channel, p.identifierHash, p.challengeId, p.code);
}

/** Six uniformly random digits from the OS CSPRNG. */
export function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** Burns roughly the same CPU as a real verification — used when a challenge id doesn't exist. */
export function dummyVerify(): void {
  hmac("dummy", randomUUID());
}

export interface IssuedCode {
  challengeId: string;
  code: string;
  expiresAt: Date;
}

/**
 * Creates a challenge and invalidates every earlier unused one for the same user + purpose, so only the
 * newest code ever works. Caller owns the transaction and `app.tenant_id`. Returns the PLAINTEXT code
 * exactly once — the caller must deliver it and never log it.
 */
export async function issueCode(
  client: PoolClient,
  p: { tenantId: string; userId: string; purpose: CodePurpose; channel: CodeChannel; identifier: string; target?: string | null },
): Promise<IssuedCode> {
  await client.query(
    `UPDATE login_codes SET invalidated_at = now()
     WHERE tenant_id = $1 AND user_id = $2 AND purpose = $3 AND used_at IS NULL AND invalidated_at IS NULL`,
    [p.tenantId, p.userId, p.purpose],
  );

  const challengeId = randomUUID();
  const code = generateCode();
  const idHash = identifierHash(p.tenantId, p.identifier);
  const expiresAt = new Date(Date.now() + authCodeConfig.ttlSeconds() * 1000);

  await client.query(
    `INSERT INTO login_codes (id, tenant_id, user_id, purpose, channel, identifier_hash, target, code_hash, max_attempts, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      challengeId,
      p.tenantId,
      p.userId,
      p.purpose,
      p.channel,
      idHash,
      p.target ?? null,
      codeHash({ tenantId: p.tenantId, purpose: p.purpose, channel: p.channel, identifierHash: idHash, challengeId, code }),
      authCodeConfig.maxAttempts(),
      expiresAt,
    ],
  );
  return { challengeId, code, expiresAt };
}

export type VerifyOutcome =
  | { ok: true; userId: string; channel: CodeChannel; target: string | null }
  /** Wrong code, expired, already used, superseded, out of attempts or unknown challenge — deliberately
   * indistinguishable, so a response never reveals whether a challenge (and therefore an account) was real. */
  | { ok: false };

/**
 * Checks a code. Each call first consumes one attempt in a single atomic UPDATE (which also enforces
 * not-used / not-invalidated / not-expired / attempts < max), then compares the keyed hash in constant
 * time, then claims the code with a second atomic UPDATE ... WHERE used_at IS NULL — so two concurrent
 * requests with the right code can never both succeed. Caller owns the transaction and `app.tenant_id`;
 * the attempt increment must be COMMITTED even on failure (the caller commits either way).
 */
export async function verifyCode(
  client: PoolClient,
  p: { tenantId: string; challengeId: string; purpose: CodePurpose; code: string },
): Promise<VerifyOutcome> {
  if (!/^[0-9a-f-]{36}$/i.test(p.challengeId)) {
    dummyVerify();
    return { ok: false };
  }

  const attempt = await client.query<{
    id: string;
    user_id: string;
    channel: CodeChannel;
    identifier_hash: string;
    target: string | null;
    code_hash: string;
  }>(
    `UPDATE login_codes SET attempts = attempts + 1
     WHERE id = $1 AND tenant_id = $2 AND purpose = $3
       AND used_at IS NULL AND invalidated_at IS NULL AND expires_at > now() AND attempts < max_attempts
     RETURNING id, user_id, channel, identifier_hash, target, code_hash`,
    [p.challengeId, p.tenantId, p.purpose],
  );
  const row = attempt.rows[0];
  if (!row) {
    dummyVerify();
    return { ok: false };
  }

  const expected = Buffer.from(
    codeHash({
      tenantId: p.tenantId,
      purpose: p.purpose,
      channel: row.channel,
      identifierHash: row.identifier_hash,
      challengeId: row.id,
      code: p.code,
    }),
    "hex",
  );
  const stored = Buffer.from(row.code_hash, "hex");
  if (expected.length !== stored.length || !timingSafeEqual(expected, stored)) {
    return { ok: false };
  }

  const claimed = await client.query(
    `UPDATE login_codes SET used_at = now() WHERE id = $1 AND tenant_id = $2 AND used_at IS NULL RETURNING id`,
    [row.id, p.tenantId],
  );
  if (claimed.rowCount === 0) return { ok: false };

  return { ok: true, userId: row.user_id, channel: row.channel, target: row.target };
}
