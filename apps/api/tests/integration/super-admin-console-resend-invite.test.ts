import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedSuperAdminSession } from "../helpers/fixtures";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { clearMockOutbox, getMockInviteOutbox } from "../../src/messaging/mock-provider";
import { __setMailSenderForTesting } from "../../src/tenant-auth/mailer";
import type { MailSender } from "../../src/mail/mail-sender";

const PHONE = "+2348012345678";

describe("Super Admin resends a tenant member's invitation", () => {
  afterEach(() => __setMailSenderForTesting(null as unknown as MailSender));
  beforeEach(() => clearMockOutbox());
  afterAll(closeTestPool);

  it("re-sends the email and text to an unactivated member, refuses an activated one, and 404s for another tenant", async () => {
    const tenantId = randomUUID();
    const memberId = randomUUID();
    const email = `member+${randomUUID()}@invite.example`;
    await withTenantTransaction(tenantId, async (c) => {
      await c.query(
        `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email) VALUES ($1, 'Resend Co', $2, 'J', 'j@invite.example')`,
        [tenantId, `resend-${randomUUID()}`],
      );
      await c.query(`INSERT INTO tenant_auth_methods (tenant_id, method) VALUES ($1, 'phone_password')`, [tenantId]);
      await c.query(
        `INSERT INTO users (id, tenant_id, full_name, email, phone, must_change_password) VALUES ($1, $2, 'Pending Person', $3, $4, true)`,
        [memberId, tenantId, email, PHONE],
      );
    });

    const sent: string[] = [];
    __setMailSenderForTesting({ isConfigured: () => true, send: async (m: { to: string }) => void sent.push(m.to) } as unknown as MailSender);

    const { cookieHeader } = await seedSuperAdminSession();
    const server = await buildTestServer();
    try {
      const url = `/tenants/${tenantId}/members/${memberId}/resend-invite`;

      const noSession = await server.inject({ method: "POST", url });
      expect(noSession.statusCode).toBe(401);

      const ok = await server.inject({ method: "POST", url, headers: { cookie: cookieHeader } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data).toEqual({ email: "sent", sms: "sent" });
      expect(sent).toEqual([email]);
      expect(getMockInviteOutbox()).toHaveLength(1);

      const otherTenant = await server.inject({ method: "POST", url: `/tenants/${randomUUID()}/members/${memberId}/resend-invite`, headers: { cookie: cookieHeader } });
      expect(otherTenant.statusCode).toBe(404);

      await withTenantTransaction(tenantId, (c) => c.query(`UPDATE users SET must_change_password = false WHERE id = $1`, [memberId]));
      const again = await server.inject({ method: "POST", url, headers: { cookie: cookieHeader } });
      expect(again.statusCode).toBe(409);
    } finally {
      await server.close();
    }
  });
});
