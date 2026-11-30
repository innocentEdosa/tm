import { beforeAll, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { hashPassword } from "../../src/platform-auth/password";
import { verifyTenantCredentials } from "../../src/tenant-auth/verify-credentials";

const PASSWORD = "4qDf9SdI0w9H";
let hash: string;
beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

/** Fake client: the SELECT returns the given row; every UPDATE is recorded. */
function fakeClient(row: Record<string, unknown>) {
  const updates: string[] = [];
  const client = {
    query: async (sql: string) => {
      if (sql.trim().startsWith("SELECT")) return { rows: [row] };
      updates.push(sql);
      return { rows: [] };
    },
  } as unknown as PoolClient;
  return { client, updates };
}

const baseRow = () => ({
  id: "u1",
  email: "a@acme.example",
  password_hash: hash,
  must_change_password: true,
  otp_expires_at: null as Date | null,
  failed_login_count: 0,
  locked_until: null,
  archived_at: null,
});
const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000);

describe("one-time password expiry at login", () => {
  it("accepts an unused one-time password before it expires", async () => {
    const { client } = fakeClient({ ...baseRow(), otp_expires_at: hoursFromNow(1) });
    const r = await verifyTenantCredentials(client, "t1", "a@acme.example", PASSWORD);
    expect(r.outcome).toBe("success");
  });

  it("rejects the correct one-time password once it has expired", async () => {
    const { client, updates } = fakeClient({ ...baseRow(), otp_expires_at: hoursFromNow(-1) });
    const r = await verifyTenantCredentials(client, "t1", "a@acme.example", PASSWORD);
    expect(r.outcome).toBe("otp_expired");
    expect(updates).toHaveLength(0);
  });

  it("does not reveal expiry for a wrong password", async () => {
    const { client } = fakeClient({ ...baseRow(), otp_expires_at: hoursFromNow(-1) });
    const r = await verifyTenantCredentials(client, "t1", "a@acme.example", "wrong-password");
    expect(r.outcome).toBe("invalid");
  });

  it("never expires an account with no stored expiry (permanent password)", async () => {
    const { client } = fakeClient({ ...baseRow(), must_change_password: false, otp_expires_at: null });
    expect((await verifyTenantCredentials(client, "t1", "a@acme.example", PASSWORD)).outcome).toBe("success");
  });

  it("ignores a stale expiry once the account no longer needs a password change", async () => {
    const { client } = fakeClient({ ...baseRow(), must_change_password: false, otp_expires_at: hoursFromNow(-100) });
    expect((await verifyTenantCredentials(client, "t1", "a@acme.example", PASSWORD)).outcome).toBe("success");
  });
});
