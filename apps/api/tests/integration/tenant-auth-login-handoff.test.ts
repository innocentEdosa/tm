import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { closeTestPool, withTenantTransaction } from "../helpers/pg";
import { hashPassword } from "../../src/platform-auth/password";
import { hashSessionToken } from "../../src/platform-auth/session";

describe("POST /tenant-auth/login-handoff + /exchange — root-domain login", () => {
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const subdomain = `handoff-${randomUUID()}`;
  const otherSubdomain = `handoff-other-${randomUUID()}`;
  const email = `jo+${randomUUID()}@handoff.example`;
  const password = "correct horse battery staple";

  afterAll(async () => {
    await closeTestPool();
  });

  it("seeds two tenants and a user on the first", async () => {
    const passwordHash = await hashPassword(password);
    await withTenantTransaction(tenantId, async (client) => {
      await client.query(
        `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email)
         VALUES ($1, 'Handoff Co', $2, 'Jo', 'jo@handoff.example')`,
        [tenantId, subdomain],
      );
      await client.query(
        `INSERT INTO users (tenant_id, full_name, email, password_hash) VALUES ($1, 'Jo Admin', $2, $3)`,
        [tenantId, email, passwordHash],
      );
    });
    await withTenantTransaction(otherTenantId, async (client) => {
      await client.query(
        `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email)
         VALUES ($1, 'Handoff Other Co', $2, 'Jo', 'jo@handoff-other.example')`,
        [otherTenantId, otherSubdomain],
      );
    });
  });

  it("mint never sets a cookie; exchange sets a real session cookie scoped to the resolved tenant", async () => {
    const server = await buildTestServer();
    try {
      const mint = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff?subdomain=${subdomain}`,
        payload: { email, password },
      });
      expect(mint.statusCode).toBe(200);
      expect(mint.headers["set-cookie"]).toBeUndefined();
      const token = mint.json().data.token as string;
      expect(typeof token).toBe("string");

      const exchange = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff/exchange?subdomain=${subdomain}`,
        payload: { token },
      });
      expect(exchange.statusCode).toBe(200);
      expect(exchange.headers["set-cookie"]).toMatch(/^tm_tenant_session=/);
      expect(exchange.json().data.mustChangePassword).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("a redeemed token cannot be redeemed again (single use)", async () => {
    const server = await buildTestServer();
    try {
      const mint = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff?subdomain=${subdomain}`,
        payload: { email, password },
      });
      const token = mint.json().data.token as string;

      const first = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff/exchange?subdomain=${subdomain}`,
        payload: { token },
      });
      expect(first.statusCode).toBe(200);

      const second = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff/exchange?subdomain=${subdomain}`,
        payload: { token },
      });
      expect(second.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("an expired token is rejected", async () => {
    const rawToken = randomUUID();
    await withTenantTransaction(tenantId, async (client) => {
      const userResult = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE tenant_id = $1 AND email = $2`,
        [tenantId, email],
      );
      await client.query(
        `INSERT INTO login_handoff_tokens (tenant_id, user_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() - interval '1 second')`,
        [tenantId, userResult.rows[0].id, hashSessionToken(rawToken)],
      );
    });

    const server = await buildTestServer();
    try {
      const response = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff/exchange?subdomain=${subdomain}`,
        payload: { token: rawToken },
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("a token minted for one tenant cannot be redeemed against a different tenant's subdomain", async () => {
    const server = await buildTestServer();
    try {
      const mint = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff?subdomain=${subdomain}`,
        payload: { email, password },
      });
      const token = mint.json().data.token as string;

      const crossTenantExchange = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff/exchange?subdomain=${otherSubdomain}`,
        payload: { token },
      });
      expect(crossTenantExchange.statusCode).toBe(401);
      expect(crossTenantExchange.headers["set-cookie"]).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("wrong password returns the same generic error and increments the same lockout counter as /login", async () => {
    const server = await buildTestServer();
    try {
      for (let i = 0; i < 5; i++) {
        const response = await server.inject({
          method: "POST",
          url: `/tenant-auth/login-handoff?subdomain=${subdomain}`,
          payload: { email, password: "wrong" },
        });
        expect(response.statusCode).toBe(401);
      }

      const sixthAttempt = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff?subdomain=${subdomain}`,
        payload: { email, password },
      });
      expect(sixthAttempt.statusCode).toBe(429);

      // Same lockout counter as /login — the normal per-tenant login is locked out too.
      const normalLogin = await server.inject({
        method: "POST",
        url: `/tenant-auth/login?subdomain=${subdomain}`,
        payload: { email, password },
      });
      expect(normalLogin.statusCode).toBe(429);
    } finally {
      await server.close();
    }
  });

  it("an unknown workspace returns the same generic invalid-credentials error as a bad password", async () => {
    const server = await buildTestServer();
    try {
      const response = await server.inject({
        method: "POST",
        url: `/tenant-auth/login-handoff?subdomain=no-such-workspace-${randomUUID()}`,
        payload: { email, password },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().message).toBe("Invalid email or password");
    } finally {
      await server.close();
    }
  });
});
