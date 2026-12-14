import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { hashPassword } from "../../src/platform-auth/password";
import { __setMailSenderForTesting } from "../../src/tenant-auth/mailer";
import { clearMockOutbox, getMockOutbox } from "../../src/messaging/mock-provider";
import { __resetMessagingProvidersForTesting, __setMessagingProviderForTesting } from "../../src/messaging/registry";
import { MemoryThrottleStore, __setThrottleStoreForTesting, type ThrottleStore } from "../../src/tenant-auth/throttle";
import type { MailMessage } from "../../src/mail/mail-sender";

const PASSWORD = "correct horse battery staple";
const PHONE = "+2348012345678";

interface Seeded {
  tenantId: string;
  subdomain: string;
  userId: string;
  email: string;
}

async function seedTenant(
  methods: { method: string; channel?: string }[],
  user: { phone?: string; phoneVerified?: boolean; mustChangePassword?: boolean; archived?: boolean } = {},
): Promise<Seeded> {
  const tenantId = randomUUID();
  const subdomain = `code-${randomUUID()}`;
  const email = `ada+${randomUUID()}@code-login.example`;
  const userId = randomUUID();
  const passwordHash = await hashPassword(PASSWORD);
  await withTenantTransaction(tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email)
       VALUES ($1, 'Code Login Co', $2, 'Ada', 'ada@code-login.example')`,
      [tenantId, subdomain],
    );
    for (const m of methods) {
      await client.query(`INSERT INTO tenant_auth_methods (tenant_id, method, channel) VALUES ($1, $2, $3)`, [tenantId, m.method, m.channel ?? null]);
    }
    await client.query(
      `INSERT INTO users (id, tenant_id, full_name, email, password_hash, must_change_password, phone, phone_verified_at, archived_at)
       VALUES ($1, $2, 'Ada Admin', $3, $4, $5, $6, $7, $8)`,
      [
        userId,
        tenantId,
        email,
        passwordHash,
        user.mustChangePassword ?? false,
        user.phone ?? null,
        user.phone && user.phoneVerified !== false ? new Date() : null,
        user.archived ? new Date() : null,
      ],
    );
  });
  return { tenantId, subdomain, userId, email };
}

describe("verification-code sign-in", () => {
  let server: FastifyInstance;
  const sentMail: MailMessage[] = [];

  beforeEach(async () => {
    sentMail.length = 0;
    clearMockOutbox();
    __setThrottleStoreForTesting(new MemoryThrottleStore());
    __setMailSenderForTesting({
      isConfigured: () => true,
      send: async (m) => {
        sentMail.push(m);
      },
    });
    server = await buildTestServer();
  });

  afterEach(async () => {
    __resetMessagingProvidersForTesting();
    __setThrottleStoreForTesting(null);
    await server.close();
  });

  afterAll(async () => {
    await closeTestPool();
  });

  const send = (subdomain: string, identifierType: string, identifier: string) =>
    server.inject({ method: "POST", url: `/tenant-auth/login-code/send?subdomain=${subdomain}`, payload: { identifierType, identifier } });
  const verify = (subdomain: string, challengeId: string, code: string, path = "verify") =>
    server.inject({ method: "POST", url: `/tenant-auth/login-code/${path}?subdomain=${subdomain}`, payload: { challengeId, code } });
  const lastSms = async () => {
    await vi.waitFor(() => expect(getMockOutbox().length).toBeGreaterThan(0));
    return getMockOutbox()[getMockOutbox().length - 1]!;
  };
  const lastEmailCode = async () => {
    await vi.waitFor(() => expect(sentMail.length).toBeGreaterThan(0));
    return /\b(\d{6})\b/.exec(sentMail[sentMail.length - 1]!.text)![1]!;
  };

  it("signs in with an SMS code, sets the session cookie, and the code is single-use", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const sent = await send(t.subdomain, "phone", PHONE);
    expect(sent.statusCode).toBe(200);
    expect(sent.json().data).toMatchObject({ channel: "sms", destination: "+234•••••678", expiresInSeconds: 300 });
    const sms = await lastSms();
    expect(sms.to).toBe(PHONE);
    expect(sms.code).toMatch(/^\d{6}$/);
    // The plaintext code is never in the API response.
    expect(sent.body).not.toContain(sms.code);

    const { challengeId } = sent.json().data;
    const ok = await verify(t.subdomain, challengeId, sms.code);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["set-cookie"]).toMatch(/^tm_tenant_session=/);

    const replay = await verify(t.subdomain, challengeId, sms.code);
    expect(replay.statusCode).toBe(401);
  });

  it("signs in with an emailed code to the same account", async () => {
    const t = await seedTenant([{ method: "email_code" }]);
    const sent = await send(t.subdomain, "email", t.email.toUpperCase());
    expect(sent.statusCode).toBe(200);
    const code = await lastEmailCode();
    const ok = await verify(t.subdomain, sent.json().data.challengeId, code);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.id).toBe(t.userId);
  });

  it("returns the identical response shape for an unknown account and sends nothing", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const known = await send(t.subdomain, "phone", PHONE);
    const unknown = await send(t.subdomain, "phone", "+2348099999999");
    expect(unknown.statusCode).toBe(known.statusCode);
    expect(Object.keys(unknown.json().data).sort()).toEqual(Object.keys(known.json().data).sort());
    await vi.waitFor(() => expect(getMockOutbox()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(getMockOutbox()).toHaveLength(1); // only the real account got a message
    const bogus = await verify(t.subdomain, unknown.json().data.challengeId, "123456");
    expect(bogus.statusCode).toBe(401);
  });

  it("never signs in via a phone number that isn't verified", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }, { method: "phone_password" }], { phone: PHONE, phoneVerified: false });
    const sent = await send(t.subdomain, "phone", PHONE);
    expect(sent.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(getMockOutbox()).toHaveLength(0);
    const pw = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: PHONE, password: PASSWORD } });
    expect(pw.statusCode).toBe(401);
  });

  it("does not send to archived accounts", async () => {
    const t = await seedTenant([{ method: "email_code" }], { archived: true });
    expect((await send(t.subdomain, "email", t.email)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(sentMail).toHaveLength(0);
  });

  it("rejects a wrong code, and locks the challenge after the attempt limit even for the right code", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const sent = await send(t.subdomain, "phone", PHONE);
    const sms = await lastSms();
    const wrong = sms.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect((await verify(t.subdomain, sent.json().data.challengeId, wrong)).statusCode).toBe(401);
    }
    expect((await verify(t.subdomain, sent.json().data.challengeId, sms.code)).statusCode).toBe(401);
  });

  it("rejects an expired code", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const sent = await send(t.subdomain, "phone", PHONE);
    const sms = await lastSms();
    await withTenantTransaction(t.tenantId, (c) => c.query(`UPDATE login_codes SET expires_at = now() - interval '1 second' WHERE tenant_id = $1`, [t.tenantId]));
    expect((await verify(t.subdomain, sent.json().data.challengeId, sms.code)).statusCode).toBe(401);
  });

  it("a newer code invalidates the previous one", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const first = await send(t.subdomain, "phone", PHONE);
    const firstCode = (await lastSms()).code;
    __setThrottleStoreForTesting(new MemoryThrottleStore()); // skip the 60s resend cooldown
    clearMockOutbox();
    const second = await send(t.subdomain, "phone", PHONE);
    const secondCode = (await lastSms()).code;
    expect((await verify(t.subdomain, first.json().data.challengeId, firstCode)).statusCode).toBe(401);
    expect((await verify(t.subdomain, second.json().data.challengeId, secondCode)).statusCode).toBe(200);
  });

  it("enforces the resend cooldown", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    expect((await send(t.subdomain, "phone", PHONE)).statusCode).toBe(200);
    const again = await send(t.subdomain, "phone", PHONE);
    expect(again.statusCode).toBe(429);
    expect(again.json().retryAfterSeconds).toBeGreaterThan(0);
  });

  it("a code issued in one tenant cannot be used in another", async () => {
    const a = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const b = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const sent = await send(a.subdomain, "phone", PHONE);
    const sms = await lastSms();
    expect((await verify(b.subdomain, sent.json().data.challengeId, sms.code)).statusCode).toBe(401);
    expect((await verify(a.subdomain, sent.json().data.challengeId, sms.code)).statusCode).toBe(200);
  });

  it("a login code cannot be redeemed for a different purpose, and vice versa", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }, { method: "phone_password" }], { phone: PHONE });
    const sent = await send(t.subdomain, "phone", PHONE);
    const sms = await lastSms();
    const wrongPurpose = await server.inject({
      method: "POST",
      url: `/tenant-auth/reset-password-code?subdomain=${t.subdomain}`,
      payload: { challengeId: sent.json().data.challengeId, code: sms.code, newPassword: "a brand new password" },
    });
    expect(wrongPurpose.statusCode).toBe(401);
  });

  it("rejects a disabled method at the API, not just in the UI", async () => {
    const t = await seedTenant([{ method: "email_password" }], { phone: PHONE });
    expect((await send(t.subdomain, "phone", PHONE)).statusCode).toBe(403);
    expect((await send(t.subdomain, "email", t.email)).statusCode).toBe(403);
    const phonePw = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: PHONE, password: PASSWORD } });
    expect(phonePw.statusCode).toBe(403);
  });

  it("refuses to un-enable a method between send and verify", async () => {
    const t = await seedTenant([{ method: "email_code" }, { method: "email_password" }]);
    const sent = await send(t.subdomain, "email", t.email);
    const code = await lastEmailCode();
    await withTenantTransaction(t.tenantId, (c) => c.query(`DELETE FROM tenant_auth_methods WHERE tenant_id = $1 AND method = 'email_code'`, [t.tenantId]));
    expect((await verify(t.subdomain, sent.json().data.challengeId, code)).statusCode).toBe(403);
  });

  it("returns 503 — never a fake success — when the SMS channel has no working provider", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    __setMessagingProviderForTesting("sms", null);
    const res = await send(t.subdomain, "phone", PHONE);
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("delivery_unavailable");
  });

  it("fails closed with 503 when the rate-limit store is down, while password login still works", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }, { method: "email_password" }], { phone: PHONE });
    const down: ThrottleStore = {
      incr: async () => { throw new (await import("../../src/tenant-auth/throttle")).ThrottleUnavailableError(); },
      setIfAbsent: async () => { throw new (await import("../../src/tenant-auth/throttle")).ThrottleUnavailableError(); },
      ttl: async () => 0,
    };
    __setThrottleStoreForTesting(down);
    expect((await send(t.subdomain, "phone", PHONE)).statusCode).toBe(503);
    await new Promise((r) => setTimeout(r, 50));
    expect(getMockOutbox()).toHaveLength(0);
    const login = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { email: t.email, password: PASSWORD } });
    expect(login.statusCode).toBe(200);
  });

  it("works through the root-domain handoff", async () => {
    const t = await seedTenant([{ method: "phone_code", channel: "sms" }], { phone: PHONE });
    const sent = await send(t.subdomain, "phone", PHONE);
    const sms = await lastSms();
    const res = await verify(t.subdomain, sent.json().data.challengeId, sms.code, "verify-handoff");
    expect(res.statusCode).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const exchange = await server.inject({
      method: "POST",
      url: `/tenant-auth/login-handoff/exchange?subdomain=${t.subdomain}`,
      payload: { token: res.json().data.token },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.headers["set-cookie"]).toMatch(/^tm_tenant_session=/);
  });

  it("clears must_change_password for a code-only tenant, but keeps it when a password method is also offered", async () => {
    const codeOnly = await seedTenant([{ method: "email_code" }], { mustChangePassword: true });
    const s1 = await send(codeOnly.subdomain, "email", codeOnly.email);
    const r1 = await verify(codeOnly.subdomain, s1.json().data.challengeId, await lastEmailCode());
    expect(r1.json().data.mustChangePassword).toBe(false);

    sentMail.length = 0;
    const both = await seedTenant([{ method: "email_code" }, { method: "email_password" }], { mustChangePassword: true });
    const s2 = await send(both.subdomain, "email", both.email);
    const r2 = await verify(both.subdomain, s2.json().data.challengeId, await lastEmailCode());
    expect(r2.json().data.mustChangePassword).toBe(true);
  });

  it("signs in with phone + password and writes audit events without storing codes or full identifiers", async () => {
    const t = await seedTenant([{ method: "phone_password" }, { method: "phone_code", channel: "sms" }], { phone: PHONE });
    const ok = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: PHONE, password: PASSWORD } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.id).toBe(t.userId);
    const bad = await server.inject({ method: "POST", url: `/tenant-auth/login?subdomain=${t.subdomain}`, payload: { phone: PHONE, password: "nope" } });
    expect(bad.statusCode).toBe(401);
    await send(t.subdomain, "phone", PHONE);
    const sms = await lastSms();

    const rows = await withTenantTransaction(t.tenantId, async (c) =>
      (await c.query<{ event: string; identifier_masked: string | null; detail: string | null }>(`SELECT event, identifier_masked, detail FROM auth_events WHERE tenant_id = $1`, [t.tenantId])).rows,
    );
    expect(rows.map((r) => r.event)).toEqual(expect.arrayContaining(["login_success", "login_failed", "code_sent"]));
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(PHONE);
    expect(dump).not.toContain(sms.code);
    const stored = await withTenantTransaction(t.tenantId, async (c) => (await c.query(`SELECT code_hash FROM login_codes WHERE tenant_id = $1`, [t.tenantId])).rows);
    expect(JSON.stringify(stored)).not.toContain(sms.code);
  });
});

describe("authentication settings — phone & code methods", () => {
  let server: FastifyInstance;
  beforeEach(async () => {
    server = await buildTestServer();
  });
  afterEach(async () => {
    __resetMessagingProvidersForTesting();
    await server.close();
  });

  async function admin() {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    await seedUserWithRole(tenantId, adminId, ["manage_authentication_settings"]);
    await withTenantTransaction(tenantId, async (client) => {
      await client.query(
        `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email)
         VALUES ($1, 'Settings Co', $2, 'Jo', 'jo@settings.example')`,
        [tenantId, `settings-${randomUUID()}`],
      );
      await client.query(`INSERT INTO tenant_auth_methods (tenant_id, method) VALUES ($1, 'email_password')`, [tenantId]);
    });
    return { "x-test-user-id": adminId, "x-test-tenant-id": tenantId };
  }
  const put = (headers: Record<string, string>, payload: unknown) =>
    server.inject({ method: "PUT", url: "/tenant-auth/settings/methods", headers, payload: payload as object });

  it("saves any combination and remembers the phone-code channel", async () => {
    const headers = await admin();
    const res = await put(headers, { methods: ["email_password", "email_code", "phone_password", "phone_code"], phoneCodeChannel: "sms" });
    expect(res.statusCode).toBe(200);
    const got = await server.inject({ method: "GET", url: "/tenant-auth/settings/methods", headers });
    expect(got.json().data.methods.sort()).toEqual(["email_code", "email_password", "phone_code", "phone_password"]);
    expect(got.json().data.phoneCodeChannel).toBe("sms");
    // WhatsApp is hidden (not even listed) until WHATSAPP_ENABLED=true.
    expect(got.json().data.channels.map((c: { channel: string }) => c.channel)).toEqual(["sms"]);
  });

  it("refuses phone codes when the chosen channel can't deliver", async () => {
    const headers = await admin();
    __setMessagingProviderForTesting("sms", null);
    const res = await put(headers, { methods: ["email_password", "phone_code"], phoneCodeChannel: "sms" });
    expect(res.statusCode).toBe(409);
  });

  it("refuses WhatsApp while it is hidden", async () => {
    const headers = await admin();
    const res = await put(headers, { methods: ["email_password", "phone_code"], phoneCodeChannel: "whatsapp" });
    expect(res.statusCode).toBe(409);
  });

  it("refuses a configuration with no usable method (third-party only)", async () => {
    const headers = await admin();
    expect((await put(headers, { methods: ["microsoft"] })).statusCode).toBe(409);
    expect((await put(headers, { methods: [] })).statusCode).toBe(409);
  });

  it("existing tenants keep working with only email_password and the new methods off", async () => {
    const headers = await admin();
    const got = await server.inject({ method: "GET", url: "/tenant-auth/settings/methods", headers });
    expect(got.json().data.methods).toEqual(["email_password"]);
  });
});
