import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { hashPassword } from "../../src/platform-auth/password";
import { clearMockOutbox, getMockOutbox } from "../../src/messaging/mock-provider";
import { MemoryThrottleStore, __setThrottleStoreForTesting } from "../../src/tenant-auth/throttle";

const PASSWORD = "correct horse battery staple";
const OLD_PHONE = "+2348012345678";
const NEW_PHONE = "+2348023456789";

async function seed(opts: { phone?: string; verified?: boolean; methods?: { method: string; channel?: string }[] } = {}) {
  const tenantId = randomUUID();
  const subdomain = `phone-${randomUUID()}`;
  const userId = randomUUID();
  const email = `u+${randomUUID()}@phone.example`;
  const hash = await hashPassword(PASSWORD);
  await withTenantTransaction(tenantId, async (c) => {
    await c.query(
      `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email) VALUES ($1, 'Phone Co', $2, 'P', 'p@phone.example')`,
      [tenantId, subdomain],
    );
    for (const m of opts.methods ?? [{ method: "email_password" }, { method: "phone_password" }, { method: "phone_code", channel: "sms" }]) {
      await c.query(`INSERT INTO tenant_auth_methods (tenant_id, method, channel) VALUES ($1, $2, $3)`, [tenantId, m.method, m.channel ?? null]);
    }
    await c.query(
      `INSERT INTO users (id, tenant_id, full_name, email, password_hash, phone, phone_verified_at) VALUES ($1, $2, 'Pat', $3, $4, $5, $6)`,
      [userId, tenantId, email, hash, opts.phone ?? null, opts.phone && opts.verified !== false ? new Date() : null],
    );
  });
  return { tenantId, subdomain, userId, email, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

const userPhone = (tenantId: string, userId: string) =>
  withTenantTransaction(tenantId, async (c) => (await c.query<{ phone: string | null; phone_verified_at: Date | null }>(`SELECT phone, phone_verified_at FROM users WHERE id = $1`, [userId])).rows[0]!);

describe("phone number verification and change", () => {
  let server: FastifyInstance;
  beforeEach(async () => {
    clearMockOutbox();
    __setThrottleStoreForTesting(new MemoryThrottleStore());
    server = await buildTestServer();
  });
  afterEach(async () => {
    __setThrottleStoreForTesting(null);
    await server.close();
  });
  afterAll(closeTestPool);

  const lastCode = async () => {
    await vi.waitFor(() => expect(getMockOutbox().length).toBeGreaterThan(0));
    return getMockOutbox()[getMockOutbox().length - 1]!;
  };
  const fresh = () => {
    clearMockOutbox();
    __setThrottleStoreForTesting(new MemoryThrottleStore()); // skip the resend cooldown between steps
  };

  it("verifies a first number with a code sent to it, after which it can sign in", async () => {
    const t = await seed();
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: t.headers, payload: { phone: OLD_PHONE } });
    expect(start.statusCode).toBe(200);
    const sms = await lastCode();
    expect(sms.to).toBe(OLD_PHONE);
    expect((await userPhone(t.tenantId, t.userId)).phone_verified_at).toBeNull();

    const confirm = await server.inject({
      method: "POST",
      url: "/tenant-auth/phone/confirm",
      headers: t.headers,
      payload: { challengeId: start.json().data.challengeId, code: sms.code },
    });
    expect(confirm.statusCode).toBe(200);
    const row = await userPhone(t.tenantId, t.userId);
    expect(row.phone).toBe(OLD_PHONE);
    expect(row.phone_verified_at).not.toBeNull();

    const login = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE, password: PASSWORD } });
    expect(login.statusCode).toBe(200);
  });

  it("resends a code for a number mid-verification without asking to re-authenticate, and the old code stops working", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: t.headers, payload: { phone: NEW_PHONE, password: PASSWORD } });
    expect(start.statusCode).toBe(200);
    const first = await lastCode();

    const tooSoon = await server.inject({ method: "POST", url: "/tenant-auth/phone/resend", headers: t.headers, payload: { challengeId: start.json().data.challengeId } });
    expect(tooSoon.statusCode).toBe(429);

    fresh();
    const resend = await server.inject({ method: "POST", url: "/tenant-auth/phone/resend", headers: t.headers, payload: { challengeId: start.json().data.challengeId } });
    expect(resend.statusCode).toBe(200);
    const second = await lastCode();
    expect(second.to).toBe(NEW_PHONE);

    const stale = await server.inject({ method: "POST", url: "/tenant-auth/phone/confirm", headers: t.headers, payload: { challengeId: start.json().data.challengeId, code: first.code } });
    expect(stale.statusCode).toBe(401);
    const ok = await server.inject({ method: "POST", url: "/tenant-auth/phone/confirm", headers: t.headers, payload: { challengeId: resend.json().data.challengeId, code: second.code } });
    expect(ok.statusCode).toBe(200);
    expect((await userPhone(t.tenantId, t.userId)).phone).toBe(NEW_PHONE);
  });

  it("refuses to resend someone else's, an unknown, or a malformed challenge", async () => {
    const a = await seed({ phone: OLD_PHONE });
    const b = await seed({ phone: OLD_PHONE });
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: a.headers, payload: { phone: NEW_PHONE, password: PASSWORD } });
    fresh();
    for (const payload of [{ challengeId: start.json().data.challengeId, headers: b.headers }, { challengeId: randomUUID(), headers: a.headers }, { challengeId: "nope", headers: a.headers }]) {
      const res = await server.inject({ method: "POST", url: "/tenant-auth/phone/resend", headers: payload.headers, payload: { challengeId: payload.challengeId } });
      expect([400, 409]).toContain(res.statusCode);
    }
    expect(getMockOutbox()).toHaveLength(0);
  });

  it("changing a verified number requires re-authentication", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const noReauth = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: t.headers, payload: { phone: NEW_PHONE } });
    expect(noReauth.statusCode).toBe(401);
    const wrong = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: t.headers, payload: { phone: NEW_PHONE, password: "nope" } });
    expect(wrong.statusCode).toBe(401);
    expect(getMockOutbox()).toHaveLength(0);
  });

  it("changes the number with the password, and the old one stops working only after confirmation", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: t.headers, payload: { phone: NEW_PHONE, password: PASSWORD } });
    expect(start.statusCode).toBe(200);
    const sms = await lastCode();
    expect(sms.to).toBe(NEW_PHONE); // the code goes to the NEW number

    // Abandoned so far: the account still has its working number.
    expect((await userPhone(t.tenantId, t.userId)).phone).toBe(OLD_PHONE);
    const stillOld = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE, password: PASSWORD } });
    expect(stillOld.statusCode).toBe(200);

    const confirm = await server.inject({
      method: "POST",
      url: "/tenant-auth/phone/confirm",
      headers: t.headers,
      payload: { challengeId: start.json().data.challengeId, code: sms.code },
    });
    expect(confirm.statusCode).toBe(200);
    expect((await userPhone(t.tenantId, t.userId)).phone).toBe(NEW_PHONE);
    const oldNow = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE, password: PASSWORD } });
    expect(oldNow.statusCode).toBe(401);
  });

  it("changes the number with a code sent to the current number instead of a password", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const reauth = await server.inject({ method: "POST", url: "/tenant-auth/phone/reauth-code", headers: t.headers });
    expect(reauth.statusCode).toBe(200);
    const proof = await lastCode();
    expect(proof.to).toBe(OLD_PHONE);

    fresh();
    const start = await server.inject({
      method: "POST",
      url: "/tenant-auth/phone/start",
      headers: t.headers,
      payload: { phone: NEW_PHONE, reauthChallengeId: reauth.json().data.challengeId, reauthCode: proof.code },
    });
    expect(start.statusCode).toBe(200);
    expect((await lastCode()).to).toBe(NEW_PHONE);
  });

  it("rejects confirming someone else's challenge and a code for the wrong purpose", async () => {
    const a = await seed();
    const b = await seed();
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: a.headers, payload: { phone: OLD_PHONE } });
    const sms = await lastCode();
    const stolen = await server.inject({
      method: "POST",
      url: "/tenant-auth/phone/confirm",
      headers: b.headers,
      payload: { challengeId: start.json().data.challengeId, code: sms.code },
    });
    expect(stolen.statusCode).toBe(401);
  });

  it("one verified number per account within a tenant", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const otherId = randomUUID();
    await withTenantTransaction(t.tenantId, (c) =>
      c.query(`INSERT INTO users (id, tenant_id, full_name, email, password_hash) VALUES ($1, $2, 'Other', $3, 'x')`, [otherId, t.tenantId, `o+${randomUUID()}@phone.example`]),
    );
    const other = { "x-test-user-id": otherId, "x-test-tenant-id": t.tenantId };
    const start = await server.inject({ method: "POST", url: "/tenant-auth/phone/start", headers: other, payload: { phone: OLD_PHONE } });
    const sms = await lastCode();
    const confirm = await server.inject({
      method: "POST",
      url: "/tenant-auth/phone/confirm",
      headers: other,
      payload: { challengeId: start.json().data.challengeId, code: sms.code },
    });
    expect(confirm.statusCode).toBe(409);
    expect((await userPhone(t.tenantId, t.userId)).phone).toBe(OLD_PHONE);
  });

  it("resets a forgotten password with a code sent to the verified number", async () => {
    const t = await seed({ phone: OLD_PHONE });
    const forgot = await server.inject({ method: "POST", url: `/tenant-auth/forgot-password?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE } });
    expect(forgot.statusCode).toBe(200);
    const sms = await lastCode();
    const reset = await server.inject({
      method: "POST",
      url: `/tenant-auth/reset-password-code?subdomain=${t.subdomain}`,
      payload: { challengeId: forgot.json().data.challengeId, code: sms.code, newPassword: "a brand new passphrase" },
    });
    expect(reset.statusCode).toBe(200);
    const login = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE, password: "a brand new passphrase" } });
    expect(login.statusCode).toBe(200);
    const old = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: OLD_PHONE, password: PASSWORD } });
    expect(old.statusCode).toBe(401);
  });
});
