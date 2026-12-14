import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestServer } from "../helpers/test-server";
import { seedRole, seedTenant, seedUserWithRole } from "../helpers/fixtures";
import { closeTestPool, withTenantDb, withTenantTransaction } from "../helpers/pg";
import { users } from "../../src/db/schema/users";

describe("team members — optional sign-in phone number", () => {
  afterAll(async () => {
    await closeTestPool();
  });

  async function setup() {
    const tenantId = randomUUID();
    await seedTenant(tenantId);
    const adminId = randomUUID();
    // A real `users` row for the caller: the create route records them as `invited_by` (FK → users.id).
    await withTenantDb(tenantId, async (db) => {
      await db.insert(users).values({ id: adminId, tenantId, fullName: "Team Admin", email: `admin-${randomUUID()}@team-phone.example` });
    });
    await seedUserWithRole(tenantId, adminId, ["manage_team_members"]);
    const { roleId } = await seedRole(tenantId, `Learner ${randomUUID()}`);
    return { tenantId, roleId, headers: { "x-test-user-id": adminId, "x-test-tenant-id": tenantId } };
  }
  const row = (tenantId: string, email: string) =>
    withTenantTransaction(tenantId, async (c) => (await c.query<{ id: string; phone: string | null; phone_verified_at: Date | null }>(`SELECT id, phone, phone_verified_at FROM users WHERE email = $1`, [email])).rows[0]!);

  it("stores a normalized phone UNVERIFIED when an admin adds a member (email stays required)", async () => {
    const { tenantId, roleId, headers } = await setup();
    const server = await buildTestServer();
    try {
      const email = `new-${randomUUID()}@team-phone.example`;
      const res = await server.inject({
        method: "POST",
        url: "/tenant-auth/team",
        headers,
        payload: { fullName: "New Hire", email, roleId, phone: "+234 801 234 5678" },
      });
      expect(res.statusCode).toBe(201);
      const saved = await row(tenantId, email);
      expect(saved.phone).toBe("+2348012345678");
      expect(saved.phone_verified_at).toBeNull(); // never auto-linked for sign-in

      // A phone number alone is enough (phone-only staff) — but one of the two is required.
      const phoneOnly = await server.inject({
        method: "POST",
        url: "/tenant-auth/team",
        headers,
        payload: { fullName: "Phone Only", roleId, phone: "+2348012345679" },
      });
      expect(phoneOnly.statusCode).toBe(201);
      const neither = await server.inject({ method: "POST", url: "/tenant-auth/team", headers, payload: { fullName: "No Contact", roleId } });
      expect(neither.statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("rejects a phone without a country code", async () => {
    const { roleId, headers } = await setup();
    const server = await buildTestServer();
    try {
      const res = await server.inject({
        method: "POST",
        url: "/tenant-auth/team",
        headers,
        payload: { fullName: "Bad Phone", email: `bad-${randomUUID()}@team-phone.example`, roleId, phone: "08012345678" },
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await server.close();
    }
  });

  it("an admin can set an unverified number but can never replace a VERIFIED one", async () => {
    const { tenantId, roleId, headers } = await setup();
    const server = await buildTestServer();
    try {
      const email = `edit-${randomUUID()}@team-phone.example`;
      await server.inject({ method: "POST", url: "/tenant-auth/team", headers, payload: { fullName: "Edit Me", email, roleId } });
      const { id } = await row(tenantId, email);

      const set = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers, payload: { phone: "+2348012345678" } });
      expect(set.statusCode).toBe(200);
      expect((await row(tenantId, email)).phone).toBe("+2348012345678");

      await withTenantTransaction(tenantId, (c) => c.query(`UPDATE users SET phone_verified_at = now() WHERE id = $1`, [id]));
      const replace = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers, payload: { phone: "+2348099999999" } });
      expect(replace.statusCode).toBe(409);
      const clear = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers, payload: { phone: null } });
      expect(clear.statusCode).toBe(409);
      const same = await server.inject({ method: "PATCH", url: `/tenant/team/${id}`, headers, payload: { phone: "+2348012345678" } });
      expect(same.statusCode).toBe(200);
      const after = await row(tenantId, email);
      expect(after.phone).toBe("+2348012345678");
      expect(after.phone_verified_at).not.toBeNull();
    } finally {
      await server.close();
    }
  });
});
