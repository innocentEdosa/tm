import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { __setMailSenderForTesting } from "../../src/tenant-auth/mailer";
import { createDefaultSender } from "../../src/mail/send-mail";
import { MemoryThrottleStore, __setThrottleStoreForTesting } from "../../src/tenant-auth/throttle";
import { listUsersWithPermission } from "../../src/permissions/require-permission";
import { seedUserWithRole } from "../helpers/fixtures";
import { withTenantDb } from "../helpers/pg";

interface Sent { to: string; text: string }

async function seed(opts: { email: string | null; verified?: boolean; phone?: string }) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  await withTenantTransaction(tenantId, async (c) => {
    await c.query(
      `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email) VALUES ($1, 'Mail Co', $2, 'M', 'm@mail.example')`,
      [tenantId, `mail-${randomUUID()}`],
    );
    await c.query(
      `INSERT INTO users (id, tenant_id, full_name, email, email_verified_at, phone) VALUES ($1, $2, 'Pat', $3, $4, $5)`,
      [userId, tenantId, opts.email, opts.email && opts.verified ? new Date() : null, opts.phone ?? null],
    );
  });
  return { tenantId, userId, headers: { "x-test-user-id": userId, "x-test-tenant-id": tenantId } };
}

const row = (tenantId: string, userId: string) =>
  withTenantTransaction(tenantId, async (c) =>
    (await c.query<{ email: string | null; email_verified_at: Date | null }>(`SELECT email, email_verified_at FROM users WHERE id = $1`, [userId])).rows[0]!,
  );

describe("email verification", () => {
  let server: FastifyInstance;
  let sent: Sent[];
  beforeEach(async () => {
    sent = [];
    __setMailSenderForTesting({ isConfigured: () => true, send: async (m) => void sent.push({ to: m.to, text: m.text ?? "" }) });
    __setThrottleStoreForTesting(new MemoryThrottleStore());
    server = await buildTestServer();
  });
  afterEach(async () => {
    __setMailSenderForTesting(createDefaultSender());
    __setThrottleStoreForTesting(null);
    await server.close();
  });
  afterAll(closeTestPool);

  const codeFromMail = async () => {
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
    return /\b(\d{6})\b/.exec(sent[sent.length - 1]!.text)![1]!;
  };

  it("verifies an existing unverified address with a code emailed to it", async () => {
    const t = await seed({ email: `a+${randomUUID()}@mail.example`, verified: false });
    const start = await server.inject({ method: "POST", url: "/tenant-auth/email/start", headers: t.headers, payload: {} });
    expect(start.statusCode).toBe(200);
    expect((await row(t.tenantId, t.userId)).email_verified_at).toBeNull();
    const code = await codeFromMail();

    const bad = await server.inject({ method: "POST", url: "/tenant-auth/email/confirm", headers: t.headers, payload: { challengeId: start.json().data.challengeId, code: code === "000000" ? "111111" : "000000" } });
    expect(bad.statusCode).toBe(401);
    const ok = await server.inject({ method: "POST", url: "/tenant-auth/email/confirm", headers: t.headers, payload: { challengeId: start.json().data.challengeId, code } });
    expect(ok.statusCode).toBe(200);
    expect((await row(t.tenantId, t.userId)).email_verified_at).not.toBeNull();

    const again = await server.inject({ method: "POST", url: "/tenant-auth/email/start", headers: t.headers, payload: {} });
    expect(again.statusCode).toBe(409);
  });

  it("lets a phone-only member add an email, which only replaces nothing until confirmed", async () => {
    const t = await seed({ email: null, phone: "+2348012345678" });
    const newEmail = `new+${randomUUID()}@mail.example`;
    const start = await server.inject({ method: "POST", url: "/tenant-auth/email/start", headers: t.headers, payload: { email: newEmail } });
    expect(start.statusCode).toBe(200);
    expect((await row(t.tenantId, t.userId)).email).toBeNull();
    await vi.waitFor(() => expect(sent[0]?.to).toBe(newEmail));

    const code = await codeFromMail();
    const ok = await server.inject({ method: "POST", url: "/tenant-auth/email/confirm", headers: t.headers, payload: { challengeId: start.json().data.challengeId, code } });
    expect(ok.statusCode).toBe(200);
    const after = await row(t.tenantId, t.userId);
    expect(after.email).toBe(newEmail);
    expect(after.email_verified_at).not.toBeNull();

    const me = await server.inject({ method: "GET", url: "/tenant-auth/me", headers: t.headers });
    expect(me.json().data).toMatchObject({ email: newEmail, emailVerified: true });
  });

  it("rejects a malformed address and one already used by someone else", async () => {
    const taken = `taken+${randomUUID()}@mail.example`;
    const t = await seed({ email: null, phone: "+2348012345679" });
    await withTenantTransaction(t.tenantId, (c) => c.query(`INSERT INTO users (tenant_id, full_name, email) VALUES ($1, 'Other', $2)`, [t.tenantId, taken]));
    expect((await server.inject({ method: "POST", url: "/tenant-auth/email/start", headers: t.headers, payload: { email: "nope" } })).statusCode).toBe(400);
    expect((await server.inject({ method: "POST", url: "/tenant-auth/email/start", headers: t.headers, payload: { email: taken } })).statusCode).toBe(409);
  });

  it("only returns a verified email from the notification recipient list", async () => {
    const t = await seed({ email: `v+${randomUUID()}@mail.example`, verified: true });
    await seedUserWithRole(t.tenantId, t.userId, ["course.manage"]);
    const unverifiedId = randomUUID();
    await withTenantTransaction(t.tenantId, (c) =>
      c.query(`INSERT INTO users (id, tenant_id, full_name, email, email_verified_at) VALUES ($1, $2, 'Unv', $3, NULL)`, [unverifiedId, t.tenantId, `u+${randomUUID()}@mail.example`]),
    );
    await seedUserWithRole(t.tenantId, unverifiedId, ["course.manage"]);
    const list = await withTenantDb(t.tenantId, (db) => listUsersWithPermission(db, "course.manage"));
    expect(list.find((u) => u.id === t.userId)?.email).toMatch(/^v\+/);
    expect(list.find((u) => u.id === unverifiedId)?.email).toBeNull();
  });
});
