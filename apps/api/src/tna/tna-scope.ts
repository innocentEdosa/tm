import { eq } from "drizzle-orm";
import { userHasAnyPermission } from "../permissions/require-permission";
import { collectSubtreeIds } from "../departments/department-hierarchy";
import { users } from "../db/schema/users";
import type { Db } from "../db/client";

/** What part of TNA data a caller may read. `all`: `tna.manage` / `tna.view` (org-wide).
 * `department`: only `tna.view.own_department` — responses whose assignment belongs to the caller's own
 * department or one of its sub-departments. `none`: no TNA read access at all. */
export type TnaReadScope = { kind: "all" } | { kind: "department"; departmentIds: string[] } | { kind: "none" };

export async function resolveTnaReadScope(tenantDb: Db, userId: string): Promise<TnaReadScope> {
  if (await userHasAnyPermission(tenantDb, userId, ["tna.manage", "tna.view"])) return { kind: "all" };
  if (!(await userHasAnyPermission(tenantDb, userId, ["tna.view.own_department"]))) return { kind: "none" };

  const [caller] = await tenantDb.select({ departmentId: users.departmentId }).from(users).where(eq(users.id, userId));
  if (!caller?.departmentId) return { kind: "department", departmentIds: [] };
  return { kind: "department", departmentIds: await collectSubtreeIds(tenantDb, caller.departmentId) };
}

export function scopeAllowsDepartment(scope: TnaReadScope, departmentId: string | null): boolean {
  if (scope.kind === "all") return true;
  if (scope.kind === "none") return false;
  return !!departmentId && scope.departmentIds.includes(departmentId);
}
