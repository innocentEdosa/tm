import type { FastifyPluginAsync, FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { requireTenantUserSession } from "./require-tenant-user-session";
import { requireAnyPermission, userHasAnyPermission } from "../permissions/require-permission";
import { resolveTeamVisibilityScope } from "./team-visibility";
import { roleExists, departmentIsActive, isDepartmentLeader, findRoleByName, findDepartmentByName } from "./team-write-validation";
import { collectSubtreeIds } from "../departments/department-hierarchy";
import { users } from "../db/schema/users";
import { userRoles, roles, rolePermissions } from "../db/schema/roles";
import { departments } from "../db/schema/departments";
import { permissions } from "../db/schema/permissions";
import { tenants } from "../db/schema/tenants";
import { teamImportJobs } from "../db/schema/team-import";
import { fileAttachments } from "../db/schema/file-attachments";
import * as storage from "../storage/storage";
import { getFormFields } from "../custom-fields/field-key-uniqueness";
import { validateCustomFieldValues, writeCustomFieldValues } from "../custom-fields/save-values";
import { withTenantConnection } from "../db/with-tenant-connection";
import { createTeamMember } from "./create-team-member";
import { sendMemberInviteEmail } from "./mailer";

const DEFAULT_PAGE_SIZE = 25;
const inviter = alias(users, "inviter");

// CSV bulk-import (Team Members) — a soft cap enforced both client-side (an immediate, clear
// message the moment a too-large file is parsed, before ever uploading) and here server-side (a
// real 422, never a silent truncation to the first N rows). Even with the async-job fix below, a
// worst-case-sized import should still finish in a reasonable few minutes, not tie up the background
// job indefinitely — this cap is what keeps that bounded.
const BULK_IMPORT_MAX_ROWS = 500;

// Invite emails are sent in small concurrent batches rather than one at a time — each SMTP send opens
// its own connection with a ~2.5-3s timeout (mail/smtp-mail-sender.ts's CONNECTION_TIMEOUT_MS), so a
// plain serial loop turns into multiple seconds *per row* (measured: 15 rows took 45.3s serially).
// Independent SMTP connections can run in parallel safely; 8 at a time keeps this well short of
// exhausting any per-provider rate limit while still cutting a 500-row worst case from ~25 minutes
// down to a few.
const EMAIL_CONCURRENCY = 8;

interface BulkImportRowInput {
  rowNumber?: number;
  fullName?: string;
  email?: string;
  roleName?: string;
  departmentName?: string;
  customFieldValues?: Record<string, unknown>;
}

interface BulkImportResultEntry {
  row: number;
  email: string;
  status: "created" | "error";
  message?: string;
}

/** contracts/tenant-auth-api.md. Deliberately minimal (spec Assumptions/FR-018): creates the
 * account immediately with a one-time password — no pending-invitation record, list, resend, or
 * revoke mechanism. */
const tenantTeamRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/team — spec 012 (Team Member Directory), FR-001/FR-002/FR-003/FR-008/FR-009/FR-012.
  // Visibility is enforced entirely server-side via team-visibility.ts, never a client-side filter of
  // an already-fetched list (spec's own constraint).
  fastify.get<{
    Querystring: { search?: string; departmentId?: string; page?: string; pageSize?: string; includeArchived?: string };
  }>(
    "/tenant/team",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("team.view.all", "team.view.department"),
      ],
    },
    async (request) => {
      const tenantId = request.user!.tenantId;
      const page = Math.max(1, parseInt(request.query.page ?? "1", 10) || 1);
      const pageSize = Math.max(1, parseInt(request.query.pageSize ?? "", 10) || DEFAULT_PAGE_SIZE);

      const [viewAllGrant] = await request.tenantDb
        .select({ id: permissions.id })
        .from(userRoles)
        .innerJoin(rolePermissions, eq(rolePermissions.roleId, userRoles.roleId))
        .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
        .where(and(eq(userRoles.userId, request.user!.id), eq(permissions.key, "team.view.all")));

      const scope = await resolveTeamVisibilityScope(request.tenantDb, request.user!.id, !!viewAllGrant);

      if (scope.kind === "no_department_assigned") {
        return { success: true, data: [], meta: { page, pageSize, total: 0, reason: "no_department_assigned" } };
      }

      let effectiveDepartmentIds: string[] | null = scope.kind === "department" ? scope.departmentIds : null;
      if (scope.kind === "all" && request.query.departmentId) {
        effectiveDepartmentIds = await collectSubtreeIds(request.tenantDb, request.query.departmentId);
      }

      const conditions = [eq(users.tenantId, tenantId)];
      if (effectiveDepartmentIds) {
        conditions.push(inArray(users.departmentId, effectiveDepartmentIds));
      }
      if (request.query.search) {
        const term = `%${request.query.search}%`;
        conditions.push(or(ilike(users.fullName, term), ilike(users.email, term))!);
      }
      // Archive capability (spec 013, HR feedback round) — archived members are hidden by default;
      // an explicit `includeArchived=true` reveals them (e.g. an "Include archived" toggle).
      if (request.query.includeArchived !== "true") {
        conditions.push(isNull(users.archivedAt));
      }

      const [{ count: total }] = await request.tenantDb
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .where(and(...conditions));

      const rows = await request.tenantDb
        .select({
          id: users.id,
          fullName: users.fullName,
          email: users.email,
          mustChangePassword: users.mustChangePassword,
          archivedAt: users.archivedAt,
          departmentId: departments.id,
          departmentName: departments.name,
          roleId: roles.id,
          roleName: roles.name,
          invitedByName: inviter.fullName,
          invitedAt: users.createdAt,
        })
        .from(users)
        .leftJoin(departments, eq(departments.id, users.departmentId))
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .leftJoin(inviter, eq(inviter.id, users.invitedBy))
        .where(and(...conditions))
        .orderBy(users.fullName)
        .limit(pageSize)
        .offset((page - 1) * pageSize);

      // Same "newest ready attachment per entity" batch resolution `toResponseRows` (course list)
      // uses for course images — every member's row on this list shows whatever picture their own
      // fullscreen profile page would show.
      const memberIds = rows.map((r) => r.id);
      const avatarAttachments =
        memberIds.length > 0
          ? await request.tenantDb
              .select({ entityId: fileAttachments.entityId, kind: fileAttachments.kind, storageKey: fileAttachments.storageKey, url: fileAttachments.url })
              .from(fileAttachments)
              .where(and(eq(fileAttachments.entityType, "user_avatar"), inArray(fileAttachments.entityId, memberIds), eq(fileAttachments.status, "ready")))
              .orderBy(desc(fileAttachments.createdAt))
          : [];
      const latestAvatarByUserId = new Map<string, { kind: string; storageKey: string | null; url: string | null }>();
      for (const a of avatarAttachments) {
        if (!latestAvatarByUserId.has(a.entityId)) {
          latestAvatarByUserId.set(a.entityId, { kind: a.kind, storageKey: a.storageKey, url: a.url });
        }
      }
      const avatarUrlByUserId = new Map<string, string>();
      for (const [uid, avatar] of latestAvatarByUserId) {
        if (avatar.kind === "link" && avatar.url) avatarUrlByUserId.set(uid, avatar.url);
      }
      const fileAvatarEntries = Array.from(latestAvatarByUserId.entries()).filter(([, a]) => a.kind === "file" && a.storageKey);
      if (fileAvatarEntries.length > 0 && storage.isStorageConfigured()) {
        await Promise.all(
          fileAvatarEntries.map(async ([uid, a]) => {
            avatarUrlByUserId.set(uid, await storage.createPresignedDownloadUrl(a.storageKey!));
          }),
        );
      }

      const data = rows.map((row) => ({
        id: row.id,
        fullName: row.fullName,
        email: row.email,
        avatarUrl: avatarUrlByUserId.get(row.id) ?? null,
        roleId: row.roleId,
        roleName: row.roleName,
        departmentId: row.departmentId,
        departmentName: row.departmentName,
        accountStatus: row.mustChangePassword ? "invited" : "active",
        isArchived: row.archivedAt !== null,
        invitedByName: row.invitedByName,
        invitedAt: row.invitedAt,
      }));

      return { success: true, data, meta: { page, pageSize, total, reason: null } };
    },
  );

  // GET /tenant/team/:userId — single-member fetch backing the fullscreen User Profile page.
  // Self-view is always allowed (own profile via the header); viewing someone else's requires the
  // same team-management/visibility grant `/settings/team` itself is gated behind.
  fastify.get<{ Params: { userId: string } }>(
    "/tenant/team/:userId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { userId } = request.params;
      if (userId !== request.user!.id) {
        const allowed = await userHasAnyPermission(request.tenantDb, request.user!.id, [
          "manage_team_members",
          "team.edit",
          "team.view.all",
        ]);
        if (!allowed) {
          return reply.code(403).send({ success: false, message: "Forbidden" });
        }
      }

      const [row] = await request.tenantDb
        .select({
          id: users.id,
          fullName: users.fullName,
          email: users.email,
          mustChangePassword: users.mustChangePassword,
          archivedAt: users.archivedAt,
          departmentId: departments.id,
          departmentName: departments.name,
          roleId: roles.id,
          roleName: roles.name,
          invitedByName: inviter.fullName,
          invitedAt: users.createdAt,
        })
        .from(users)
        .leftJoin(departments, eq(departments.id, users.departmentId))
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .leftJoin(inviter, eq(inviter.id, users.invitedBy))
        .where(and(eq(users.id, userId), eq(users.tenantId, request.user!.tenantId)));

      if (!row) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // Same "newest ready attachment for this entity" resolution as course/course_author images
      // (tenant-course-routes.ts, tenant-attachment-routes.ts) — one current avatar per user.
      const [avatarAttachment] = await request.tenantDb
        .select({ kind: fileAttachments.kind, storageKey: fileAttachments.storageKey, url: fileAttachments.url })
        .from(fileAttachments)
        .where(and(eq(fileAttachments.entityType, "user_avatar"), eq(fileAttachments.entityId, userId), eq(fileAttachments.status, "ready")))
        .orderBy(desc(fileAttachments.createdAt))
        .limit(1);
      let avatarUrl: string | null = null;
      if (avatarAttachment) {
        if (avatarAttachment.kind === "link" && avatarAttachment.url) {
          avatarUrl = avatarAttachment.url;
        } else if (avatarAttachment.kind === "file" && avatarAttachment.storageKey && storage.isStorageConfigured()) {
          avatarUrl = await storage.createPresignedDownloadUrl(avatarAttachment.storageKey);
        }
      }

      return {
        success: true,
        data: {
          id: row.id,
          fullName: row.fullName,
          email: row.email,
          avatarUrl,
          roleId: row.roleId,
          roleName: row.roleName,
          departmentId: row.departmentId,
          departmentName: row.departmentName,
          accountStatus: row.mustChangePassword ? "invited" : "active",
          isArchived: row.archivedAt !== null,
          invitedByName: row.invitedByName,
          invitedAt: row.invitedAt,
        },
      };
    },
  );

  // PUT /tenant/users/:userId/profile-fields — self-service edit for the fullscreen User Profile
  // page's Phone/Address/LinkedIn fields. Deliberately NOT the generic `PUT
  // /tenant/custom-field-values` (tenant-form-routes.ts) — that route validates every non-system
  // field on the "member" form, so a tenant with an older, never-backfilled required field (e.g.
  // "Employee ID" on a pre-existing account) would block this save on a field the caller never
  // touched. Validates and writes only the fields actually submitted.
  fastify.put<{ Params: { userId: string }; Body: Record<string, unknown> }>(
    "/tenant/users/:userId/profile-fields",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { userId } = request.params;
      if (userId !== request.user!.id) {
        return reply.code(403).send({ success: false, message: "You can only edit your own profile." });
      }
      const values = request.body ?? {};
      const allFields = await getFormFields(request.tenantDb, "member");
      const submittedFields = allFields.filter((f) => Object.prototype.hasOwnProperty.call(values, f.fieldKey));
      const errors = validateCustomFieldValues(values, submittedFields);
      if (errors.length > 0) {
        return reply.code(422).send({ success: false, errors });
      }
      await writeCustomFieldValues(request.tenantDb, request.user!.tenantId, "member", userId, values, submittedFields);
      return reply.code(200).send({ success: true });
    },
  );

  fastify.post<{
    Body: {
      fullName?: string;
      email?: string;
      roleId?: string;
      departmentId?: string;
      customFieldValues?: Record<string, unknown>;
    };
  }>(
    "/tenant-auth/team",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("manage_team_members", "team.create"),
      ],
    },
    async (request, reply) => {
      const { fullName, email, roleId, departmentId, customFieldValues } = request.body ?? {};
      if (!fullName || !email || !roleId) {
        return reply.code(400).send({ success: false, message: "fullName, email, and roleId are required" });
      }

      const tenantId = request.user!.tenantId;

      const result = await createTeamMember(
        request.tenantDb,
        { tenantId, invitedByUserId: request.user!.id },
        { fullName, email, roleId, departmentId, customFieldValues },
      );

      if (!result.ok) {
        if (result.reason === "duplicate_email") {
          return reply.code(409).send({ success: false, message: result.message });
        }
        if (result.reason === "custom_field_invalid") {
          return reply.code(422).send({ success: false, errors: result.errors });
        }
        return reply.code(422).send({ success: false, message: result.message });
      }

      try {
        // research.md §6 — RLS-scoped read (tenant_isolation policy, 0009_rls_tenants.sql) through
        // the same request.tenantDb every other read in this file already uses; `tenants.name` isn't
        // otherwise available at this call site the way it already is in provision-tenant.ts.
        const [tenant] = await request.tenantDb
          .select({ name: tenants.name })
          .from(tenants)
          .where(eq(tenants.id, tenantId));
        await sendMemberInviteEmail(result.email, result.oneTimePassword, tenant.name);
      } catch (err) {
        request.log.error(err, "Failed to send team-member invite email");
      }

      return reply.code(201).send({ success: true, data: { id: result.id, email: result.email } });
    },
  );

  // POST /tenant-auth/team/bulk-import — CSV Bulk Import of Team Members. "Send N emails serially in
  // one request" fix: measured directly, 15 rows took 45.3s (every SMTP send hitting its own timeout,
  // one after another) — for any real-world CSV size the request would time out or get aborted client-
  // side even though every row had already committed independently in Postgres. Now mirrors the async-
  // job pattern `ai/assessment-generation-routes.ts` already established for the same *shape* of
  // problem (a slow one-shot server operation that shouldn't be tied to one HTTP request): create a
  // `team_import_jobs` row fast, reply `202` with `{ jobId }` immediately, do the actual row processing
  // and email sending in a detached background function (`runBulkImportJob` below) that the frontend
  // polls via the two `GET .../jobs*` routes below — durable regardless of whether the modal (or the
  // whole tab) is still open.
  fastify.post<{ Body: { rows?: BulkImportRowInput[] } }>(
    "/tenant-auth/team/bulk-import",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("manage_team_members", "team.create"),
      ],
    },
    async (request, reply) => {
      const rows = request.body?.rows ?? [];
      if (rows.length === 0) {
        return reply.code(422).send({ success: false, message: "No rows to import." });
      }
      if (rows.length > BULK_IMPORT_MAX_ROWS) {
        return reply.code(422).send({ success: false, message: `A single import supports up to ${BULK_IMPORT_MAX_ROWS} rows. Split this file and try again.` });
      }

      const tenantId = request.user!.tenantId;
      const invitedByUserId = request.user!.id;

      // Read up front, through the request's own (still-alive) connection — the background job can't
      // use `request.tenantDb` (see its own doc comment), so whatever it needs from this request must
      // be captured before replying.
      const [tenant] = await request.tenantDb.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));

      const [job] = await request.tenantDb
        .insert(teamImportJobs)
        .values({ tenantId, userId: invitedByUserId, status: "processing", totalRows: rows.length, processedRows: 0, results: [] })
        .returning({ id: teamImportJobs.id });

      reply.code(202).send({ success: true, data: { jobId: job.id } });

      // Detached — deliberately not awaited by the handler. Must NOT use `request.tenantDb`: that
      // connection commits and is released back to the pool the instant `reply.send()` fires above
      // (`plugins/tenant-context.ts`'s `onResponse` hook), so anything still running after the reply
      // would be operating on a connection that may already be gone. `runBulkImportJob` opens its own
      // connections via `withTenantConnection` instead. `.catch()` here is a last line of defense
      // against an unhandled rejection — the function's own top-level try/catch should already prevent
      // one, but this guarantees it regardless.
      runBulkImportJob({
        pool: fastify.pg.pool,
        logger: fastify.log,
        jobId: job.id,
        tenantId,
        invitedByUserId,
        tenantName: tenant.name,
        rows,
      }).catch((err) => fastify.log.error({ err, jobId: job.id }, "Bulk team import: background job rejected unexpectedly"));
    },
  );

  // GET /tenant-auth/team/bulk-import/jobs — the team list page's own "is an import still running"
  // check on mount, so closing the modal (or a full reload) never loses track of it. Scoped to the
  // tenant only (via RLS on `request.tenantDb`), not to `request.user!.id` — unlike the AI-generation
  // jobs list, a bulk import another admin started still affects the same team list every
  // `manage_team_members`/`team.create` holder is looking at, so it's worth surfacing to all of them.
  fastify.get<{ Querystring: { status?: string } }>(
    "/tenant-auth/team/bulk-import/jobs",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("manage_team_members", "team.create"),
      ],
    },
    async (request) => {
      const conditions = request.query.status ? [eq(teamImportJobs.status, request.query.status)] : [];
      const rows = await request.tenantDb
        .select({
          id: teamImportJobs.id,
          status: teamImportJobs.status,
          totalRows: teamImportJobs.totalRows,
          processedRows: teamImportJobs.processedRows,
          createdAt: teamImportJobs.createdAt,
        })
        .from(teamImportJobs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(teamImportJobs.createdAt))
        .limit(5);
      return { success: true, data: rows };
    },
  );

  // GET /tenant-auth/team/bulk-import/jobs/:jobId — the modal's own polling target while it's open,
  // and the list-page banner's polling target once a processing job's been discovered via the route
  // above. No explicit tenant check needed — `request.tenantDb` is RLS-bound to the caller's own
  // tenant, so a cross-tenant job id simply doesn't exist from this caller's point of view (the same
  // "RLS does the scoping" reasoning `execution-state-machine.ts`'s own doc comments rely on).
  fastify.get<{ Params: { jobId: string } }>(
    "/tenant-auth/team/bulk-import/jobs/:jobId",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("manage_team_members", "team.create"),
      ],
    },
    async (request, reply) => {
      const [job] = await request.tenantDb
        .select({
          status: teamImportJobs.status,
          totalRows: teamImportJobs.totalRows,
          processedRows: teamImportJobs.processedRows,
          results: teamImportJobs.results,
        })
        .from(teamImportJobs)
        .where(eq(teamImportJobs.id, request.params.jobId));
      if (!job) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }
      return { success: true, data: job };
    },
  );

  // PATCH /tenant/team/:userId — spec 013 (Add/Edit Team Member) US2, FR-006/FR-007. A capability
  // that did not exist in the product before this spec — editing a member's full name, role, and/or
  // department after invite-time creation. Org-wide only (Clarifications, 2026-07-08) — no
  // department-scoped edit tier.
  fastify.patch<{
    Params: { userId: string };
    Body: {
      fullName?: string;
      roleId?: string;
      departmentId?: string | null;
      customFieldValues?: Record<string, unknown>;
      archived?: boolean;
    };
  }>(
    "/tenant/team/:userId",
    {
      preHandler: [
        requireTenantUserSession(),
        requireAnyPermission("manage_team_members", "team.edit"),
      ],
    },
    async (request, reply) => {
      const { userId } = request.params;
      const { fullName, roleId, departmentId, customFieldValues, archived } = request.body ?? {};

      const [existing] = await request.tenantDb.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // research.md §1 — validated before any write, identical rules to POST.
      if (roleId !== undefined && !(await roleExists(request.tenantDb, roleId))) {
        return reply.code(422).send({ success: false, message: "Role not found" });
      }
      if (departmentId != null && !(await departmentIsActive(request.tenantDb, departmentId))) {
        return reply.code(422).send({ success: false, message: "Department not found or not active" });
      }

      // Archive capability (spec 013, HR feedback round) — a "full soft-delete", validated before
      // any write: never let a caller archive their own account (would lock them out mid-request),
      // and never archive someone still holding a department's Manager/Assistant Manager assignment
      // (that leadership role must be reassigned first, per direct product decision).
      if (archived === true) {
        if (userId === request.user!.id) {
          return reply.code(422).send({ success: false, message: "You cannot archive your own account." });
        }
        if (await isDepartmentLeader(request.tenantDb, userId)) {
          return reply.code(422).send({
            success: false,
            message: "This member is a department Manager or Assistant Manager. Reassign that role before archiving them.",
          });
        }
      }

      // Spec 013 US3, research.md §5 — validated before any write, same order as POST.
      const fields = customFieldValues ? await getFormFields(request.tenantDb, "member") : [];
      if (customFieldValues) {
        const errors = validateCustomFieldValues(customFieldValues, fields);
        if (errors.length > 0) {
          return reply.code(422).send({ success: false, errors });
        }
      }

      if (fullName !== undefined || departmentId !== undefined || archived !== undefined) {
        await request.tenantDb
          .update(users)
          .set({
            ...(fullName !== undefined ? { fullName } : {}),
            ...(departmentId !== undefined ? { departmentId } : {}),
            ...(archived !== undefined ? { archivedAt: archived ? new Date() : null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId));
      }

      // research.md §2 — a single-row update, preserving the "exactly one role per user" invariant
      // by construction rather than delete+insert.
      if (roleId !== undefined) {
        await request.tenantDb.update(userRoles).set({ roleId }).where(eq(userRoles.userId, userId));
      }

      if (customFieldValues) {
        await writeCustomFieldValues(request.tenantDb, request.user!.tenantId, "member", userId, customFieldValues, fields);
      }

      const [row] = await request.tenantDb
        .select({
          id: users.id,
          fullName: users.fullName,
          email: users.email,
          mustChangePassword: users.mustChangePassword,
          archivedAt: users.archivedAt,
          departmentId: departments.id,
          departmentName: departments.name,
          roleId: roles.id,
          roleName: roles.name,
          invitedByName: inviter.fullName,
          invitedAt: users.createdAt,
        })
        .from(users)
        .leftJoin(departments, eq(departments.id, users.departmentId))
        .innerJoin(userRoles, eq(userRoles.userId, users.id))
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .leftJoin(inviter, eq(inviter.id, users.invitedBy))
        .where(eq(users.id, userId));

      return reply.code(200).send({
        success: true,
        data: {
          id: row.id,
          fullName: row.fullName,
          email: row.email,
          roleId: row.roleId,
          roleName: row.roleName,
          departmentId: row.departmentId,
          departmentName: row.departmentName,
          accountStatus: row.mustChangePassword ? "invited" : "active",
          isArchived: row.archivedAt !== null,
          invitedByName: row.invitedByName,
          invitedAt: row.invitedAt,
        },
      });
    },
  );
};

/**
 * The slow part of bulk import — row processing and email sending, now a detached background
 * continuation instead of running inline inside the request. Each row still runs through its own
 * `withTenantConnection`-scoped connection (unchanged, already-correct logic) — critical correctness
 * point, unchanged from before this fix: `createTeamMember`'s duplicate-email path lets a real
 * Postgres unique-violation happen (caught internally, returned as a typed result rather than thrown),
 * and once any statement inside a transaction fails, Postgres marks that whole transaction aborted —
 * no further statement can run in it, even one whose own JS-level error was already handled. A
 * dedicated connection per row keeps one row's failure fully independent of every other row's outcome.
 *
 * The progress-recording write after each row (`recordRowProgress`) deliberately runs through its OWN
 * separate `withTenantConnection` call, never inside the same transaction as the row-processing one
 * above — for the exact same reason: if that row's own transaction hit a caught Postgres error, trying
 * to write the progress update in the same transaction would itself fail with "current transaction is
 * aborted", losing the very progress record meant to capture that row's failure.
 *
 * Always reaches `status: 'completed'` once every row has been attempted and every invite email
 * attempted — even if the loop itself throws unexpectedly partway through (the outer try/catch below
 * still marks the job completed afterward), so polling can never hang forever waiting on a job that
 * silently died. Per-row failure is normal and expected here, not a job-level failure — this table has
 * no `'failed'` status at all (see `team-import.ts`'s own doc comment).
 */
async function runBulkImportJob({
  pool,
  logger,
  jobId,
  tenantId,
  invitedByUserId,
  tenantName,
  rows,
}: {
  pool: Pool;
  logger: FastifyBaseLogger;
  jobId: string;
  tenantId: string;
  invitedByUserId: string;
  tenantName: string;
  rows: BulkImportRowInput[];
}): Promise<void> {
  const invitesToSend: { email: string; oneTimePassword: string }[] = [];

  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = row.rowNumber ?? i + 1;
      const fullName = row.fullName?.trim();
      const email = row.email?.trim();
      const roleName = row.roleName?.trim();

      let resultEntry: BulkImportResultEntry;

      // Defense in depth — the client's own preview step already filters these out, but this
      // endpoint never trusts that; a malformed row here is a real per-row error, not something that
      // aborts the rest of the batch.
      if (!fullName || !email || !roleName) {
        resultEntry = { row: rowNumber, email: email ?? "", status: "error", message: "Full name, email, and role are required." };
      } else {
        try {
          const rowResult = await withTenantConnection(pool, tenantId, async (tenantDb) => {
            const role = await findRoleByName(tenantDb, roleName);
            if (!role) {
              return { ok: false as const, message: `Role "${roleName}" not found — check spelling or create it first in Settings → Roles.` };
            }

            let departmentId: string | undefined;
            if (row.departmentName?.trim()) {
              const department = await findDepartmentByName(tenantDb, row.departmentName.trim());
              if (!department) {
                return {
                  ok: false as const,
                  message: `Department "${row.departmentName.trim()}" not found or not active — check spelling or create it first in Settings → Departments.`,
                };
              }
              departmentId = department.id;
            }

            const created = await createTeamMember(
              tenantDb,
              { tenantId, invitedByUserId },
              { fullName, email, roleId: role.id, departmentId, customFieldValues: row.customFieldValues },
            );
            if (!created.ok) {
              return { ok: false as const, message: created.message };
            }
            return { ok: true as const, email: created.email, oneTimePassword: created.oneTimePassword };
          });

          if (!rowResult.ok) {
            resultEntry = { row: rowNumber, email, status: "error", message: rowResult.message };
          } else {
            resultEntry = { row: rowNumber, email: rowResult.email, status: "created" };
            invitesToSend.push({ email: rowResult.email, oneTimePassword: rowResult.oneTimePassword });
          }
        } catch (err) {
          // An unexpected failure (not one of createTeamMember's own typed results) — still recorded
          // as a per-row error rather than aborting the rest of the batch.
          logger.error({ err, rowNumber }, "Bulk team import: row failed unexpectedly");
          resultEntry = { row: rowNumber, email, status: "error", message: "Something went wrong importing this row." };
        }
      }

      await recordRowProgress(pool, tenantId, jobId, resultEntry).catch((err) =>
        logger.error({ err, jobId, rowNumber }, "Bulk team import: failed to record row progress"),
      );
    }
  } catch (err) {
    logger.error({ err, jobId }, "Bulk team import: row-processing loop failed unexpectedly");
  }

  // Sent after every row has been processed — small concurrent batches rather than one at a time (see
  // `EMAIL_CONCURRENCY`'s own doc comment for why). Best-effort per email either way: a failed send
  // must never retroactively mark an already-created row as failed — `sendMemberInviteEmail` itself
  // never throws (mail/send-mail.ts's `sendMail` catches and logs internally), the `.catch()` here is
  // defense in depth only.
  for (let i = 0; i < invitesToSend.length; i += EMAIL_CONCURRENCY) {
    const batch = invitesToSend.slice(i, i + EMAIL_CONCURRENCY);
    await Promise.all(
      batch.map((invite) =>
        sendMemberInviteEmail(invite.email, invite.oneTimePassword, tenantName).catch((err) =>
          logger.error(err, "Failed to send team-member invite email (bulk import)"),
        ),
      ),
    );
  }

  await withTenantConnection(pool, tenantId, (tenantDb) =>
    tenantDb.update(teamImportJobs).set({ status: "completed", updatedAt: new Date() }).where(eq(teamImportJobs.id, jobId)),
  ).catch((err) => logger.error({ err, jobId }, "Bulk team import: failed to mark job completed"));
}

/** Appends one row's outcome to the job's `results` array and increments `processedRows` by exactly
 * one — always through its own fresh connection (see `runBulkImportJob`'s own doc comment on why it
 * can never share a transaction with that row's own processing). Uses a raw `||` jsonb-concat plus an
 * arithmetic increment, both computed server-side in the same statement, so concurrent-looking calls
 * (there aren't any today — rows are processed sequentially — but nothing here assumes that) can never
 * clobber each other the way a read-modify-write from the application side could. */
async function recordRowProgress(pool: Pool, tenantId: string, jobId: string, result: BulkImportResultEntry): Promise<void> {
  await withTenantConnection(pool, tenantId, (tenantDb) =>
    tenantDb
      .update(teamImportJobs)
      .set({
        processedRows: sql`${teamImportJobs.processedRows} + 1`,
        results: sql`${teamImportJobs.results} || ${JSON.stringify([result])}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(teamImportJobs.id, jobId)),
  );
}

export default tenantTeamRoutes;
