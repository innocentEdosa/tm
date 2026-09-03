import type { FastifyPluginAsync } from "fastify";
import { eq, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission, requirePermission } from "../permissions/require-permission";
import { courses } from "../db/schema/courses";
import { getAssignmentResponse, putAssignment, type AssignmentWriteBody } from "./assignment-service";

function toIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((v): v is string => typeof v === "string" && v.length > 0)));
}

/** Course Assignment Settings — who a course is assigned to, and (Course Assignment Deadlines
 * follow-up) each target's own deadline. All routes operate through `request.tenantDb` (RLS-scoped)
 * — no route ever takes or trusts a client-supplied tenant id.
 *
 * The actual read/write/validation logic lives in `assignment-service.ts`, shared verbatim with
 * `assessments/tenant-assessment-routes.ts`'s standalone-assessment assignment routes (Standalone
 * Assessments) — this file is now just the course-scoped route registration over that shared service. */
const tenantCourseAssignmentRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/courses/:courseId/assignments
  fastify.get<{ Params: { courseId: string } }>(
    "/tenant/courses/:courseId/assignments",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("course.view", "course.manage")] },
    async (request, reply) => {
      const [existing] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, request.params.courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      const data = await getAssignmentResponse(request.tenantDb, { kind: "course", id: request.params.courseId });
      return { success: true, data };
    },
  );

  // PUT /tenant/courses/:courseId/assignments — replace-all semantics, mirroring
  // `tenant-course-content-routes.ts`'s reorder endpoints: the whole target set is validated, then
  // the course's existing rows are deleted and the new set inserted, inside the same per-request
  // transaction `tenant-context.ts` already opens (atomic without a nested transaction).
  fastify.put<{ Params: { courseId: string }; Body: AssignmentWriteBody }>(
    "/tenant/courses/:courseId/assignments",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const { courseId } = request.params;
      const [existing] = await request.tenantDb.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const result = await putAssignment(request.tenantDb, { kind: "course", id: courseId }, request.user!.tenantId, request.user!.id, request.body ?? {});
      if (!result.ok) {
        return reply.code(result.status).send({ success: false, message: result.message });
      }
      return reply.code(200).send({ success: true, data: result.data });
    },
  );

  // POST /tenant/course-assignments/audience-preview — Course Assignment audience builder (Course
  // Settings). Computes the *deduplicated* learner count for an in-progress, not-yet-saved selection
  // — a learner reachable through more than one source (individually selected AND in a selected
  // department, or in two selected departments at once) is counted exactly once, via a single
  // `count(*)` over `users` with OR'd match conditions rather than summing per-source counts.
  // Deliberately course-agnostic (pure department/role/user set arithmetic against the tenant's own
  // users, no `course_id` involved anywhere) — the same audience-size math applies to every course
  // AND every standalone assessment, so `assessments/tenant-assessment-routes.ts` reuses this exact
  // route rather than a second copy. Same permission as every other route in this file: only
  // `course.manage` can shape a course's (or assessment's) audience, so only it can preview one.
  fastify.post<{ Body: { mode?: "all" | "selected"; userIds?: unknown; departmentIds?: unknown; roleIds?: unknown } }>(
    "/tenant/course-assignments/audience-preview",
    { preHandler: [requireTenantUserSession(), requirePermission("course.manage")] },
    async (request, reply) => {
      const body = request.body ?? {};
      if (body.mode !== "all" && body.mode !== "selected") {
        return reply.code(400).send({ success: false, message: "mode must be 'all' or 'selected'" });
      }

      if (body.mode === "all") {
        const result = await request.tenantDb.execute(sql`SELECT count(*)::int AS "count" FROM users`);
        return { success: true, data: { totalLearners: (result.rows[0] as { count: number }).count } };
      }

      const userIds = toIdArray(body.userIds);
      const departmentIds = toIdArray(body.departmentIds);
      const roleIds = toIdArray(body.roleIds);
      if (userIds.length === 0 && departmentIds.length === 0 && roleIds.length === 0) {
        return { success: true, data: { totalLearners: 0 } };
      }

      const conditions = [
        userIds.length > 0 ? sql`u.id IN (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
        departmentIds.length > 0 ? sql`u.department_id IN (${sql.join(departmentIds.map((id) => sql`${id}`), sql`, `)})` : sql`false`,
        roleIds.length > 0
          ? sql`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id IN (${sql.join(roleIds.map((id) => sql`${id}`), sql`, `)}))`
          : sql`false`,
      ];

      const result = await request.tenantDb.execute(sql`
        SELECT count(*)::int AS "count" FROM users u WHERE ${sql.join(conditions, sql` OR `)}
      `);
      return { success: true, data: { totalLearners: (result.rows[0] as { count: number }).count } };
    },
  );
};

export default tenantCourseAssignmentRoutes;
