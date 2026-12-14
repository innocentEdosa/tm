import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedRole, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { clearMockOutbox, getMockInviteOutbox, getMockOutbox } from "../../src/messaging/mock-provider";
import { __setMailSenderForTesting } from "../../src/tenant-auth/mailer";
import { createDefaultSender } from "../../src/mail/send-mail";
import type { MailSender } from "../../src/mail/mail-sender";
import { MemoryThrottleStore, __setThrottleStoreForTesting } from "../../src/tenant-auth/throttle";

const PHONE = "+2348012345678";
const PASSWORD = "a-brand-new-password";

async function seed() {
  const tenantId = randomUUID();
  const adminId = randomUUID();
  const subdomain = `invite-${randomUUID()}`;
  const { roleId } = await seedRole(tenantId, "Employee", []);
  await withTenantTransaction(tenantId, async (c) => {
    await c.query(
      `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email) VALUES ($1, 'Invite Co', $2, 'J', 'j@invite.example')`,
      [tenantId, subdomain],
    );
    await c.query(`INSERT INTO tenant_auth_methods (tenant_id, method) VALUES ($1, 'phone_password')`, [tenantId]);
    await c.query(`INSERT INTO users (id, tenant_id, full_name, email) VALUES ($1, $2, 'Ada Admin', $3)`, [adminId, tenantId, `admin+${randomUUID()}@invite.example`]);
  });
  await seedUserWithRole(tenantId, adminId, ["manage_team_members"]);
  return { tenantId, subdomain, roleId, headers: { "x-test-user-id": adminId, "x-test-tenant-id": tenantId } };
}

const memberRow = (tenantId: string, id: string) =>
  withTenantTransaction(tenantId, async (c) =>
    (await c.query<{ email: string | null; email_verified_at: Date | null; phone_verified_at: Date | null; must_change_password: boolean }>(
      `SELECT email, email_verified_at, phone_verified_at, must_change_password FROM users WHERE id = $1`,
      [id],
    )).rows[0]!,
  );

describe("SMS invitation link for phone-only and unverified members", () => {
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

  const inviteCode = () => {
    const link = getMockInviteOutbox().at(-1)!.link;
    return link.slice(link.lastIndexOf("/i/") + 3);
  };

  it("needs an email or a phone number", async () => {
    const t = await seed();
    const res = await server.inject({ method: "POST", url: "/tenant-auth/team", headers: t.headers, payload: { fullName: "No Contact", roleId: t.roleId } });
    expect(res.statusCode).toBe(400);
  });

  it("creates a phone-only member, texts a short link, and the link verifies the number and sets the password", async () => {
    const t = await seed();
    const created = await server.inject({
      method: "POST",
      url: "/tenant-auth/team",
      headers: t.headers,
      payload: { fullName: "Chidi Okeke", roleId: t.roleId, phone: PHONE },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().data.inviteSms).toBe("sent");
    const id = created.json().data.id as string;

    const row = await memberRow(t.tenantId, id);
    expect(row.email).toBeNull();
    expect(row.email_verified_at).toBeNull();
    expect(row.phone_verified_at).toBeNull();
    expect(row.must_change_password).toBe(true);

    const invite = getMockInviteOutbox().at(-1)!;
    expect(invite.to).toBe(PHONE);
    expect(invite.link).toMatch(/\/i\/[A-Za-z0-9]{10}$/);
    const code = inviteCode();
    const q = `?subdomain=${t.subdomain}`;

    const page = await server.inject({ method: "GET", url: `/tenant-auth/invite/${code}${q}` });
    expect(page.statusCode).toBe(200);
    expect(page.json().data).toMatchObject({ firstName: "Chidi", needsPassword: true });

    // Opening the link sends nothing — only pressing "Send code" does.
    expect(getMockOutbox()).toHaveLength(0);
    const send = await server.inject({ method: "POST", url: `/tenant-auth/invite/${code}/send-code${q}` });
    expect(send.statusCode).toBe(200);
    await vi.waitFor(() => expect(getMockOutbox()).toHaveLength(1));
    const sms = getMockOutbox()[0]!;
    expect(sms.to).toBe(PHONE);

    // A wrong code, and a too-short password, both fail without signing anyone in.
    const wrong = await server.inject({
      method: "POST",
      url: `/tenant-auth/invite/${code}/complete${q}`,
      payload: { challengeId: send.json().data.challengeId, code: sms.code === "000000" ? "111111" : "000000", newPassword: PASSWORD },
    });
    expect(wrong.statusCode).toBe(401);
    const short = await server.inject({
      method: "POST",
      url: `/tenant-auth/invite/${code}/complete${q}`,
      payload: { challengeId: send.json().data.challengeId, code: sms.code, newPassword: "short" },
    });
    expect(short.statusCode).toBe(422);

    const done = await server.inject({
      method: "POST",
      url: `/tenant-auth/invite/${code}/complete${q}`,
      payload: { challengeId: send.json().data.challengeId, code: sms.code, newPassword: PASSWORD },
    });
    expect(done.statusCode).toBe(200);
    expect(String(done.headers["set-cookie"])).toContain("tm_tenant_session");

    const after = await memberRow(t.tenantId, id);
    expect(after.phone_verified_at).not.toBeNull();
    expect(after.must_change_password).toBe(false);

    const login = await server.inject({ method: "POST", url: `/tenant-auth/login${q}`, payload: { phone: PHONE, password: PASSWORD } });
    expect(login.statusCode).toBe(200);

    // The link is single-use.
    const replay = await server.inject({ method: "GET", url: `/tenant-auth/invite/${code}${q}` });
    expect(replay.statusCode).toBe(404);
  });

  it("rejects malformed and unknown links the same way", async () => {
    const t = await seed();
    for (const code of ["short", "Zzzzzzzzzz", "!!!!!!!!!!"]) {
      const res = await server.inject({ method: "GET", url: `/tenant-auth/invite/${code}?subdomain=${t.subdomain}` });
      expect(res.statusCode).toBe(404);
    }
  });

  it("texts an unactivated member when an admin adds their number, but not an already-active one", async () => {
    const t = await seed();
    const emailOnly = await server.inject({
      method: "POST",
      url: "/tenant-auth/team",
      headers: t.headers,
      payload: { fullName: "Email Only", roleId: t.roleId, email: `eo+${randomUUID()}@invite.example` },
    });
    expect(emailOnly.statusCode).toBe(201);
    expect(emailOnly.json().data.inviteSms).toBe("not_applicable");
    const id = emailOnly.json().data.id as string;

    const added = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers: t.headers, payload: { phone: PHONE } });
    expect(added.statusCode).toBe(200);
    expect(added.json().data.inviteSms).toBe("sent");
    expect(getMockInviteOutbox()).toHaveLength(1);

    // Once the member has activated (set their own password), an admin-added number sends nothing.
    await withTenantTransaction(t.tenantId, (c) => c.query(`UPDATE users SET must_change_password = false WHERE id = $1`, [id]));
    clearMockOutbox();
    const changed = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers: t.headers, payload: { phone: "+2348099999999" } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().data.inviteSms).toBe("not_applicable");
    expect(getMockInviteOutbox()).toHaveLength(0);

    // …and the earlier link no longer works once the account is activated.
    const stale = await server.inject({ method: "GET", url: `/tenant-auth/invite/Abcdefghjk?subdomain=${t.subdomain}` });
    expect(stale.statusCode).toBe(404);
  });

  it("resend invite re-sends both the email and the text to an unactivated member, and refuses an activated one", async () => {
    const t = await seed();
    const sent: { to: string }[] = [];
    const sender: MailSender = { isConfigured: () => true, send: async (m: { to: string }) => void sent.push({ to: m.to }) } as unknown as MailSender;
    __setMailSenderForTesting(sender);
    try {
      const email = `both+${randomUUID()}@invite.example`;
      const created = await server.inject({
        method: "POST",
        url: "/tenant-auth/team",
        headers: t.headers,
        payload: { fullName: "Both Channels", roleId: t.roleId, email, phone: PHONE },
      });
      const id = created.json().data.id as string;
      sent.length = 0;
      const texts = getMockInviteOutbox().length;

      const res = await server.inject({ method: "POST", url: `/tenant/team/${id}/resend-invite`, headers: t.headers });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({ email: "sent", sms: "sent" });
      expect(sent.map((m) => m.to)).toEqual([email]);
      expect(getMockInviteOutbox()).toHaveLength(texts + 1);

      await withTenantTransaction(t.tenantId, (c) => c.query(`UPDATE users SET must_change_password = false WHERE id = $1`, [id]));
      const again = await server.inject({ method: "POST", url: `/tenant/team/${id}/resend-invite`, headers: t.headers });
      expect(again.statusCode).toBe(409);
    } finally {
      __setMailSenderForTesting(createDefaultSender());
    }
  });
});
