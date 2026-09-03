import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client";
import { courseAssignments, type AssigneeType } from "../db/schema/course-assignments";
import { users } from "../db/schema/users";
import { departments } from "../db/schema/departments";
import { roles } from "../db/schema/roles";

/** Standalone Assessments — which `course_assignments` column a write/read targets. Course-scoped
 * (unchanged) and content-item-scoped (new, for a standalone assessment) share every other concept
 * (assignee type, dates, replace-all semantics) identically; this is the one axis that differs. */
export type AssignmentScope = { kind: "course"; id: string } | { kind: "contentItem"; id: string };

function scopeCondition(scope: AssignmentScope) {
  return scope.kind === "course" ? eq(courseAssignments.courseId, scope.id) : eq(courseAssignments.contentItemId, scope.id);
}

function scopeColumnValues(scope: AssignmentScope): { courseId: string | null; contentItemId: string | null } {
  return scope.kind === "course" ? { courseId: scope.id, contentItemId: null } : { courseId: null, contentItemId: scope.id };
}

/** `YYYY-MM-DD` only — matches `<input type="date">`'s native value format exactly, so the frontend
 * never needs to parse or reformat it, and it round-trips through Postgres's `date` column (day-only,
 * no timezone) without ever passing through a JS `Date` object that could shift it by a day. */
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateOnly(value: string): boolean {
  if (!DATE_ONLY_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function normalizeDateOnly(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === "string" && isValidDateOnly(value)) return { ok: true, value };
  return { ok: false };
}

interface TargetInput {
  id?: unknown;
  startsAt?: unknown;
  completionDeadline?: unknown;
}

export interface AssignmentWriteBody {
  mode?: "all" | "selected";
  allStartsAt?: unknown;
  allCompletionDeadline?: unknown;
  users?: unknown;
  departments?: unknown;
  roles?: unknown;
}

interface NormalizedTarget {
  id: string;
  startsAt: string | null;
  completionDeadline: string | null;
}

function parseTargets(value: unknown): NormalizedTarget[] | null {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, { startsAt: string | null; completionDeadline: string | null }>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { id, startsAt, completionDeadline } = entry as TargetInput;
    if (typeof id !== "string" || id.length === 0) return null;
    const normalizedStartsAt = normalizeDateOnly(startsAt);
    const normalizedCompletionDeadline = normalizeDateOnly(completionDeadline);
    if (!normalizedStartsAt.ok || !normalizedCompletionDeadline.ok) return null;
    byId.set(id, { startsAt: normalizedStartsAt.value, completionDeadline: normalizedCompletionDeadline.value });
  }
  return Array.from(byId.entries()).map(([id, dates]) => ({ id, ...dates }));
}

/** Resolves a course's or a standalone assessment's current assignment rows into the shape the
 * Settings/Assignment tab renders — extracted verbatim from `tenant-course-assignment-routes.ts`'s
 * original course-only `getAssignmentResponse`, generalized by `scope` so a standalone assessment's
 * own Assignment tab (`assessments/tenant-assessment-routes.ts`) reads through the exact same logic
 * rather than a second copy. Zero rows reads identically to an explicit `"all"` row either way (the
 * same backward-compatible default `buildAssignmentVisibilityCondition`/`isContentItemVisibleToCaller`
 * already apply). */
export async function getAssignmentResponse(tenantDb: Db, scope: AssignmentScope) {
  const rows = await tenantDb.select().from(courseAssignments).where(scopeCondition(scope));

  const allRow = rows.find((r) => r.assigneeType === "all");
  if (rows.length === 0 || allRow) {
    return {
      mode: "all" as const,
      allStartsAt: allRow?.startsAt ?? null,
      allCompletionDeadline: allRow?.completionDeadline ?? null,
      users: [],
      departments: [],
      roles: [],
    };
  }

  const userRowsById = new Map(rows.filter((r) => r.userId).map((r) => [r.userId!, r]));
  const departmentRowsById = new Map(rows.filter((r) => r.departmentId).map((r) => [r.departmentId!, r]));
  const roleRowsById = new Map(rows.filter((r) => r.roleId).map((r) => [r.roleId!, r]));

  const userRows =
    userRowsById.size > 0
      ? await tenantDb.select({ id: users.id, fullName: users.fullName, email: users.email }).from(users).where(inArray(users.id, [...userRowsById.keys()]))
      : [];
  const departmentRows =
    departmentRowsById.size > 0
      ? await tenantDb.select({ id: departments.id, name: departments.name }).from(departments).where(inArray(departments.id, [...departmentRowsById.keys()]))
      : [];
  const roleRows = roleRowsById.size > 0 ? await tenantDb.select({ id: roles.id, name: roles.name }).from(roles).where(inArray(roles.id, [...roleRowsById.keys()])) : [];

  return {
    mode: "selected" as const,
    allStartsAt: null,
    allCompletionDeadline: null,
    users: userRows.map((u) => ({ ...u, startsAt: userRowsById.get(u.id)!.startsAt, completionDeadline: userRowsById.get(u.id)!.completionDeadline })),
    departments: departmentRows.map((d) => ({
      ...d,
      startsAt: departmentRowsById.get(d.id)!.startsAt,
      completionDeadline: departmentRowsById.get(d.id)!.completionDeadline,
    })),
    roles: roleRows.map((r) => ({ ...r, startsAt: roleRowsById.get(r.id)!.startsAt, completionDeadline: roleRowsById.get(r.id)!.completionDeadline })),
  };
}

export type PutAssignmentResult =
  | { ok: true; data: Awaited<ReturnType<typeof getAssignmentResponse>> }
  | { ok: false; status: 400 | 422; message: string };

/** Replace-all write — extracted verbatim from `tenant-course-assignment-routes.ts`'s original
 * course-only PUT handler body, generalized by `scope`. Same validation, same delete-then-insert
 * atomicity within the caller's own per-request transaction. */
export async function putAssignment(
  tenantDb: Db,
  scope: AssignmentScope,
  tenantId: string,
  callerUserId: string,
  body: AssignmentWriteBody,
): Promise<PutAssignmentResult> {
  if (body.mode !== "all" && body.mode !== "selected") {
    return { ok: false, status: 400, message: "mode must be 'all' or 'selected'" };
  }

  const allStartsAt = normalizeDateOnly(body.allStartsAt);
  const allCompletionDeadline = normalizeDateOnly(body.allCompletionDeadline);
  if (!allStartsAt.ok || !allCompletionDeadline.ok) {
    return { ok: false, status: 400, message: "allStartsAt/allCompletionDeadline must be a valid YYYY-MM-DD date or null" };
  }

  const userTargets = parseTargets(body.users);
  const departmentTargets = parseTargets(body.departments);
  const roleTargets = parseTargets(body.roles);
  if (userTargets === null || departmentTargets === null || roleTargets === null) {
    return { ok: false, status: 400, message: "Each user/department/role entry needs an id, and startsAt/completionDeadline must each be a valid YYYY-MM-DD date or null" };
  }

  if (body.mode === "selected" && userTargets.length === 0 && departmentTargets.length === 0 && roleTargets.length === 0) {
    return { ok: false, status: 422, message: "Select at least one user, department, or role, or choose Everyone." };
  }

  if (body.mode === "selected") {
    const userIds = userTargets.map((t) => t.id);
    const departmentIds = departmentTargets.map((t) => t.id);
    const roleIds = roleTargets.map((t) => t.id);
    const foundUsers = userIds.length > 0 ? await tenantDb.select({ id: users.id }).from(users).where(inArray(users.id, userIds)) : [];
    const foundDepartments = departmentIds.length > 0 ? await tenantDb.select({ id: departments.id }).from(departments).where(inArray(departments.id, departmentIds)) : [];
    const foundRoles = roleIds.length > 0 ? await tenantDb.select({ id: roles.id }).from(roles).where(inArray(roles.id, roleIds)) : [];
    if (foundUsers.length !== userIds.length || foundDepartments.length !== departmentIds.length || foundRoles.length !== roleIds.length) {
      return { ok: false, status: 422, message: "One or more selected users, departments, or roles could not be found." };
    }
  }

  await tenantDb.delete(courseAssignments).where(scopeCondition(scope));

  const { courseId, contentItemId } = scopeColumnValues(scope);
  if (body.mode === "all") {
    await tenantDb.insert(courseAssignments).values({
      tenantId,
      courseId,
      contentItemId,
      assigneeType: "all",
      startsAt: allStartsAt.value,
      completionDeadline: allCompletionDeadline.value,
      createdByUserId: callerUserId,
    });
  } else {
    const rowsToInsert: {
      tenantId: string;
      courseId: string | null;
      contentItemId: string | null;
      assigneeType: AssigneeType;
      userId?: string;
      departmentId?: string;
      roleId?: string;
      startsAt: string | null;
      completionDeadline: string | null;
      createdByUserId: string;
    }[] = [
      ...userTargets.map((t) => ({
        tenantId,
        courseId,
        contentItemId,
        assigneeType: "user" as const,
        userId: t.id,
        startsAt: t.startsAt,
        completionDeadline: t.completionDeadline,
        createdByUserId: callerUserId,
      })),
      ...departmentTargets.map((t) => ({
        tenantId,
        courseId,
        contentItemId,
        assigneeType: "department" as const,
        departmentId: t.id,
        startsAt: t.startsAt,
        completionDeadline: t.completionDeadline,
        createdByUserId: callerUserId,
      })),
      ...roleTargets.map((t) => ({
        tenantId,
        courseId,
        contentItemId,
        assigneeType: "role" as const,
        roleId: t.id,
        startsAt: t.startsAt,
        completionDeadline: t.completionDeadline,
        createdByUserId: callerUserId,
      })),
    ];
    await tenantDb.insert(courseAssignments).values(rowsToInsert);
  }

  return { ok: true, data: await getAssignmentResponse(tenantDb, scope) };
}
