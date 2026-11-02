import type { FastifyPluginAsync } from "fastify";
import { eq, asc, desc, and, inArray, isNull, ne, sql, ilike, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission } from "../permissions/require-permission";
import { tnaExercises, tnaExerciseTargets, TNA_TARGET_TYPES, type TnaTargetType } from "../db/schema/tna-exercises";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaResponses } from "../db/schema/tna-responses";
import { departments } from "../db/schema/departments";
import { businessObjectives } from "../db/schema/business-objectives";
import { roles } from "../db/schema/roles";
import { users } from "../db/schema/users";
import { departmentIsActive } from "../tenant-auth/team-write-validation";
import { resolveTnaParticipants } from "./resolve-tna-participants";
import { getFormFields } from "../custom-fields/field-key-uniqueness";
import { validateCustomFieldValues, writeCustomFieldValues } from "../custom-fields/save-values";
import { prepareTnaAssignmentEmails, dispatchTnaAssignmentEmails } from "./tna-assignment-mailer";
import { runInSavepoint } from "../db/run-in-savepoint";
import { recordTnaAudit } from "./tna-audit";
import { resolveTnaReadScope, scopeAllowsDepartment } from "./tna-scope";
import { createNotification, createNotificationsForRecipients, truncateForNotification } from "../notifications/notification-service";
import {
  TNA_RESPONSE_FORM_KEY,
  isExerciseOpenForSubmission,
  isPastDeadline,
  todayInDeadlineZone,
  validateDraftValues,
  finalizeSubmittedResponse,
  transitionExercise,
  listTnaResponses,
  getOrCreateDraftResponse,
  getWritableResponse,
  isAssignmentVisibleToCaller,
} from "./tna-shared";
import { generateSessionToken, hashSessionToken } from "../platform-auth/session";
import type { Db } from "../db/client";

interface TargetInput {
  type: TnaTargetType;
  departmentId?: string;
  roleId?: string;
  userId?: string;
}

interface ExerciseWriteBody {
  title?: string;
  description?: string | null;
  endDate?: string;
  targetsAllDepartments?: boolean;
  includeSubdepartments?: boolean;
  targets?: TargetInput[];
}

const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 5000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `requireFutureDeadline`: a deadline that has already passed is rejected on create and on edits of a
 * draft (the exercise would start already unable to accept responses). Edits of a started exercise
 * may still move the deadline anywhere — e.g. to close the window early. */
function validateExerciseBody(
  body: ExerciseWriteBody,
  { partial, requireFutureDeadline }: { partial: boolean; requireFutureDeadline: boolean },
): string | null {
  if (!partial || body.title !== undefined) {
    if (!body.title || !body.title.trim()) return "title is required";
    if (body.title.trim().length > MAX_TITLE_LENGTH) return `title must be ${MAX_TITLE_LENGTH} characters or fewer`;
  }
  if (body.description !== undefined && body.description !== null && body.description.length > MAX_DESCRIPTION_LENGTH) {
    return `description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`;
  }
  if (!partial || body.endDate !== undefined) {
    if (!body.endDate || !DATE_ONLY.test(body.endDate) || Number.isNaN(Date.parse(body.endDate))) return "endDate must be a valid date";
    if (requireFutureDeadline && body.endDate < todayInDeadlineZone()) return "The deadline can't be in the past.";
  }
  if (body.targets !== undefined) {
    for (const target of body.targets) {
      if (!TNA_TARGET_TYPES.includes(target.type)) return "each target must have a valid type";
      if (target.type === "department" && !target.departmentId) return "department targets require departmentId";
      if (target.type === "role" && !target.roleId) return "role targets require roleId";
      if (target.type === "user" && !target.userId) return "user targets require userId";
    }
  }
  return null;
}

const creator = alias(users, "tna_creator");
const committer = alias(users, "tna_committer");

function selectExerciseRow() {
  return {
    id: tnaExercises.id,
    title: tnaExercises.title,
    description: tnaExercises.description,
    endDate: tnaExercises.endDate,
    status: tnaExercises.status,
    targetsAllDepartments: tnaExercises.targetsAllDepartments,
    includeSubdepartments: tnaExercises.includeSubdepartments,
    createdByUserId: tnaExercises.createdByUserId,
    createdByName: creator.fullName,
    startedAt: tnaExercises.startedAt,
    closedAt: tnaExercises.closedAt,
    reviewStartedAt: tnaExercises.reviewStartedAt,
    committedByUserId: tnaExercises.committedByUserId,
    committedByName: committer.fullName,
    committedAt: tnaExercises.committedAt,
    createdAt: tnaExercises.createdAt,
    updatedAt: tnaExercises.updatedAt,
  };
}


/** Confirms every referenced department/role/user actually exists (and, for departments, is
 * active) before any target rows are written — mirrors `training_needs`' own `departmentIsActive`
 * guard on write, just extended to the two additional target kinds this feature adds. */
async function validateTargets(tenantDb: Db, targets: TargetInput[]): Promise<string | null> {
  const departmentIds = targets.filter((t) => t.type === "department").map((t) => t.departmentId!);
  const roleIds = targets.filter((t) => t.type === "role").map((t) => t.roleId!);
  const userIds = targets.filter((t) => t.type === "user").map((t) => t.userId!);

  for (const departmentId of departmentIds) {
    if (!(await departmentIsActive(tenantDb, departmentId))) {
      return "One of the selected departments was not found or is not active";
    }
  }
  if (roleIds.length > 0) {
    const found = await tenantDb.select({ id: roles.id }).from(roles).where(inArray(roles.id, roleIds));
    if (found.length !== new Set(roleIds).size) return "One of the selected roles was not found";
  }
  if (userIds.length > 0) {
    const found = await tenantDb.select({ id: users.id }).from(users).where(inArray(users.id, userIds));
    if (found.length !== new Set(userIds).size) return "One of the selected users was not found";
  }
  return null;
}

async function replaceTargets(tenantDb: Db, tenantId: string, exerciseId: string, targets: TargetInput[]) {
  await tenantDb.delete(tnaExerciseTargets).where(eq(tnaExerciseTargets.tnaExerciseId, exerciseId));
  if (targets.length === 0) return;
  await tenantDb.insert(tnaExerciseTargets).values(
    targets.map((t) => ({
      tenantId,
      tnaExerciseId: exerciseId,
      targetType: t.type,
      departmentId: t.type === "department" ? t.departmentId! : null,
      roleId: t.type === "role" ? t.roleId! : null,
      userId: t.type === "user" ? t.userId! : null,
    })),
  );
}

/** Keeps `tna_assignments` in sync with the current targeting rules while an exercise is still a
 * draft, so the admin sees an accurate participant roster and count immediately after setting
 * targets — not only after clicking Start. Diffs against the existing roster (by `userId` +
 * `departmentId` context) rather than blindly delete-and-reinsert, so a participant whose targeting
 * didn't change keeps the same assignment `id` across repeated draft edits and the eventual Start
 * call — nothing outside this function should ever have to know an id was recycled. Safe to remove
 * rows that fell out of targeting because nothing can have responded yet (an exercise only accepts
 * submissions once it's active, see `isExerciseOpenForSubmission`). Tokens minted here for newly
 * added rows are never emailed — Start rotates every row's token right before actually sending the
 * magic-link email, so a token nobody received is never the one that ends up mattering. */
async function syncTnaAssignments(
  tenantDb: Db,
  tenantId: string,
  exerciseId: string,
  targetsAllDepartments: boolean,
  includeSubdepartments: boolean,
): Promise<{ departmentsWithNoManager: string[] }> {
  const { participants, departmentsWithNoManager } = await resolveTnaParticipants(tenantDb, exerciseId, targetsAllDepartments, includeSubdepartments);

  const existing = await tenantDb
    .select({ id: tnaAssignments.id, userId: tnaAssignments.userId, departmentId: tnaAssignments.departmentId })
    .from(tnaAssignments)
    .where(eq(tnaAssignments.tnaExerciseId, exerciseId));

  const keyOf = (userId: string, departmentId: string | null) => `${userId}::${departmentId ?? "GENERAL"}`;
  const existingKeys = new Set(existing.map((row) => keyOf(row.userId, row.departmentId)));
  const targetKeys = new Set(participants.map((p) => keyOf(p.userId, p.departmentId)));

  const staleIds = existing.filter((row) => !targetKeys.has(keyOf(row.userId, row.departmentId))).map((row) => row.id);
  if (staleIds.length > 0) {
    await tenantDb.delete(tnaAssignments).where(inArray(tnaAssignments.id, staleIds));
  }

  const toInsert = participants.filter((p) => !existingKeys.has(keyOf(p.userId, p.departmentId)));
  if (toInsert.length > 0) {
    await tenantDb.insert(tnaAssignments).values(
      toInsert.map((p) => ({
        tenantId,
        tnaExerciseId: exerciseId,
        userId: p.userId,
        departmentId: p.departmentId,
        sourceTargetType: p.sourceTargetType,
        magicLinkTokenHash: hashSessionToken(generateSessionToken()),
      })),
    );
  }

  return { departmentsWithNoManager };
}

function toProgress(assigned: number, submitted: number) {
  return { assigned, submitted, pending: assigned - submitted, completionPercent: assigned > 0 ? Math.round((submitted / assigned) * 100) : 0 };
}

async function getProgressCounts(tenantDb: Db, exerciseId: string) {
  const [row] = await tenantDb
    .select({
      assigned: sql<number>`count(*)::int`,
      submitted: sql<number>`count(*) filter (where ${tnaAssignments.status} = 'submitted')::int`,
    })
    .from(tnaAssignments)
    .where(eq(tnaAssignments.tnaExerciseId, exerciseId));
  return toProgress(row?.assigned ?? 0, row?.submitted ?? 0);
}

/** Progress and department-target names for MANY exercises in two grouped queries — the list page used
 * to issue two extra queries per exercise. */
async function getListAggregates(tenantDb: Db, exerciseIds: string[]) {
  const progressById = new Map<string, ReturnType<typeof toProgress>>();
  const departmentNamesById = new Map<string, string[]>();
  if (exerciseIds.length === 0) return { progressById, departmentNamesById };

  const progressRows = await tenantDb
    .select({
      exerciseId: tnaAssignments.tnaExerciseId,
      assigned: sql<number>`count(*)::int`,
      submitted: sql<number>`count(*) filter (where ${tnaAssignments.status} = 'submitted')::int`,
    })
    .from(tnaAssignments)
    .where(inArray(tnaAssignments.tnaExerciseId, exerciseIds))
    .groupBy(tnaAssignments.tnaExerciseId);
  for (const row of progressRows) progressById.set(row.exerciseId, toProgress(row.assigned, row.submitted));

  const departmentRows = await tenantDb
    .select({ exerciseId: tnaExerciseTargets.tnaExerciseId, name: departments.name })
    .from(tnaExerciseTargets)
    .innerJoin(departments, eq(departments.id, tnaExerciseTargets.departmentId))
    .where(and(inArray(tnaExerciseTargets.tnaExerciseId, exerciseIds), eq(tnaExerciseTargets.targetType, "department")));
  for (const row of departmentRows) departmentNamesById.set(row.exerciseId, [...(departmentNamesById.get(row.exerciseId) ?? []), row.name]);

  return { progressById, departmentNamesById };
}

/** Replaces many assignments' magic-link token hashes in a handful of statements instead of one
 * UPDATE per participant (Start used to loop). Chunked to stay well under Postgres' bind-parameter
 * limit. */
async function rotateAssignmentTokens(tenantDb: Db, assignments: { id: string; token: string }[]): Promise<void> {
  const CHUNK = 1000;
  for (let i = 0; i < assignments.length; i += CHUNK) {
    const chunk = assignments.slice(i, i + CHUNK);
    const values = sql.join(
      chunk.map((a) => sql`(${a.id}::uuid, ${hashSessionToken(a.token)})`),
      sql`, `,
    );
    await tenantDb.execute(sql`
      UPDATE tna_assignments AS t
      SET magic_link_token_hash = v.token_hash
      FROM (VALUES ${values}) AS v(id, token_hash)
      WHERE t.id = v.id
    `);
  }
}

/** HR-initiated Training Needs Analysis exercises (Strategy nav) — deliberately separate from
 * Training Request (`training_needs` table/routes, `training_request.*` permissions): different
 * table namespace, different permission namespace (`tna.*`), different form key (`tna_response`
 * vs. Training Request's own `training_needs_analysis`), never reused. Gated by `tna.manage`/
 * `tna.view` for exercise authoring/reporting; a participant's own assignment is visible purely by
 * `tna_assignments.user_id` ownership, no permission required (mirrors "My Learning"'s own
 * assignment-based visibility). */
const tenantTnaRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/tenant/tna-exercises",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage", "tna.view", "tna.view.own_department")] },
    async (request) => {
      // A `tna.view.own_department` holder only ever sees exercises that have started — a draft is HR's
      // private preview, the same rule participants get.
      const listScope = await resolveTnaReadScope(request.tenantDb, request.user!.id);
      const rows = await request.tenantDb
        .select(selectExerciseRow())
        .from(tnaExercises)
        .leftJoin(creator, eq(creator.id, tnaExercises.createdByUserId))
        .leftJoin(committer, eq(committer.id, tnaExercises.committedByUserId))
        .where(and(isNull(tnaExercises.archivedAt), listScope.kind === "department" ? ne(tnaExercises.status, "draft") : undefined))
        .orderBy(desc(tnaExercises.createdAt));

      const { progressById, departmentNamesById } = await getListAggregates(
        request.tenantDb,
        rows.map((row) => row.id),
      );
      return {
        success: true,
        data: rows.map((row) => ({
          ...row,
          pastDeadline: isPastDeadline(row.endDate),
          progress: progressById.get(row.id) ?? toProgress(0, 0),
          departmentNames: departmentNamesById.get(row.id) ?? [],
        })),
      };
    },
  );

  fastify.get<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage", "tna.view", "tna.view.own_department")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [row] = await request.tenantDb
        .select(selectExerciseRow())
        .from(tnaExercises)
        .leftJoin(creator, eq(creator.id, tnaExercises.createdByUserId))
        .leftJoin(committer, eq(committer.id, tnaExercises.committedByUserId))
        .where(eq(tnaExercises.id, exerciseId));
      if (!row) return reply.code(404).send({ success: false, message: "Not found" });
      if (row.status === "draft" && (await resolveTnaReadScope(request.tenantDb, request.user!.id)).kind === "department") {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const targets = await request.tenantDb
        .select({
          id: tnaExerciseTargets.id,
          targetType: tnaExerciseTargets.targetType,
          departmentId: tnaExerciseTargets.departmentId,
          departmentName: departments.name,
          roleId: tnaExerciseTargets.roleId,
          roleName: roles.name,
          userId: tnaExerciseTargets.userId,
          userName: users.fullName,
        })
        .from(tnaExerciseTargets)
        .leftJoin(departments, eq(departments.id, tnaExerciseTargets.departmentId))
        .leftJoin(roles, eq(roles.id, tnaExerciseTargets.roleId))
        .leftJoin(users, eq(users.id, tnaExerciseTargets.userId))
        .where(eq(tnaExerciseTargets.tnaExerciseId, exerciseId));

      const progress = await getProgressCounts(request.tenantDb, exerciseId);

      return { success: true, data: { ...row, pastDeadline: isPastDeadline(row.endDate), targets, progress } };
    },
  );

  fastify.post<{ Body: ExerciseWriteBody }>(
    "/tenant/tna-exercises",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const body = request.body ?? {};
      const validationError = validateExerciseBody(body, { partial: false, requireFutureDeadline: true });
      if (validationError) return reply.code(400).send({ success: false, message: validationError });
      if (body.targets) {
        const targetError = await validateTargets(request.tenantDb, body.targets);
        if (targetError) return reply.code(422).send({ success: false, message: targetError });
      }

      const [created] = await request.tenantDb
        .insert(tnaExercises)
        .values({
          tenantId: request.user!.tenantId,
          title: body.title!.trim(),
          description: body.description?.trim() || null,
          endDate: body.endDate!,
          targetsAllDepartments: body.targetsAllDepartments ?? false,
          includeSubdepartments: body.includeSubdepartments ?? false,
          createdByUserId: request.user!.id,
        })
        .returning();

      if (body.targets) {
        await replaceTargets(request.tenantDb, request.user!.tenantId, created.id, body.targets);
      }

      const { departmentsWithNoManager } = await syncTnaAssignments(
        request.tenantDb,
        request.user!.tenantId,
        created.id,
        body.targetsAllDepartments ?? false,
        body.includeSubdepartments ?? false,
      );
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: created.id,
        actorUserId: request.user!.id,
        action: "exercise_created",
        details: { title: created.title, endDate: created.endDate },
      });

      return reply.code(201).send({ success: true, data: { id: created.id, departmentsWithNoManager } });
    },
  );

  fastify.patch<{ Params: { exerciseId: string }; Body: ExerciseWriteBody }>(
    "/tenant/tna-exercises/:exerciseId",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (existing.status === "committed") {
        return reply.code(409).send({ success: false, message: "A committed exercise can no longer be edited." });
      }

      const body = request.body ?? {};
      const validationError = validateExerciseBody(body, { partial: true, requireFutureDeadline: existing.status === "draft" });
      if (validationError) return reply.code(400).send({ success: false, message: validationError });

      // Targeting rules are only editable pre-Start — assignments are a one-time snapshot
      // (resolve-tna-participants.ts), so changing targets afterward would silently do nothing to
      // the already-resolved roster, which would be confusing rather than useful.
      if (
        (body.targets !== undefined || body.targetsAllDepartments !== undefined || body.includeSubdepartments !== undefined) &&
        existing.status !== "draft"
      ) {
        return reply.code(409).send({ success: false, message: "Targeting can only be changed while the exercise is still a draft." });
      }
      if (body.targets !== undefined) {
        const targetError = await validateTargets(request.tenantDb, body.targets);
        if (targetError) return reply.code(422).send({ success: false, message: targetError });
      }

      await request.tenantDb
        .update(tnaExercises)
        .set({
          ...(body.title !== undefined ? { title: body.title.trim() } : {}),
          ...(body.description !== undefined ? { description: body.description?.trim() || null } : {}),
          ...(body.endDate !== undefined ? { endDate: body.endDate } : {}),
          ...(body.targetsAllDepartments !== undefined ? { targetsAllDepartments: body.targetsAllDepartments } : {}),
          ...(body.includeSubdepartments !== undefined ? { includeSubdepartments: body.includeSubdepartments } : {}),
          updatedAt: new Date(),
        })
        .where(eq(tnaExercises.id, exerciseId));

      if (body.targets !== undefined) {
        await replaceTargets(request.tenantDb, request.user!.tenantId, exerciseId, body.targets);
      }

      let departmentsWithNoManager: string[] = [];
      if (body.targets !== undefined || body.targetsAllDepartments !== undefined || body.includeSubdepartments !== undefined) {
        const effectiveTargetsAllDepartments = body.targetsAllDepartments ?? existing.targetsAllDepartments;
        const effectiveIncludeSubdepartments = body.includeSubdepartments ?? existing.includeSubdepartments;
        ({ departmentsWithNoManager } = await syncTnaAssignments(
          request.tenantDb,
          request.user!.tenantId,
          exerciseId,
          effectiveTargetsAllDepartments,
          effectiveIncludeSubdepartments,
        ));
      }

      if (body.endDate !== undefined && body.endDate !== existing.endDate) {
        await recordTnaAudit(request.tenantDb, {
          tenantId: request.user!.tenantId,
          exerciseId,
          actorUserId: request.user!.id,
          action: "exercise_deadline_changed",
          details: { from: existing.endDate, to: body.endDate },
        });
      }
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId,
        actorUserId: request.user!.id,
        action: "exercise_updated",
        details: { fields: Object.keys(body) },
      });

      return { success: true, data: { id: exerciseId, departmentsWithNoManager } };
    },
  );

  fastify.delete<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (existing.status !== "draft") {
        return reply.code(409).send({ success: false, message: "Only a draft exercise can be deleted." });
      }
      await request.tenantDb.delete(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      return reply.code(204).send();
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/duplicate — copies an exercise into a NEW DRAFT for a
  // recurring campaign: same description and targeting rules (departments, roles, users, "all
  // departments", sub-department inclusion), a fresh deadline, no responses or approvals carried over.
  // The roster is re-resolved from the current org chart, not copied. Body: `{ endDate? }` — defaults to
  // 30 days from today in the deadline timezone; the title gets a "(copy)" suffix to edit afterwards.
  fastify.post<{ Params: { exerciseId: string }; Body: { endDate?: string } }>(
    "/tenant/tna-exercises/:exerciseId/duplicate",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [source] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!source) return reply.code(404).send({ success: false, message: "Not found" });

      const thirtyDaysOut = new Date(`${todayInDeadlineZone()}T00:00:00Z`);
      thirtyDaysOut.setUTCDate(thirtyDaysOut.getUTCDate() + 30);
      const endDate = request.body?.endDate ?? thirtyDaysOut.toISOString().slice(0, 10);
      const validationError = validateExerciseBody({ title: source.title, endDate }, { partial: false, requireFutureDeadline: true });
      if (validationError) return reply.code(400).send({ success: false, message: validationError });

      const suffix = " (copy)";
      const title = source.title.length + suffix.length > MAX_TITLE_LENGTH ? source.title.slice(0, MAX_TITLE_LENGTH - suffix.length) + suffix : source.title + suffix;
      const [created] = await request.tenantDb
        .insert(tnaExercises)
        .values({
          tenantId: request.user!.tenantId,
          title,
          description: source.description,
          endDate,
          targetsAllDepartments: source.targetsAllDepartments,
          includeSubdepartments: source.includeSubdepartments,
          createdByUserId: request.user!.id,
        })
        .returning();

      const sourceTargets = await request.tenantDb.select().from(tnaExerciseTargets).where(eq(tnaExerciseTargets.tnaExerciseId, exerciseId));
      const targets: TargetInput[] = sourceTargets.map((t) => ({
        type: t.targetType as TnaTargetType,
        departmentId: t.departmentId ?? undefined,
        roleId: t.roleId ?? undefined,
        userId: t.userId ?? undefined,
      }));
      // Targets that have since been deleted or deactivated are dropped rather than failing the copy.
      const validTargets: TargetInput[] = [];
      for (const target of targets) {
        if ((await validateTargets(request.tenantDb, [target])) === null) validTargets.push(target);
      }
      await replaceTargets(request.tenantDb, request.user!.tenantId, created.id, validTargets);
      const { departmentsWithNoManager } = await syncTnaAssignments(
        request.tenantDb,
        request.user!.tenantId,
        created.id,
        source.targetsAllDepartments,
        source.includeSubdepartments,
      );

      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: created.id,
        actorUserId: request.user!.id,
        action: "exercise_duplicated",
        details: { sourceExerciseId: exerciseId, droppedTargets: targets.length - validTargets.length },
      });
      return reply.code(201).send({ success: true, data: { id: created.id, departmentsWithNoManager } });
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/start — flips status to 'active' and actually launches
  // the campaign. The roster itself (tna_assignments) was already resolved and kept in sync with
  // targeting rules at create/edit time (syncTnaAssignments), so Start's remaining job is to mint each
  // assignment a fresh, real magic-link token (the draft-time tokens were never emailed to anyone) and
  // notify participants. The draft → active transition is claimed FIRST as a compare-and-set, so a
  // double-clicked Start can't rotate every token twice and send two emails.
  fastify.post<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/start",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (existing.status !== "draft") {
        return reply.code(409).send({ success: false, message: "Only a draft exercise can be started." });
      }
      if (isPastDeadline(existing.endDate)) {
        return reply.code(422).send({ success: false, message: "The deadline has already passed. Extend it before starting." });
      }

      if (!(await transitionExercise(request.tenantDb, exerciseId, "draft", { status: "active", startedAt: new Date() }))) {
        return reply.code(409).send({ success: false, message: "Only a draft exercise can be started." });
      }

      // Re-sync once more immediately before launch in case a department's manager/assistant manager
      // changed after the roster was last previewed — and to get a fresh departmentsWithNoManager
      // warning to return alongside the launch result.
      const { departmentsWithNoManager } = await syncTnaAssignments(
        request.tenantDb,
        request.user!.tenantId,
        exerciseId,
        existing.targetsAllDepartments,
        existing.includeSubdepartments,
      );

      const assignmentRows = await request.tenantDb
        .select({ id: tnaAssignments.id, userId: tnaAssignments.userId })
        .from(tnaAssignments)
        .where(eq(tnaAssignments.tnaExerciseId, exerciseId));

      if (assignmentRows.length > 0) {
        const withTokens = assignmentRows.map((row) => ({ id: row.id, userId: row.userId, token: generateSessionToken() }));
        await rotateAssignmentTokens(request.tenantDb, withTokens);

        // In-app notifications run in a savepoint: a failing notification insert is rolled back on its
        // own and can never abort the transaction that holds the launch itself. Each recipient gets
        // their OWN assignment id in both `metadata` and `actionUrl` — every participant has a
        // genuinely different destination — so this is `createNotificationsForRecipients`.
        await runInSavepoint(request.tenantDb, "Failed to create TNA assignment notifications", () =>
          createNotificationsForRecipients(
            request.tenantDb,
            withTokens.map((assignment) => ({
              tenantId: request.user!.tenantId,
              recipientId: assignment.userId,
              type: "tna_assignment_created",
              title: "New Training Needs Analysis assignment",
              message: `You've been assigned to "${truncateForNotification(existing.title)}" — due ${existing.endDate}.`,
              metadata: { entityType: "tna_assignment", entityId: assignment.id },
              actionUrl: `/strategy/training-needs-analysis/my/${assignment.id}`,
            })),
          ),
        );

        // Recipient emails and the tenant's subdomain are resolved NOW, inside the transaction; only
        // the sending happens after the response (see tna-assignment-mailer.ts).
        const emails = await prepareTnaAssignmentEmails(request.tenantDb, request.user!.tenantId, withTokens);
        dispatchTnaAssignmentEmails(emails, existing.title, existing.endDate);
      }

      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId,
        actorUserId: request.user!.id,
        action: "exercise_started",
        details: { participantsAssigned: assignmentRows.length },
      });

      return {
        success: true,
        data: { id: exerciseId, participantsAssigned: assignmentRows.length, departmentsWithNoManager },
      };
    },
  );

  fastify.post<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/close",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await transitionExercise(request.tenantDb, exerciseId, "active", { status: "closed", closedAt: new Date() }))) {
        return reply.code(409).send({ success: false, message: "Only an active exercise can be closed." });
      }
      await recordTnaAudit(request.tenantDb, { tenantId: request.user!.tenantId, exerciseId, actorUserId: request.user!.id, action: "exercise_closed" });
      return { success: true, data: { id: exerciseId } };
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/reopen — reverses an early/mistaken Close back to
  // 'active', clearing closedAt. Deliberately does not touch endDate — if the deadline has already
  // passed, HR must also extend it via PATCH (allowed in any non-committed status) for participants
  // to actually be able to submit again; reopening alone only restores the *status*.
  fastify.post<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/reopen",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await transitionExercise(request.tenantDb, exerciseId, "closed", { status: "active", closedAt: null }))) {
        return reply.code(409).send({ success: false, message: "Only a closed exercise can be reopened." });
      }
      await recordTnaAudit(request.tenantDb, { tenantId: request.user!.tenantId, exerciseId, actorUserId: request.user!.id, action: "exercise_reopened" });
      return { success: true, data: { id: exerciseId } };
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/archive — hides a closed exercise from the default
  // list (`archivedAt`, mirrors `business_objectives`' own archive: a reversible-in-the-database
  // lifecycle change, not a delete, distinct from `status`). Only a `closed` exercise can be
  // archived — matches `reopen`'s own restriction, so the two actions never compete on the same
  // row. No `/unarchive` route, same one-way-from-the-UI precedent `business_objectives`' own archive
  // already established.
  fastify.post<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/archive",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await transitionExercise(request.tenantDb, exerciseId, "closed", { archivedAt: new Date() }))) {
        return reply.code(409).send({ success: false, message: "Only a closed exercise can be archived." });
      }
      await recordTnaAudit(request.tenantDb, { tenantId: request.user!.tenantId, exerciseId, actorUserId: request.user!.id, action: "exercise_archived" });
      return { success: true, data: { id: exerciseId } };
    },
  );

  fastify.post<{ Params: { exerciseId: string } }>(
    "/tenant/tna-exercises/:exerciseId/begin-review",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await transitionExercise(request.tenantDb, exerciseId, "closed", { status: "under_review", reviewStartedAt: new Date() }))) {
        return reply.code(409).send({ success: false, message: "Only a closed exercise can move to review." });
      }
      await recordTnaAudit(request.tenantDb, { tenantId: request.user!.tenantId, exerciseId, actorUserId: request.user!.id, action: "review_started" });
      return { success: true, data: { id: exerciseId } };
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/commit — finalizes the exercise. If any assignment is
  // still 'pending', the first call is rejected with the pending count rather than silently
  // committing incomplete data; the caller must resend with `confirmDespitePending: true` to proceed
  // anyway (mirrors the confirm-then-retry shape already used for destructive actions elsewhere in
  // this app, e.g. delete-with-children).
  fastify.post<{ Params: { exerciseId: string }; Body: { confirmDespitePending?: boolean } }>(
    "/tenant/tna-exercises/:exerciseId/commit",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (existing.status !== "under_review") {
        return reply.code(409).send({ success: false, message: "Only an exercise under review can be committed." });
      }
      const progress = await getProgressCounts(request.tenantDb, exerciseId);
      if (progress.pending > 0 && !request.body?.confirmDespitePending) {
        return reply.code(409).send({
          success: false,
          code: "PENDING_ASSIGNMENTS",
          message: `${progress.pending} of ${progress.assigned} assignment(s) are still pending. Commit anyway?`,
          pendingCount: progress.pending,
          assignedCount: progress.assigned,
        });
      }
      if (
        !(await transitionExercise(request.tenantDb, exerciseId, "under_review", {
          status: "committed",
          committedByUserId: request.user!.id,
          committedAt: new Date(),
        }))
      ) {
        return reply.code(409).send({ success: false, message: "Only an exercise under review can be committed." });
      }
      await recordTnaAudit(request.tenantDb, { tenantId: request.user!.tenantId, exerciseId, actorUserId: request.user!.id, action: "exercise_committed" });
      return { success: true, data: { id: exerciseId } };
    },
  );

  // GET /tenant/tna-exercises/:exerciseId/assignments — admin roster + status for every resolved
  // participant. Optional `search` (name/email), `status`, `page`/`pageSize` (default 25, max 100) —
  // when `page` is omitted the whole roster is returned, as before, so existing callers keep working.
  fastify.get<{ Params: { exerciseId: string }; Querystring: { search?: string; status?: string; page?: string; pageSize?: string } }>(
    "/tenant/tna-exercises/:exerciseId/assignments",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage", "tna.view", "tna.view.own_department")] },
    async (request) => {
      const { exerciseId } = request.params;
      const search = request.query.search?.trim();
      const conditions = [eq(tnaAssignments.tnaExerciseId, exerciseId)];
      // A `tna.view.own_department` holder sees only their own department's (and sub-departments') rows.
      const scope = await resolveTnaReadScope(request.tenantDb, request.user!.id);
      if (scope.kind === "department") {
        conditions.push(scope.departmentIds.length > 0 ? inArray(tnaAssignments.departmentId, scope.departmentIds) : sql`false`);
      }
      if (request.query.status === "pending" || request.query.status === "submitted") {
        conditions.push(eq(tnaAssignments.status, request.query.status));
      }
      if (search) {
        const pattern = `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
        conditions.push(or(ilike(users.fullName, pattern), ilike(users.email, pattern))!);
      }

      const paginated = request.query.page !== undefined;
      const pageSize = Math.min(100, Math.max(1, parseInt(request.query.pageSize ?? "", 10) || 25));
      const page = Math.max(1, parseInt(request.query.page ?? "1", 10) || 1);

      const baseQuery = request.tenantDb
        .select({
          id: tnaAssignments.id,
          userId: tnaAssignments.userId,
          userName: users.fullName,
          userEmail: users.email,
          departmentId: tnaAssignments.departmentId,
          departmentName: departments.name,
          sourceTargetType: tnaAssignments.sourceTargetType,
          status: tnaAssignments.status,
          submittedAt: tnaAssignments.submittedAt,
        })
        .from(tnaAssignments)
        .leftJoin(users, eq(users.id, tnaAssignments.userId))
        .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
        .where(and(...conditions))
        .orderBy(asc(users.fullName), asc(tnaAssignments.id));
      const rows = paginated ? await baseQuery.limit(pageSize).offset((page - 1) * pageSize) : await baseQuery;

      let total = rows.length;
      if (paginated) {
        const [{ count }] = await request.tenantDb
          .select({ count: sql<number>`count(*)::int` })
          .from(tnaAssignments)
          .leftJoin(users, eq(users.id, tnaAssignments.userId))
          .where(and(...conditions));
        total = count;
      }

      // How many of each participant's responses are fully approved — drives the roster's "Create
      // course" action (a course can only be built from an approved response).
      const rowIds = rows.map((row) => row.id);
      const approvedRows =
        rowIds.length === 0
          ? []
          : await request.tenantDb
              .select({ assignmentId: tnaResponses.tnaAssignmentId, count: sql<number>`count(*)::int` })
              .from(tnaResponses)
              .where(and(inArray(tnaResponses.tnaAssignmentId, rowIds), eq(tnaResponses.status, "submitted"), eq(tnaResponses.approvalStatus, "approved")))
              .groupBy(tnaResponses.tnaAssignmentId);
      const approvedByAssignment = new Map(approvedRows.map((r) => [r.assignmentId, r.count]));

      return {
        success: true,
        data: rows.map((row) => ({ ...row, approvedResponseCount: approvedByAssignment.get(row.id) ?? 0 })),
        ...(paginated ? { pagination: { page, pageSize, total } } : {}),
      };
    },
  );

  // GET /tenant/tna-exercises/:exerciseId/assignments/:assignmentId — admin drill-in to one
  // response, including its custom field values (the answers). Also reachable by someone with
  // neither `tna.manage` nor `tna.view` who's an assigned approver on one of this assignment's
  // responses (e.g. a CEO reaching it via a notification link) — see
  // `isAssignmentVisibleToCaller`.
  fastify.get<{ Params: { exerciseId: string; assignmentId: string } }>(
    "/tenant/tna-exercises/:exerciseId/assignments/:assignmentId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { exerciseId, assignmentId } = request.params;
      if (!(await isAssignmentVisibleToCaller(request.tenantDb, request.user!.id, assignmentId))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const [row] = await request.tenantDb
        .select({
          id: tnaAssignments.id,
          userId: tnaAssignments.userId,
          userName: users.fullName,
          userEmail: users.email,
          departmentId: tnaAssignments.departmentId,
          departmentName: departments.name,
          status: tnaAssignments.status,
          submittedAt: tnaAssignments.submittedAt,
        })
        .from(tnaAssignments)
        .leftJoin(users, eq(users.id, tnaAssignments.userId))
        .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
        .where(and(eq(tnaAssignments.id, assignmentId), eq(tnaAssignments.tnaExerciseId, exerciseId)));
      if (!row) return reply.code(404).send({ success: false, message: "Not found" });

      const responses = await listTnaResponses(request.tenantDb, assignmentId);
      return { success: true, data: { ...row, responses } };
    },
  );

  // POST /tenant/tna-exercises/:exerciseId/assignments — mid-campaign remediation: manually add one
  // participant to an already-started exercise (e.g. a department's manager changed after Start, or
  // someone was missed by the original targeting). Only meaningful once a roster exists (active,
  // closed, or under_review) and before the exercise is committed. Does not touch
  // `tna_exercise_targets` — this is a one-off roster addition, not a targeting-rule change.
  fastify.post<{ Params: { exerciseId: string }; Body: { userId?: string; departmentId?: string | null } }>(
    "/tenant/tna-exercises/:exerciseId/assignments",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { exerciseId } = request.params;
      const [existing] = await request.tenantDb.select().from(tnaExercises).where(eq(tnaExercises.id, exerciseId));
      if (!existing) return reply.code(404).send({ success: false, message: "Not found" });
      if (!["active", "closed", "under_review"].includes(existing.status)) {
        return reply.code(409).send({
          success: false,
          message: "A participant can only be added once the exercise has started and before it is committed.",
        });
      }

      const userId = request.body?.userId;
      if (!userId) return reply.code(400).send({ success: false, message: "userId is required" });
      const departmentId = request.body?.departmentId || null;

      const [user] = await request.tenantDb
        .select({ id: users.id, archivedAt: users.archivedAt })
        .from(users)
        .where(eq(users.id, userId));
      if (!user) return reply.code(422).send({ success: false, message: "User not found" });
      if (user.archivedAt) return reply.code(422).send({ success: false, message: "This user has been deactivated and cannot be assigned." });

      if (departmentId && !(await departmentIsActive(request.tenantDb, departmentId))) {
        return reply.code(422).send({ success: false, message: "Department not found or is not active" });
      }

      const [existingAssignment] = await request.tenantDb
        .select({ id: tnaAssignments.id })
        .from(tnaAssignments)
        .where(
          and(
            eq(tnaAssignments.tnaExerciseId, exerciseId),
            eq(tnaAssignments.userId, userId),
            departmentId ? eq(tnaAssignments.departmentId, departmentId) : isNull(tnaAssignments.departmentId),
          ),
        );
      if (existingAssignment) {
        return reply.code(409).send({ success: false, message: "This person is already assigned to this exercise." });
      }

      const token = generateSessionToken();
      const [created] = await request.tenantDb
        .insert(tnaAssignments)
        .values({
          tenantId: request.user!.tenantId,
          tnaExerciseId: exerciseId,
          userId,
          departmentId,
          sourceTargetType: "user",
          magicLinkTokenHash: hashSessionToken(token),
        })
        .returning();

      await runInSavepoint(request.tenantDb, "Failed to create TNA assignment notification", () =>
        createNotification(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientId: created.userId,
          type: "tna_assignment_created",
          title: "New Training Needs Analysis assignment",
          message: `You've been assigned to "${truncateForNotification(existing.title)}" — due ${existing.endDate}.`,
          metadata: { entityType: "tna_assignment", entityId: created.id },
          actionUrl: `/strategy/training-needs-analysis/my/${created.id}`,
        }),
      );
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId,
        assignmentId: created.id,
        actorUserId: request.user!.id,
        action: "participant_added",
        details: { userId: created.userId },
      });
      const emails = await prepareTnaAssignmentEmails(request.tenantDb, request.user!.tenantId, [{ id: created.id, userId: created.userId, token }]);
      dispatchTnaAssignmentEmails(emails, existing.title, existing.endDate);

      return reply.code(201).send({ success: true, data: { id: created.id } });
    },
  );

  // DELETE /tenant/tna-assignments/:assignmentId — mid-campaign remediation: remove a participant who
  // should no longer be part of the roster (e.g. added in error, or no longer eligible). Only a
  // still-'pending' assignment may be removed — a submitted response is retained data, not an
  // undoable roster entry, and must not be deletable this way.
  fastify.delete<{ Params: { assignmentId: string } }>(
    "/tenant/tna-assignments/:assignmentId",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { assignmentId } = request.params;
      const [assignment] = await request.tenantDb
        .select({ id: tnaAssignments.id, status: tnaAssignments.status, exerciseStatus: tnaExercises.status, exerciseId: tnaExercises.id, userId: tnaAssignments.userId })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .where(eq(tnaAssignments.id, assignmentId));
      if (!assignment) return reply.code(404).send({ success: false, message: "Not found" });
      if (assignment.exerciseStatus === "committed") {
        return reply.code(409).send({ success: false, message: "A committed exercise's roster can no longer be changed." });
      }
      if (assignment.status !== "pending") {
        return reply.code(409).send({ success: false, message: "A submitted response cannot be removed from the roster." });
      }
      await request.tenantDb.delete(tnaAssignments).where(eq(tnaAssignments.id, assignmentId));
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: assignment.exerciseId,
        actorUserId: request.user!.id,
        action: "participant_removed",
        details: { userId: assignment.userId },
      });
      return reply.code(204).send();
    },
  );

  // GET /tenant/my-tna-assignments — a participant's own assignments across every exercise, no
  // tna.* permission required (assignment ownership is the access rule). Excludes assignments whose
  // exercise is still 'draft': the roster is now resolved and kept in sync as soon as HR sets
  // targets (syncTnaAssignments, tenant-tna-routes.ts create/edit handlers), but a participant must
  // not see or be able to open a TNA until HR has actually clicked Start — draft is a preview state
  // for the admin only.
  fastify.get(
    "/tenant/my-tna-assignments",
    { preHandler: [requireTenantUserSession()] },
    async (request) => {
      const rows = await request.tenantDb
        .select({
          id: tnaAssignments.id,
          status: tnaAssignments.status,
          submittedAt: tnaAssignments.submittedAt,
          departmentId: tnaAssignments.departmentId,
          departmentName: departments.name,
          exerciseId: tnaExercises.id,
          exerciseTitle: tnaExercises.title,
          exerciseDescription: tnaExercises.description,
          exerciseStatus: tnaExercises.status,
          endDate: tnaExercises.endDate,
        })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
        .where(and(eq(tnaAssignments.userId, request.user!.id), ne(tnaExercises.status, "draft")))
        .orderBy(asc(tnaExercises.endDate));
      return { success: true, data: rows };
    },
  );

  // GET /tenant/tna-assignments/business-objectives — backs the session-authenticated response
  // form's "Business Objective" (`entity_select`) picker. Session-only, no `business_objective.*`
  // permission required: a rank-and-file participant filling out their own TNA response may not
  // hold that permission, and the list itself isn't sensitive (mirrors the public magic-link
  // equivalent, `GET /public/tna-assignments/business-objectives` in public-tna-routes.ts, and
  // `GET /tenant/business-objectives/categories`'s own no-extra-permission precedent). Only
  // active (non-archived) objectives are ever offered, matching both of those.
  fastify.get(
    "/tenant/tna-assignments/business-objectives",
    { preHandler: [requireTenantUserSession()] },
    async (request) => {
      const rows = await request.tenantDb
        .select({ id: businessObjectives.id, title: businessObjectives.title })
        .from(businessObjectives)
        .where(isNull(businessObjectives.archivedAt))
        .orderBy(businessObjectives.title)
        .limit(50);
      return { success: true, data: rows };
    },
  );

  // GET /tenant/tna-assignments/:assignmentId — a participant's own assignment detail (or an
  // admin's, for the same drill-in view participants get). Ownership-or-permission gate, not a
  // permission-only gate.
  fastify.get<{ Params: { assignmentId: string } }>(
    "/tenant/tna-assignments/:assignmentId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { assignmentId } = request.params;
      const [row] = await request.tenantDb
        .select({
          id: tnaAssignments.id,
          userId: tnaAssignments.userId,
          departmentId: tnaAssignments.departmentId,
          departmentName: departments.name,
          status: tnaAssignments.status,
          submittedAt: tnaAssignments.submittedAt,
          exerciseId: tnaExercises.id,
          exerciseTitle: tnaExercises.title,
          exerciseDescription: tnaExercises.description,
          exerciseStatus: tnaExercises.status,
          endDate: tnaExercises.endDate,
        })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .leftJoin(departments, eq(departments.id, tnaAssignments.departmentId))
        .where(eq(tnaAssignments.id, assignmentId));
      if (!row) return reply.code(404).send({ success: false, message: "Not found" });

      const isOwner = row.userId === request.user!.id;
      const readScope = await resolveTnaReadScope(request.tenantDb, request.user!.id);
      const isAdmin = scopeAllowsDepartment(readScope, row.departmentId);
      if (!isOwner && !isAdmin) return reply.code(404).send({ success: false, message: "Not found" });
      // A participant (non-admin) may not view their own assignment until HR has started the
      // exercise — draft is an admin-only preview state, mirrors the my-tna-assignments list filter.
      if (isOwner && !isAdmin && row.exerciseStatus === "draft") {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const responses = await listTnaResponses(request.tenantDb, assignmentId);
      return { success: true, data: { ...row, responses } };
    },
  );

  // POST /tenant/tna-assignments/:assignmentId/responses — start a new response: the "Add a
  // response"/"Add another response" action a participant uses because a department can have more
  // than one training need. Idempotent — if a response is already open (`draft`), that same one is
  // returned rather than erroring.
  fastify.post<{ Params: { assignmentId: string } }>(
    "/tenant/tna-assignments/:assignmentId/responses",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { assignmentId } = request.params;
      const [assignment] = await request.tenantDb
        .select({ id: tnaAssignments.id, userId: tnaAssignments.userId, exerciseStatus: tnaExercises.status, endDate: tnaExercises.endDate })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .where(eq(tnaAssignments.id, assignmentId));
      if (!assignment || assignment.userId !== request.user!.id) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
        return reply.code(409).send({ success: false, message: "This Training Needs Analysis is not currently accepting responses." });
      }

      const response = await getOrCreateDraftResponse(request.tenantDb, request.user!.tenantId, assignmentId);
      return reply.code(201).send({ success: true, data: response });
    },
  );

  // PATCH /tenant/tna-assignments/:assignmentId/responses/:responseId — save progress on one
  // response, without submitting. Only the assignment's own owner may write it; only while that
  // response is still a draft and the exercise is still active.
  fastify.patch<{ Params: { assignmentId: string; responseId: string }; Body: { values?: Record<string, unknown> } }>(
    "/tenant/tna-assignments/:assignmentId/responses/:responseId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { assignmentId, responseId } = request.params;
      const [assignment] = await request.tenantDb
        .select({ id: tnaAssignments.id, userId: tnaAssignments.userId, exerciseStatus: tnaExercises.status, endDate: tnaExercises.endDate })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .where(eq(tnaAssignments.id, assignmentId));
      if (!assignment || assignment.userId !== request.user!.id) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
        return reply.code(409).send({ success: false, message: "This Training Needs Analysis is not currently accepting responses." });
      }
      const response = await getWritableResponse(request.tenantDb, assignmentId, responseId);
      if (!response) {
        return reply.code(409).send({ success: false, message: "This response has already been submitted." });
      }

      const values = request.body?.values ?? {};
      const fields = await getFormFields(request.tenantDb, TNA_RESPONSE_FORM_KEY);
      const draftErrors = validateDraftValues(values, fields);
      if (draftErrors.length > 0) return reply.code(422).send({ success: false, errors: draftErrors });
      await writeCustomFieldValues(request.tenantDb, request.user!.tenantId, TNA_RESPONSE_FORM_KEY, responseId, values, fields);

      return { success: true, data: { id: responseId } };
    },
  );

  // POST /tenant/tna-assignments/:assignmentId/responses/:responseId/submit — validates required
  // fields, locks that one response. Never editable again afterward (no reopen workflow exists — a
  // participant who wants to add more just starts another response instead).
  fastify.post<{ Params: { assignmentId: string; responseId: string }; Body: { values?: Record<string, unknown> } }>(
    "/tenant/tna-assignments/:assignmentId/responses/:responseId/submit",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { assignmentId, responseId } = request.params;
      const [assignment] = await request.tenantDb
        .select({
          id: tnaAssignments.id,
          userId: tnaAssignments.userId,
          exerciseStatus: tnaExercises.status,
          endDate: tnaExercises.endDate,
          exerciseCreatedByUserId: tnaExercises.createdByUserId,
          exerciseId: tnaExercises.id,
          exerciseTitle: tnaExercises.title,
        })
        .from(tnaAssignments)
        .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
        .where(eq(tnaAssignments.id, assignmentId));
      if (!assignment || assignment.userId !== request.user!.id) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      if (!isExerciseOpenForSubmission(assignment.exerciseStatus, assignment.endDate)) {
        return reply.code(409).send({ success: false, message: "This Training Needs Analysis is not currently accepting responses." });
      }
      const response = await getWritableResponse(request.tenantDb, assignmentId, responseId);
      if (!response) {
        return reply.code(409).send({ success: false, message: "This response has already been submitted." });
      }

      const values = request.body?.values ?? {};
      const fields = await getFormFields(request.tenantDb, TNA_RESPONSE_FORM_KEY);
      const errors = validateCustomFieldValues(values, fields);
      if (errors.length > 0) {
        return reply.code(422).send({ success: false, errors });
      }

      await writeCustomFieldValues(request.tenantDb, request.user!.tenantId, TNA_RESPONSE_FORM_KEY, responseId, values, fields);
      await finalizeSubmittedResponse(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: assignment.exerciseId,
        exerciseTitle: assignment.exerciseTitle,
        assignmentId,
        responseId,
        participantUserId: assignment.userId,
        exerciseCreatedByUserId: assignment.exerciseCreatedByUserId,
      });

      return { success: true, data: { id: responseId } };
    },
  );
};

export default tenantTnaRoutes;
