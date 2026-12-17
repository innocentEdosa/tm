import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { inArray } from "drizzle-orm";
import { withTenantDb, withTenantTransaction, withSuperAdminTransaction } from "./pg";
import { roles, rolePermissions, userRoles } from "../../src/db/schema/roles";
import { permissions } from "../../src/db/schema/permissions";
import { users } from "../../src/db/schema/users";
import { hashSessionToken, generateSessionToken, sessionExpiryFromNow } from "../../src/platform-auth/session";
import { SUPER_ADMIN_COOKIE_NAME } from "../../src/platform-auth/cookies";

/** Creates a real `tenants` row for `tenantId` — required before inserting `departments` (unlike
 * `roles`, `departments.tenant_id` has an FK to `tenants.id`). Department Management spec 009. */
export async function seedTenant(tenantId: string, name = "Test Tenant"): Promise<void> {
  await withTenantTransaction(tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenants (id, name, subdomain, primary_contact_name, primary_contact_email)
       VALUES ($1, $2, $3, 'Test Contact', $4)`,
      [tenantId, name, `test-${tenantId}`, `contact-${tenantId}@example.com`],
    );
  });
}

/** Creates a real `users` row with the given `userId` — needed by any route/fixture combination
 * that writes a FK referencing `users.id` (e.g. `created_by_user_id`), since `seedUserWithRole`
 * below only creates a `roles`/`user_roles` row, not a real `users` row (mirrors the inline
 * `db.insert(users).values(...)` pattern already used ad hoc across several test files, e.g.
 * granular-permissions.test.ts). */
export async function seedUser(
  tenantId: string,
  userId: string,
  overrides: { fullName?: string; email?: string } = {},
): Promise<void> {
  await withTenantDb(tenantId, async (db) => {
    await db.insert(users).values({
      id: userId,
      tenantId,
      fullName: overrides.fullName ?? "Test User",
      email: overrides.email ?? `test-user-${userId}@example.com`,
    });
  });
}

/** Creates a tenant-scoped role with the given permission keys and assigns it to `userId`. */
export async function seedUserWithRole(
  tenantId: string,
  userId: string,
  permissionKeys: string[],
): Promise<{ roleId: string }> {
  return withTenantDb(tenantId, async (db) => {
    const [role] = await db
      .insert(roles)
      .values({ tenantId, name: `Test Role ${randomUUID()}` })
      .returning({ id: roles.id });

    if (permissionKeys.length > 0) {
      const perms = await db
        .select({ id: permissions.id })
        .from(permissions)
        .where(inArray(permissions.key, permissionKeys));
      await db.insert(rolePermissions).values(
        perms.map((p) => ({ roleId: role.id, permissionId: p.id })),
      );
    }

    await db.insert(userRoles).values({ tenantId, userId, roleId: role.id });

    return { roleId: role.id };
  });
}

/** Creates a tenant-scoped role with the given permission keys, not assigned to anyone. */
export async function seedRole(
  tenantId: string,
  name: string,
  permissionKeys: string[] = [],
): Promise<{ roleId: string }> {
  return withTenantDb(tenantId, async (db) => {
    const [role] = await db.insert(roles).values({ tenantId, name }).returning({ id: roles.id });

    if (permissionKeys.length > 0) {
      const perms = await db
        .select({ id: permissions.id })
        .from(permissions)
        .where(inArray(permissions.key, permissionKeys));
      await db.insert(rolePermissions).values(
        perms.map((p) => ({ roleId: role.id, permissionId: p.id })),
      );
    }

    return { roleId: role.id };
  });
}

/** Assigns an existing role to a user within a tenant. */
export async function assignRole(tenantId: string, userId: string, roleId: string): Promise<void> {
  await withTenantDb(tenantId, async (db) => {
    await db.insert(userRoles).values({ tenantId, userId, roleId });
  });
}

/**
 * Inserts a global (`tenant_id IS NULL`) `form_fields` row via a Super Admin RLS context
 * (data-model.md `super_admin_full_access`). Unlike every other fixture here, a global row is NOT
 * tenant-isolated — it's visible to every tenant, including every other test's — so callers MUST
 * delete it via the returned `cleanup()` (e.g. in a `finally` block) once the test is done, or it
 * permanently pollutes every tenant's merged field list from then on (discovered the hard way:
 * custom-fields-render-merge-order.test.ts).
 */
export async function seedGlobalField(
  formKey: string,
  overrides: { fieldKey?: string; label?: string; displayOrder?: number } = {},
): Promise<{ id: string; cleanup: () => Promise<void> }> {
  const fieldKey = overrides.fieldKey ?? `global_${randomUUID().slice(0, 8)}`;
  const label = overrides.label ?? "Global Field";
  const displayOrder = overrides.displayOrder ?? 0;

  const { rows } = await withSuperAdminTransaction(async (client) =>
    client.query<{ id: string }>(
      `INSERT INTO form_fields (form_definition_id, tenant_id, field_key, label, field_type, display_order, created_by)
       SELECT id, NULL, $2, $3, 'text', $4, 'super_admin' FROM form_definitions WHERE key = $1
       RETURNING id`,
      [formKey, fieldKey, label, displayOrder],
    ),
  );
  const id = rows[0].id;

  return {
    id,
    cleanup: async () => {
      await withSuperAdminTransaction(async (client) => {
        await client.query(`DELETE FROM form_fields WHERE id = $1`, [id]);
      });
    },
  };
}

/**
 * Creates a real `super_admins` row and a valid, non-expired `super_admin_sessions` row for it
 * directly (bypassing the login endpoint, matching the pattern already used to seed tenant-scoped
 * fixtures), returning a ready-to-use `Cookie` header value for `requireSuperAdminSession`-guarded
 * routes (Super Admin Authentication spec). Opens and closes its own short-lived connection as the
 * migration/owner role — `tm_app` has no `INSERT` grant on `super_admins` by design (research.md
 * §7), so this cannot go through `withTenantDb`/`getTestPool()` like the tenant-scoped helpers
 * above.
 */
export async function seedSuperAdminSession(): Promise<{ cookieHeader: string; superAdminId: string }> {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const email = `test-super-admin-${randomUUID()}@example.com`;
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'irrelevant', 'Test Super Admin')
       RETURNING id`,
      [email],
    );
    const superAdminId = inserted.rows[0].id;

    const token = generateSessionToken();
    await pool.query(
      `INSERT INTO super_admin_sessions (super_admin_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [superAdminId, hashSessionToken(token), sessionExpiryFromNow()],
    );

    return { cookieHeader: `${SUPER_ADMIN_COOKIE_NAME}=${token}`, superAdminId };
  } finally {
    await pool.end();
  }
}
