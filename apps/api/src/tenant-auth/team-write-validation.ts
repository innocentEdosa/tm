import { and, eq, ilike, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { roles } from "../db/schema/roles";
import { departments } from "../db/schema/departments";

/** Spec 013 (Add/Edit Team Member), research.md §1 — the current `POST /tenant-auth/team` handler
 * inserts a client-supplied `roleId` with zero existence check, which throws an uncaught FK
 * violation on a bad id (a raw 500) *after* the `users` row has already been committed. Both this
 * check and `departmentIsActive` below MUST run before any write, shared by the `POST` fix and the
 * new `PATCH /tenant/team/:userId` route — RLS already scopes `roles`/`departments` reads to the
 * caller's own tenant, so a cross-tenant id simply returns no row, no explicit tenant filter needed. */
export async function roleExists(tenantDb: Db, roleId: string): Promise<boolean> {
  const [row] = await tenantDb.select({ id: roles.id }).from(roles).where(eq(roles.id, roleId));
  return !!row;
}

/** Spec 013, research.md §1 — mirrors the Active-only check the current `POST` handler already
 * performs, now shared with `PATCH` and moved earlier (before any write) in both. */
export async function departmentIsActive(tenantDb: Db, departmentId: string): Promise<boolean> {
  const [row] = await tenantDb
    .select({ id: departments.id })
    .from(departments)
    .where(and(eq(departments.id, departmentId), eq(departments.status, "active")));
  return !!row;
}

/** CSV bulk-import (Team Members) — a CSV realistically contains a human-readable role name, not an
 * id, so the bulk-import route resolves `roleName` → `roleId` itself rather than asking the client
 * to know ids. `ilike` with no wildcards in `name` does an exact, case-insensitive match — deliberately
 * NOT a substring/fuzzy match: an unmatched name is a genuine row-level import error ("Role 'Sales
 * Rep' not found"), never a side effect that silently picks the "closest" role. Never auto-creates a
 * role from a CSV value — see this same reasoning on `findDepartmentByName` below. */
export async function findRoleByName(tenantDb: Db, name: string): Promise<{ id: string; name: string } | null> {
  const [row] = await tenantDb.select({ id: roles.id, name: roles.name }).from(roles).where(ilike(roles.name, name.trim()));
  return row ?? null;
}

/** CSV bulk-import (Team Members) — same "resolve a human-readable name, never auto-create" reasoning
 * as `findRoleByName` above, additionally scoped to `status: 'active'` to match `departmentIsActive`'s
 * own rule (an archived department's name should report the identical "not found or not active" story
 * a CSV author would get from mistyping the name entirely — there's no useful distinction to surface
 * between the two here). */
export async function findDepartmentByName(tenantDb: Db, name: string): Promise<{ id: string; name: string } | null> {
  const [row] = await tenantDb
    .select({ id: departments.id, name: departments.name })
    .from(departments)
    .where(and(ilike(departments.name, name.trim()), eq(departments.status, "active")));
  return row ?? null;
}

/** Spec 013, archive capability — a "full soft-delete": archiving is blocked while the member is
 * still a department's Manager or Assistant Manager, per direct product decision (their leadership
 * role must be reassigned first, rather than silently clearing it). */
export async function isDepartmentLeader(tenantDb: Db, userId: string): Promise<boolean> {
  const [row] = await tenantDb
    .select({ id: departments.id })
    .from(departments)
    .where(or(eq(departments.managerId, userId), eq(departments.assistantManagerId, userId)));
  return !!row;
}
