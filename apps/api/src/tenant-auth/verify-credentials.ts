import type { PoolClient } from "pg";
import { verifyPassword, DUMMY_PASSWORD_HASH } from "../platform-auth/password";

const FAILED_LOGIN_THRESHOLD = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

interface AuthenticatedUserRow {
  id: string;
  email: string;
  password_hash: string | null;
  must_change_password: boolean;
  failed_login_count: number;
  locked_until: Date | null;
  archived_at: Date | null;
}

export type CredentialOutcome =
  | { outcome: "invalid" }
  | { outcome: "archived" }
  | { outcome: "locked"; minutesRemaining: number }
  | { outcome: "success"; account: { id: string; email: string; mustChangePassword: boolean } };

/**
 * The credential-check core shared by `/tenant-auth/login` and `/tenant-auth/login-handoff`
 * (root-domain login) — same lockout/archived/timing-equalization behavior regardless of which
 * route a login attempt came through, so the two are observationally identical to an attacker.
 * Caller owns the surrounding `BEGIN`/`set_config('app.tenant_id', ...)`/`COMMIT` and whatever
 * happens after a `"success"` outcome (issuing a session cookie vs. a handoff token) — this only
 * touches `users`.
 */
export async function verifyTenantCredentials(
  client: PoolClient,
  tenantId: string,
  email: string,
  password: string,
): Promise<CredentialOutcome> {
  const result = await client.query<AuthenticatedUserRow>(
    `SELECT id, email, password_hash, must_change_password, failed_login_count, locked_until, archived_at
     FROM users WHERE tenant_id = $1 AND email = $2`,
    [tenantId, email],
  );
  const account = result.rows[0];

  if (!account) {
    // Timing-equalization: run a dummy verification so response timing doesn't distinguish
    // "unknown email" from "wrong password" (FR-009).
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return { outcome: "invalid" };
  }

  if (account.archived_at) {
    return { outcome: "archived" };
  }

  if (account.locked_until && account.locked_until > new Date()) {
    const minutesRemaining = Math.ceil((account.locked_until.getTime() - Date.now()) / 60_000);
    return { outcome: "locked", minutesRemaining };
  }

  const passwordValid = account.password_hash
    ? await verifyPassword(password, account.password_hash)
    : await verifyPassword(password, DUMMY_PASSWORD_HASH).then(() => false);

  if (!passwordValid) {
    const newFailedCount = account.failed_login_count + 1;
    const reachedThreshold = newFailedCount >= FAILED_LOGIN_THRESHOLD;
    await client.query(`UPDATE users SET failed_login_count = $1, locked_until = $2 WHERE id = $3`, [
      newFailedCount,
      reachedThreshold ? new Date(Date.now() + LOCKOUT_DURATION_MS) : account.locked_until,
      account.id,
    ]);
    return { outcome: "invalid" };
  }

  await client.query(`UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = $1`, [
    account.id,
  ]);

  return {
    outcome: "success",
    account: { id: account.id, email: account.email, mustChangePassword: account.must_change_password },
  };
}
