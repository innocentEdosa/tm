import type { FastifyPluginAsync } from "fastify";
import { alias } from "drizzle-orm/pg-core";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { requireTenantUserSession } from "./require-tenant-user-session";
import { requireAnyPermission, userHasAnyPermission } from "../permissions/require-permission";
import { resolveTeamVisibilityScope } from "./team-visibility";
import { roleExists, departmentIsActive, isDepartmentLeader } from "./team-write-validation";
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
import { createTeamMember } from "./create-team-member";
import { normalizePhone } from "./identifier";
import { sendMemberInviteEmail } from "./mailer";
import { generateOneTimePassword, otpExpiryFromNow } from "./otp";
import { hashPassword } from "../platform-auth/password";
import { sendInviteSms, type InviteSmsOutcome } from "./invite-links";
import { canSendInvite } from "../messaging/registry";
import { runBulkImportJob, BULK_IMPORT_MAX_ROWS, type BulkImportRowInput } from "./bulk-import-job-runner";

const DEFAULT_PAGE_SIZE = 25;
const inviter = alias(users, "inviter");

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
        conditions.push(or(ilike(users.fullName, term), ilike(users.email, term), ilike(users.phone, term))!);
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
          phone: users.phone,
          phoneVerifiedAt: users.phoneVerifiedAt,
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
        phone: row.phone,
        phoneVerified: row.phoneVerifiedAt !== null,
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
          phone: users.phone,
          phoneVerifiedAt: users.phoneVerifiedAt,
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
          // Sign-in phone (distinct from the free-text "Phone Number" profile field). Already scoped above to
          // the member themself or someone holding a team-management grant.
          phone: row.phone,
          phoneVerified: row.phoneVerifiedAt !== null,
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
      phone?: string;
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
      const { fullName, email, roleId, departmentId, customFieldValues, phone } = request.body ?? {};
      if (!fullName || !roleId || (!email?.trim() && !phone?.trim())) {
        return reply.code(400).send({ success: false, message: "fullName, roleId, and an email address or phone number are required" });
      }

      const tenantId = request.user!.tenantId;

      const result = await createTeamMember(
        request.tenantDb,
        { tenantId, invitedByUserId: request.user!.id },
        { fullName, email, roleId, departmentId, customFieldValues, phone },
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

      let inviteSms: InviteSmsOutcome | "not_applicable" = "not_applicable";
      try {
        // research.md §6 — RLS-scoped read (tenant_isolation policy, 0009_rls_tenants.sql) through
        // the same request.tenantDb every other read in this file already uses; `tenants.name` isn't
        // otherwise available at this call site the way it already is in provision-tenant.ts.
        const [tenant] = await request.tenantDb
          .select({ name: tenants.name, subdomain: tenants.subdomain })
          .from(tenants)
          .where(eq(tenants.id, tenantId));
        if (result.email) {
          await sendMemberInviteEmail(result.email, result.oneTimePassword, tenant.name, tenant.subdomain);
        }
        // A brand-new member is by definition unverified, so a phone number gets the SMS link (phone-only
        // staff have no other way in). Failure never fails the create — it's reported for the admin.
        if (result.phone) {
          const [actor] = await request.tenantDb.select({ fullName: users.fullName }).from(users).where(eq(users.id, request.user!.id));
          inviteSms = await sendInviteSms(
            request.tenantDb,
            { tenantId, userId: result.id, phone: result.phone, inviterName: actor?.fullName ?? tenant.name, companyName: tenant.name, subdomain: tenant.subdomain },
            request.log,
          );
        }
      } catch (err) {
        request.log.error(err, "Failed to send team-member invite");
      }

      return reply.code(201).send({ success: true, data: { id: result.id, email: result.email, inviteSms } });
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
      const [tenant] = await request.tenantDb.select({ name: tenants.name, subdomain: tenants.subdomain }).from(tenants).where(eq(tenants.id, tenantId));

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
        tenantSubdomain: tenant.subdomain,
        rows,
      }).catch((err) => fastify.log.error({ err, jobId: job.id }, "Bulk team import: background job rejected unexpectedly"));
      // The handler already called `reply.send(...)` above, so it must hand the reply back — otherwise
      // Fastify treats the undefined return value as a second send once an `onSend` hook is async
      // (the tenant-context plugin commits the request's transaction there).
      return reply;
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
      phone?: string | null;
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
      const { fullName, roleId, departmentId, customFieldValues, archived, phone } = request.body ?? {};

      const [existing] = await request.tenantDb
        .select({
          id: users.id,
          email: users.email,
          phone: users.phone,
          phoneVerifiedAt: users.phoneVerifiedAt,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId));
      if (!existing) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      // Sign-in phone: an admin may record one (unverified until the member proves it) but may never replace or
      // clear a number the member has already VERIFIED — changing that needs the member's own re-authentication
      // (tenant-auth/phone-routes.ts). Same value re-submitted is a no-op.
      let phoneUpdate: { phone: string | null; phoneVerifiedAt: Date | null } | undefined;
      if (phone !== undefined) {
        const next = phone === null || phone.trim() === "" ? null : normalizePhone(phone);
        if (phone !== null && phone.trim() !== "" && !next) {
          return reply.code(422).send({ success: false, message: "Phone number must be a valid number including the country code, e.g. +2348012345678" });
        }
        if (next !== existing.phone) {
          if (existing.phoneVerifiedAt) {
            return reply.code(409).send({
              success: false,
              message: "This member's phone number is verified. They can change it from their own profile.",
            });
          }
          if (next === null && !existing.email) {
            return reply.code(422).send({ success: false, message: "This member has no email address, so their phone number can't be removed." });
          }
          phoneUpdate = { phone: next, phoneVerifiedAt: null };
        }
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

      if (fullName !== undefined || departmentId !== undefined || archived !== undefined || phoneUpdate !== undefined) {
        await request.tenantDb
          .update(users)
          .set({
            ...(phoneUpdate ?? {}),
            ...(fullName !== undefined ? { fullName } : {}),
            ...(departmentId !== undefined ? { departmentId } : {}),
            ...(archived !== undefined ? { archivedAt: archived ? new Date() : null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId));
      }

      // The member hasn't activated their account yet (still on the one-time password) and now has a new
      // number → text them the verify-and-set-password link. An already-activated member is left alone: they
      // verify the number themselves from their profile. Failure never fails the save.
      let inviteSms: InviteSmsOutcome | "not_applicable" = "not_applicable";
      if (phoneUpdate?.phone && existing.mustChangePassword) {
        try {
          const [tenant] = await request.tenantDb
            .select({ name: tenants.name, subdomain: tenants.subdomain })
            .from(tenants)
            .where(eq(tenants.id, request.user!.tenantId));
          const [actor] = await request.tenantDb.select({ fullName: users.fullName }).from(users).where(eq(users.id, request.user!.id));
          inviteSms = await sendInviteSms(
            request.tenantDb,
            { tenantId: request.user!.tenantId, userId, phone: phoneUpdate.phone, inviterName: actor?.fullName ?? tenant.name, companyName: tenant.name, subdomain: tenant.subdomain },
            request.log,
          );
        } catch (err) {
          request.log.error(err, "Failed to send phone invite");
        }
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
          inviteSms,
        },
      });
    },
  );

  // GET /tenant-auth/team/invite-sms-status — lets the UI (bulk import) say how many texts will go out and
  // warn up front when no SMS provider can send them.
  fastify.get(
    "/tenant-auth/team/invite-sms-status",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("manage_team_members", "team.create")] },
    async () => ({ success: true, data: { available: canSendInvite() } }),
  );

  // POST /tenant/team/:userId/resend-phone-invite — re-texts the verify-and-set-password link to a member who
  // hasn't activated yet (the first SMS failed or the link expired). Replaces any earlier unused link.
  fastify.post<{ Params: { userId: string } }>(
    "/tenant/team/:userId/resend-phone-invite",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("manage_team_members", "team.edit")] },
    async (request, reply) => {
      const { userId } = request.params;
      const tenantId = request.user!.tenantId;
      const [target] = await request.tenantDb
        .select({ phone: users.phone, mustChangePassword: users.mustChangePassword, archivedAt: users.archivedAt })
        .from(users)
        .where(eq(users.id, userId));
      if (!target) return reply.code(404).send({ success: false, message: "Not found" });
      if (!target.phone || !target.mustChangePassword || target.archivedAt) {
        return reply.code(409).send({ success: false, message: "This member has no pending phone invitation to resend." });
      }
      const [tenant] = await request.tenantDb
        .select({ name: tenants.name, subdomain: tenants.subdomain })
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      const [actor] = await request.tenantDb.select({ fullName: users.fullName }).from(users).where(eq(users.id, request.user!.id));
      const outcome = await sendInviteSms(
        request.tenantDb,
        { tenantId, userId, phone: target.phone, inviterName: actor?.fullName ?? tenant.name, companyName: tenant.name, subdomain: tenant.subdomain },
        request.log,
      );
      if (outcome === "unavailable") {
        return reply.code(503).send({ success: false, message: "Text messages can't be sent right now. Check your SMS provider settings." });
      }
      if (outcome === "failed") {
        return reply.code(502).send({ success: false, message: "The text message couldn't be delivered. Try again shortly." });
      }
      return reply.code(200).send({ success: true });
    },
  );

  // POST /tenant/team/:userId/resend-invite — re-sends the invitation to a member who hasn't activated yet,
  // on every channel they have: a fresh one-time-password email (replacing the earlier one) and, with a
  // phone number, the verify-and-set-password text link. Each channel reports its own outcome.
  fastify.post<{ Params: { userId: string } }>(
    "/tenant/team/:userId/resend-invite",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("manage_team_members", "team.edit")] },
    async (request, reply) => {
      const { userId } = request.params;
      const tenantId = request.user!.tenantId;
      const [target] = await request.tenantDb
        .select({ email: users.email, phone: users.phone, mustChangePassword: users.mustChangePassword, archivedAt: users.archivedAt })
        .from(users)
        .where(eq(users.id, userId));
      if (!target) return reply.code(404).send({ success: false, message: "Not found" });
      if (!target.mustChangePassword || target.archivedAt) {
        return reply.code(409).send({ success: false, message: "This member has already activated their account." });
      }
      const [tenant] = await request.tenantDb
        .select({ name: tenants.name, subdomain: tenants.subdomain })
        .from(tenants)
        .where(eq(tenants.id, tenantId));

      let email: "sent" | "failed" | "not_applicable" = "not_applicable";
      if (target.email) {
        try {
          const oneTimePassword = generateOneTimePassword();
          await request.tenantDb
            .update(users)
            .set({ passwordHash: await hashPassword(oneTimePassword), otpExpiresAt: otpExpiryFromNow() })
            .where(eq(users.id, userId));
          await sendMemberInviteEmail(target.email, oneTimePassword, tenant.name, tenant.subdomain);
          email = "sent";
        } catch (err) {
          request.log.error(err, "Failed to resend team-member invite email");
          email = "failed";
        }
      }

      let sms: InviteSmsOutcome | "not_applicable" = "not_applicable";
      if (target.phone) {
        const [actor] = await request.tenantDb.select({ fullName: users.fullName }).from(users).where(eq(users.id, request.user!.id));
        sms = await sendInviteSms(
          request.tenantDb,
          { tenantId, userId, phone: target.phone, inviterName: actor?.fullName ?? tenant.name, companyName: tenant.name, subdomain: tenant.subdomain },
          request.log,
        );
      }

      const anySent = email === "sent" || sms === "sent";
      if (!anySent) {
        return reply.code(502).send({ success: false, message: "The invitation couldn't be sent. Check your email and SMS settings and try again.", data: { email, sms } });
      }
      return reply.code(200).send({ success: true, data: { email, sms } });
    },
  );
};


export default tenantTeamRoutes;
