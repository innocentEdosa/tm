import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission } from "../permissions/require-permission";
import { tnaExercises } from "../db/schema/tna-exercises";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaResponses } from "../db/schema/tna-responses";
import { tnaAuditEvents } from "../db/schema/tna-audit-events";
import { customFieldValues, formFields } from "../db/schema/custom-fields";
import { departments } from "../db/schema/departments";
import { businessObjectives } from "../db/schema/business-objectives";
import { users } from "../db/schema/users";
import { resolveTnaReadScope } from "./tna-scope";
import { displayFieldValueForReport } from "./tna-report-format";
import type { Db } from "../db/client";

const EXPORT_ROW_LIMIT = 5000;

/** Submitted responses of one exercise, restricted to what the caller's read scope allows — the shared
 * base of the report and the bulk export, so neither can reveal a department the caller can't see. */
async function listScopedSubmittedResponses(tenantDb: Db, exerciseId: string, userId: string, limit: number) {
  const scope = await resolveTnaReadScope(tenantDb, userId);
  if (scope.kind === "none") return { rows: [], truncated: false };

  const conditions = [eq(tnaAssignments.tnaExerciseId, exerciseId), eq(tnaResponses.status, "submitted")];
  if (scope.kind === "department") {
    conditions.push(scope.departmentIds.length > 0 ? inArray(tnaAssignments.departmentId, scope.departmentIds) : sql`false`);
  }

  const rows = await tenantDb
    .select({
      responseId: tnaResponses.id,
      assignmentId: tnaAssignments.id,
      submittedAt: tnaResponses.submittedAt,
      approvalStatus: tnaResponses.approvalStatus,
      participantName: users.fullName,
      participantEmail: users.email,
      departmentId: tnaAssignments.departmentId,
      departmentName: departments.name,
    })
    .from(tnaResponses)
    .innerJoin(tnaAssignments, eq(tnaAssignments.id, tnaResponses.tnaAssignmentId))
    .leftJoin(users, eq(users.id, tnaAssignments.userId))
    .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
    .where(and(...conditions))
    .orderBy(asc(users.fullName), asc(tnaResponses.createdAt))
    .limit(limit + 1);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

async function loadValuesByResponse(tenantDb: Db, responseIds: string[], fieldKeys?: string[]): Promise<Map<string, Record<string, unknown>>> {
  const byResponse = new Map<string, Record<string, unknown>>();
  if (responseIds.length === 0) return byResponse;
  const conditions = [inArray(customFieldValues.entityId, responseIds)];
  if (fieldKeys) conditions.push(inArray(formFields.fieldKey, fieldKeys));
  const valueRows = await tenantDb
    .select({ entityId: customFieldValues.entityId, fieldKey: formFields.fieldKey, value: customFieldValues.value })
    .from(customFieldValues)
    .innerJoin(formFields, eq(formFields.id, customFieldValues.fieldId))
    .where(and(...conditions));
  for (const row of valueRows) {
    const bucket = byResponse.get(row.entityId) ?? {};
    bucket[row.fieldKey] = row.value;
    byResponse.set(row.entityId, bucket);
  }
  return byResponse;
}

function tally(values: string[]): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Array.from(counts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Read-only reporting around one TNA exercise: a department-level report, the exercise's audit log, and
 * an exercise-wide response list for bulk export. All three honor the caller's read scope
 * (`tna.manage` / `tna.view` org-wide, `tna.view.own_department` for their own department subtree).
 */
const tenantTnaInsightsRoutes: FastifyPluginAsync = async (fastify) => {
  const readPermissions = ["tna.manage", "tna.view", "tna.view.own_department"] as const;

  // GET /tenant/tna-exercises/:exerciseId/report
  fastify.get<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/report",
    { preHandler: [requireTenantUserSession(), requireAnyPermission(...readPermissions)] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [exercise] = await request.tenantDb.select({ id: tnaExercises.id, title: tnaExercises.title, status: tnaExercises.status, endDate: tnaExercises.endDate }).from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!exercise) return reply.code(404).send({ success: false, message: "Not found" });

      const scope = await resolveTnaReadScope(request.tenantDb, request.user!.id);
      const scopeCondition =
        scope.kind === "department" ? (scope.departmentIds.length > 0 ? inArray(tnaAssignments.departmentId, scope.departmentIds) : sql`false`) : undefined;

      // Participation by department: how many were assigned, how many have responded at all, and how
      // their responses are doing in review.
      const assignmentRows = await request.tenantDb
        .select({
          departmentId: tnaAssignments.departmentId,
          departmentName: departments.name,
          assigned: sql<number>`count(*)::int`,
          responded: sql<number>`count(*) filter (where ${tnaAssignments.status} = 'submitted')::int`,
        })
        .from(tnaAssignments)
        .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
        .where(and(eq(tnaAssignments.tnaExerciseId, exerciseId), scopeCondition))
        .groupBy(tnaAssignments.departmentId, departments.name);

      const responseRows = await request.tenantDb
        .select({
          departmentId: tnaAssignments.departmentId,
          approvalStatus: tnaResponses.approvalStatus,
          count: sql<number>`count(*)::int`,
        })
        .from(tnaResponses)
        .innerJoin(tnaAssignments, eq(tnaAssignments.id, tnaResponses.tnaAssignmentId))
        .where(and(eq(tnaAssignments.tnaExerciseId, exerciseId), eq(tnaResponses.status, "submitted"), scopeCondition))
        .groupBy(tnaAssignments.departmentId, tnaResponses.approvalStatus);

      const approval = { pending: 0, under_review: 0, approved: 0 };
      const byDepartmentId = new Map<string, { departmentName: string; assigned: number; responded: number; responses: number; approved: number; underReview: number; pending: number }>();
      const keyOf = (departmentId: string | null) => departmentId ?? "none";
      for (const row of assignmentRows) {
        byDepartmentId.set(keyOf(row.departmentId), {
          // `departmentId` is only null for role/user-sourced assignments (tna-assignments.ts's own
          // doc comment) — not missing data, just a participant reached by role or direct targeting
          // rather than department targeting. Spelled out rather than the old "No department
          // context" so an HR admin reading this report understands why, not just that it's absent.
          departmentName: row.departmentName ?? "No department (assigned by role or individually)",
          assigned: row.assigned,
          responded: row.responded,
          responses: 0,
          approved: 0,
          underReview: 0,
          pending: 0,
        });
      }
      for (const row of responseRows) {
        const bucket = byDepartmentId.get(keyOf(row.departmentId));
        if (bucket) {
          bucket.responses += row.count;
          if (row.approvalStatus === "approved") bucket.approved += row.count;
          else if (row.approvalStatus === "under_review") bucket.underReview += row.count;
          else bucket.pending += row.count;
        }
        if (row.approvalStatus in approval) approval[row.approvalStatus as keyof typeof approval] += row.count;
      }

      // What the answers say: priority, business objective, and the most repeated skill gaps.
      const { rows: responses } = await listScopedSubmittedResponses(request.tenantDb, exerciseId, request.user!.id, EXPORT_ROW_LIMIT);
      const valuesByResponse = await loadValuesByResponse(
        request.tenantDb,
        responses.map((r) => r.responseId),
        ["priority", "business_objective", "skill_gap"],
      );
      const objectiveIds = new Set<string>();
      for (const values of valuesByResponse.values()) if (typeof values["business_objective"] === "string") objectiveIds.add(values["business_objective"]);
      const objectiveRows = objectiveIds.size > 0 ? await request.tenantDb.select({ id: businessObjectives.id, title: businessObjectives.title }).from(businessObjectives).where(inArray(businessObjectives.id, Array.from(objectiveIds))) : [];
      const objectiveTitleById = new Map(objectiveRows.map((o) => [o.id, o.title]));

      const priorities: string[] = [];
      const objectives: string[] = [];
      const skillGaps: string[] = [];
      for (const response of responses) {
        const values = valuesByResponse.get(response.responseId) ?? {};
        const priority = displayFieldValueForReport(values["priority"]);
        if (priority) priorities.push(priority);
        const objective = values["business_objective"];
        if (typeof objective === "string") objectives.push(objectiveTitleById.get(objective) ?? "Unknown objective");
        const gap = displayFieldValueForReport(values["skill_gap"]);
        if (gap) skillGaps.push(gap.toLowerCase());
      }

      const totalAssigned = Array.from(byDepartmentId.values()).reduce((sum, d) => sum + d.assigned, 0);
      const totalResponded = Array.from(byDepartmentId.values()).reduce((sum, d) => sum + d.responded, 0);
      return {
        success: true,
        data: {
          exercise,
          // `scoped` tells the UI the numbers cover only the caller's own department(s).
          scoped: scope.kind === "department",
          participation: { assigned: totalAssigned, responded: totalResponded, completionPercent: totalAssigned > 0 ? Math.round((totalResponded / totalAssigned) * 100) : 0 },
          approval,
          byDepartment: Array.from(byDepartmentId.values()).sort((a, b) => a.departmentName.localeCompare(b.departmentName)),
          byPriority: tally(priorities),
          byBusinessObjective: tally(objectives).slice(0, 10),
          topSkillGaps: tally(skillGaps).slice(0, 10),
        },
      };
    },
  );

  // GET /tenant/tna-exercises/:exerciseId/responses — every submitted response with participant details
  // and answers (capped), for the exercise-level export.
  fastify.get<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/responses",
    { preHandler: [requireTenantUserSession(), requireAnyPermission(...readPermissions)] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [exercise] = await request.tenantDb.select({ id: tnaExercises.id }).from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!exercise) return reply.code(404).send({ success: false, message: "Not found" });

      const { rows, truncated } = await listScopedSubmittedResponses(request.tenantDb, exerciseId, request.user!.id, EXPORT_ROW_LIMIT);
      const valuesByResponse = await loadValuesByResponse(request.tenantDb, rows.map((r) => r.responseId));
      return {
        success: true,
        data: rows.map((r) => ({
          responseId: r.responseId,
          participantName: r.participantName,
          participantEmail: r.participantEmail,
          departmentName: r.departmentName,
          submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
          approvalStatus: r.approvalStatus,
          values: valuesByResponse.get(r.responseId) ?? {},
        })),
        truncated,
      };
    },
  );

  // GET /tenant/tna-exercises/:exerciseId/audit-log?page=&pageSize= — newest first. tna.manage only:
  // the history includes who approved or sent back whose response.
  fastify.get<{ Params: { exerciseId: string }; Querystring: { page?: string; pageSize?: string } }>(
    "/tenant/tna-exercises/:exerciseId/audit-log",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [exercise] = await request.tenantDb.select({ id: tnaExercises.id }).from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!exercise) return reply.code(404).send({ success: false, message: "Not found" });

      const pageSize = Math.min(100, Math.max(1, parseInt(request.query.pageSize ?? "", 10) || 25));
      const page = Math.max(1, parseInt(request.query.page ?? "1", 10) || 1);
      const [{ count: total }] = await request.tenantDb.select({ count: sql<number>`count(*)::int` }).from(tnaAuditEvents).where(eq(tnaAuditEvents.tnaExerciseId, exerciseId));
      const rows = await request.tenantDb
        .select({
          id: tnaAuditEvents.id,
          action: tnaAuditEvents.action,
          details: tnaAuditEvents.details,
          createdAt: tnaAuditEvents.createdAt,
          actorUserId: tnaAuditEvents.actorUserId,
          actorName: users.fullName,
          assignmentId: tnaAuditEvents.tnaAssignmentId,
          responseId: tnaAuditEvents.tnaResponseId,
        })
        .from(tnaAuditEvents)
        .leftJoin(users, eq(users.id, tnaAuditEvents.actorUserId))
        .where(eq(tnaAuditEvents.tnaExerciseId, exerciseId))
        .orderBy(desc(tnaAuditEvents.createdAt), desc(tnaAuditEvents.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      return {
        success: true,
        data: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
        pagination: { page, pageSize, total },
      };
    },
  );
};

export default tenantTnaInsightsRoutes;
