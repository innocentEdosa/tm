import type { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { tenants } from "../db/schema/tenants";
import { users } from "../db/schema/users";
import { userRoles } from "../db/schema/roles";
import { seedDefaultRolesForTenant } from "../permissions/seed-default-roles";

/**
 * The Platform workspace: one hidden tenant that owns every marketplace course. Super Admins author in it
 * through the ordinary tenant course routes (mounted under `/platform-workspace`, see workspace-routes.ts),
 * so isolation between real tenants is untouched — the workspace is simply one more tenant behind the same
 * row-level security. It is never a customer: its subdomain is reserved (tenant-routing/reserved-subdomains.ts)
 * and every tenant list/lookup excludes it.
 */
export const WORKSPACE_SUBDOMAIN = "platform-workspace";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const ACTOR_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedWorkspace: { tenantId: string; adminRoleId: string } | null = null;
const actorCache = new Map<string, { userId: string; expiresAt: number }>();

export function __resetPlatformWorkspaceCacheForTesting(): void {
  cachedWorkspace = null;
  actorCache.clear();
}

function pgErrorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : undefined;
}

async function readWorkspace(pool: Pool): Promise<{ tenantId: string; adminRoleId: string | null } | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Same defensive pin as super-admin-context.ts / resolve-tenant.ts (a pooled backend may carry a stale '' GUC).
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [NIL_UUID]);
    await client.query("SELECT set_config('app.is_super_admin', 'true', true)");
    const found = await client.query<{ id: string }>("SELECT id FROM tenants WHERE is_platform_workspace");
    const tenantId = found.rows[0]?.id;
    if (!tenantId) {
      await client.query("COMMIT");
      return null;
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const role = await client.query<{ id: string }>(
      `SELECT r.id FROM roles r JOIN role_templates t ON t.id = r.source_template_id
       WHERE r.tenant_id = $1 AND t.key = 'hr_admin'`,
      [tenantId],
    );
    await client.query("COMMIT");
    return { tenantId, adminRoleId: role.rows[0]?.id ?? null };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function seedWorkspaceRoles(pool: Pool, tenantId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await seedDefaultRolesForTenant(drizzle(client), tenantId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Idempotently creates the workspace tenant and its default roles; returns its id and admin role id. */
export async function ensurePlatformWorkspace(pool: Pool): Promise<{ tenantId: string; adminRoleId: string }> {
  if (cachedWorkspace) return cachedWorkspace;
  const existing = await readWorkspace(pool);
  if (existing?.adminRoleId) return (cachedWorkspace = { tenantId: existing.tenantId, adminRoleId: existing.adminRoleId });
  // Created by migration 0209 (which cannot seed roles from SQL): the tenant exists, its roles don't yet.
  if (existing) {
    await seedWorkspaceRoles(pool, existing.tenantId);
    const seeded = await readWorkspace(pool);
    if (!seeded?.adminRoleId) throw new Error("Platform workspace roles could not be created");
    return (cachedWorkspace = { tenantId: seeded.tenantId, adminRoleId: seeded.adminRoleId });
  }

  const tenantId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The tenant's own id is set first so RLS WITH CHECK passes for exactly this one row (provision-tenant.ts idiom).
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const db = drizzle(client);
    await db.insert(tenants).values({
      id: tenantId,
      name: "Platform workspace",
      subdomain: WORKSPACE_SUBDOMAIN,
      primaryContactName: "Platform",
      primaryContactEmail: "platform@localhost",
      status: "active",
      isPlatformWorkspace: true,
    });
    await seedDefaultRolesForTenant(db, tenantId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Another instance won the race (single-workspace unique index) — use theirs.
    if (pgErrorCode(err) !== "23505") throw err;
  } finally {
    client.release();
  }
  const created = await readWorkspace(pool);
  if (!created?.adminRoleId) throw new Error("Platform workspace could not be created");
  return (cachedWorkspace = { tenantId: created.tenantId, adminRoleId: created.adminRoleId });
}

/** The workspace id if it exists — never creates it (for read paths that must not have side effects). */
export async function findPlatformWorkspaceId(pool: Pool): Promise<string | null> {
  if (cachedWorkspace) return cachedWorkspace.tenantId;
  const existing = await readWorkspace(pool);
  if (existing?.adminRoleId) cachedWorkspace = { tenantId: existing.tenantId, adminRoleId: existing.adminRoleId };
  return existing?.tenantId ?? null;
}

export interface SuperAdminIdentity {
  id: string;
  email: string;
  name: string;
}

/**
 * The workspace user that represents one Super Admin (created on first use). It exists so the shared route
 * code, which expects a tenant user, runs unchanged — and so every course has a real created-by. It has no
 * password and never signs in: the only way to act as it is a valid Super Admin session.
 */
export async function ensureWorkspaceActor(
  pool: Pool,
  superAdmin: SuperAdminIdentity,
): Promise<{ tenantId: string; userId: string }> {
  const { tenantId, adminRoleId } = await ensurePlatformWorkspace(pool);
  const cached = actorCache.get(superAdmin.id);
  if (cached && cached.expiresAt > Date.now()) return { tenantId, userId: cached.userId };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const db = drizzle(client);
    const [actor] = await db
      .insert(users)
      .values({
        tenantId,
        fullName: superAdmin.name,
        email: superAdmin.email,
        platformSuperAdminId: superAdmin.id,
        mustChangePassword: false,
      })
      .onConflictDoUpdate({
        target: users.platformSuperAdminId,
        targetWhere: sql`${users.platformSuperAdminId} IS NOT NULL`,
        set: { fullName: superAdmin.name, email: superAdmin.email, updatedAt: new Date() },
      })
      .returning({ id: users.id });
    await db.insert(userRoles).values({ tenantId, userId: actor.id, roleId: adminRoleId }).onConflictDoNothing();
    await client.query("COMMIT");
    actorCache.set(superAdmin.id, { userId: actor.id, expiresAt: Date.now() + ACTOR_CACHE_TTL_MS });
    return { tenantId, userId: actor.id };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

