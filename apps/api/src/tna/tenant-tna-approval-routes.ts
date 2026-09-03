import type { FastifyPluginAsync } from "fastify";
import { eq, and, asc } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission, listUsersWithPermission } from "../permissions/require-permission";
import { tnaResponses } from "../db/schema/tna-responses";
import { tnaResponseApprovers } from "../db/schema/tna-response-approvers";
import { tnaResponseComments } from "../db/schema/tna-response-comments";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaExercises } from "../db/schema/tna-exercises";
import { users } from "../db/schema/users";
import { createNotification, createNotifications, truncateForNotification } from "../notifications/notification-service";
import { isResponseApproverOrManager, recomputeResponseApprovalStatus } from "./tna-shared";
import type { Db } from "../db/client";

interface ResponseContext {
  status: string;
  assignmentId: string;
  assignmentUserId: string;
  exerciseId: string;
  exerciseTitle: string;
  exerciseCreatedByUserId: string | null;
}

/** Every route below needs the same handful of facts about a response's parent assignment/exercise
 * (to build `actionUrl`, to know who its author is, to word a notification) — one shared join
 * instead of each route re-deriving it. Returns `null` if `responseId` doesn't exist at all (a
 * route turns that into 404, same as everywhere else). */
async function getResponseContext(tenantDb: Db, responseId: string): Promise<ResponseContext | null> {
  const [row] = await tenantDb
    .select({
      status: tnaResponses.status,
      assignmentId: tnaAssignments.id,
      assignmentUserId: tnaAssignments.userId,
      exerciseId: tnaExercises.id,
      exerciseTitle: tnaExercises.title,
      exerciseCreatedByUserId: tnaExercises.createdByUserId,
    })
    .from(tnaResponses)
    .innerJoin(tnaAssignments, eq(tnaAssignments.id, tnaResponses.tnaAssignmentId))
    .innerJoin(tnaExercises, eq(tnaExercises.id, tnaAssignments.tnaExerciseId))
    .where(eq(tnaResponses.id, responseId));
  return row ?? null;
}

function responseActionUrl(ctx: Pick<ResponseContext, "exerciseId" | "assignmentId">): string {
  return `/strategy/training-needs-analysis/${ctx.exerciseId}/assignments/${ctx.assignmentId}`;
}

async function listApproverUserIds(tenantDb: Db, responseId: string): Promise<string[]> {
  const rows = await tenantDb.select({ userId: tnaResponseApprovers.userId }).from(tnaResponseApprovers).where(eq(tnaResponseApprovers.responseId, responseId));
  return rows.map((r) => r.userId);
}

/**
 * Approval workflow for individual TNA responses — a response can require any number of assigned
 * approvers (`tna_response_approvers`) and is only fully `approved` once every one of them has
 * individually approved it (`recomputeResponseApprovalStatus`, tna-shared.ts). Approvers and admins
 * can also leave threaded comments (`tna_response_comments`), a separate concern from the approve
 * decision itself.
 *
 * Assigning/unassigning approvers (and reopening an approved response) is `tna.manage` only.
 * Viewing a response's approvers/comments, posting a comment, and approving are each allowed for
 * either a `tna.manage` holder OR the caller being themself one of that response's assigned
 * approvers (`isResponseApproverOrManager`) — this is what lets someone with no TNA permission at
 * all (e.g. a CEO assigned to review one response) still reach it, purely via the notification
 * link they were sent. Every one of those routes 404s (never 403s) when neither applies, matching
 * this codebase's "you can't see this exists" convention for that distinction.
 */
const tenantTnaApprovalRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /tenant/tna-responses/:responseId/approvers — list this response's assigned approvers and
  // their state (waiting, or approved + when).
  fastify.get<{ Params: { responseId: string } }>(
    "/tenant/tna-responses/:responseId/approvers",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await isResponseApproverOrManager(request.tenantDb, request.user!.id, responseId))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const rows = await request.tenantDb
        .select({
          userId: tnaResponseApprovers.userId,
          userName: users.fullName,
          assignedAt: tnaResponseApprovers.assignedAt,
          approvedAt: tnaResponseApprovers.approvedAt,
        })
        .from(tnaResponseApprovers)
        .innerJoin(users, eq(users.id, tnaResponseApprovers.userId))
        .where(eq(tnaResponseApprovers.responseId, responseId))
        .orderBy(asc(tnaResponseApprovers.assignedAt));

      return {
        success: true,
        data: rows.map((r) => ({
          userId: r.userId,
          userName: r.userName,
          assignedAt: r.assignedAt.toISOString(),
          approvedAt: r.approvedAt ? r.approvedAt.toISOString() : null,
        })),
      };
    },
  );

  // POST /tenant/tna-responses/:responseId/approvers — assign one approver. tna.manage only.
  fastify.post<{ Params: { responseId: string }; Body: { userId?: string } }>(
    "/tenant/tna-responses/:responseId/approvers",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });
      // A draft response (the participant hasn't finished filling it in yet) can't be routed for
      // approval — there's nothing final to review yet.
      if (ctx.status !== "submitted") {
        return reply.code(422).send({ success: false, message: "Only a submitted response can have approvers assigned." });
      }

      const userId = request.body?.userId;
      if (!userId) return reply.code(400).send({ success: false, message: "userId is required" });

      const [user] = await request.tenantDb.select({ id: users.id, fullName: users.fullName, archivedAt: users.archivedAt }).from(users).where(eq(users.id, userId));
      if (!user) return reply.code(422).send({ success: false, message: "User not found" });
      if (user.archivedAt) return reply.code(422).send({ success: false, message: "This user has been deactivated and cannot be assigned." });

      const [existing] = await request.tenantDb
        .select({ id: tnaResponseApprovers.id })
        .from(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)));
      if (existing) return reply.code(409).send({ success: false, message: "This person is already an approver on this response." });

      const [created] = await request.tenantDb
        .insert(tnaResponseApprovers)
        .values({ tenantId: request.user!.tenantId, responseId, userId, assignedByUserId: request.user!.id })
        .returning();

      const approvalStatus = await recomputeResponseApprovalStatus(request.tenantDb, responseId);

      try {
        await createNotification(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientId: userId,
          type: "tna_approval_requested",
          title: "Training Needs Analysis response needs your approval",
          message: `You've been asked to review a response to "${truncateForNotification(ctx.exerciseTitle)}".`,
          metadata: { entityType: "tna_response", entityId: responseId },
          actionUrl: responseActionUrl(ctx),
        });
      } catch (err) {
        console.error("Failed to create TNA approval-requested notification:", err);
      }

      return reply.code(201).send({
        success: true,
        data: { userId, userName: user.fullName, assignedAt: created.assignedAt.toISOString(), approvedAt: null, approvalStatus },
      });
    },
  );

  // DELETE /tenant/tna-responses/:responseId/approvers/:userId — unassign an approver. tna.manage
  // only. Allowed even on an already-approved approver — if requirements change, recomputing the
  // response's approvalStatus from whoever's left is more honest than refusing the removal.
  fastify.delete<{ Params: { responseId: string; userId: string } }>(
    "/tenant/tna-responses/:responseId/approvers/:userId",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { responseId, userId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });

      const deleted = await request.tenantDb
        .delete(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)))
        .returning({ id: tnaResponseApprovers.id });
      if (deleted.length === 0) return reply.code(404).send({ success: false, message: "Not found" });

      const approvalStatus = await recomputeResponseApprovalStatus(request.tenantDb, responseId);
      return { success: true, data: { approvalStatus } };
    },
  );

  // POST /tenant/tna-responses/:responseId/approvers/:userId/approve — one approver's own
  // attestation. The caller must BE :userId — an admin can never approve on someone else's behalf,
  // even with tna.manage, so this deliberately has no requireAnyPermission preHandler at all.
  fastify.post<{ Params: { responseId: string; userId: string } }>(
    "/tenant/tna-responses/:responseId/approvers/:userId/approve",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { responseId, userId } = request.params;
      // Mismatched :userId means the caller is trying to approve on someone else's behalf —
      // treated identically to "you aren't an assigned approver here" below (404, not 403), so
      // this never confirms whether the OTHER user is actually assigned.
      if (request.user!.id !== userId) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const [approverRow] = await request.tenantDb
        .select({ id: tnaResponseApprovers.id, approvedAt: tnaResponseApprovers.approvedAt })
        .from(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)));
      if (!approverRow) return reply.code(404).send({ success: false, message: "Not found" });
      if (approverRow.approvedAt) return reply.code(409).send({ success: false, message: "Already approved." });

      await request.tenantDb.update(tnaResponseApprovers).set({ approvedAt: new Date() }).where(eq(tnaResponseApprovers.id, approverRow.id));
      const approvalStatus = await recomputeResponseApprovalStatus(request.tenantDb, responseId);

      if (approvalStatus === "approved") {
        const ctx = await getResponseContext(request.tenantDb, responseId);
        if (ctx) {
          const managers = await listUsersWithPermission(request.tenantDb, "tna.manage");
          const recipientIds = new Set<string>(managers.map((m) => m.id));
          if (recipientIds.size === 0 && ctx.exerciseCreatedByUserId) recipientIds.add(ctx.exerciseCreatedByUserId);
          if (ctx.assignmentUserId) recipientIds.add(ctx.assignmentUserId);
          try {
            await createNotifications(request.tenantDb, {
              tenantId: request.user!.tenantId,
              recipientIds: Array.from(recipientIds),
              type: "tna_response_approved",
              title: "Training Needs Analysis response fully approved",
              message: `A response to "${truncateForNotification(ctx.exerciseTitle)}" has been approved by every assigned approver.`,
              metadata: { entityType: "tna_response", entityId: responseId },
              actionUrl: responseActionUrl(ctx),
            });
          } catch (err) {
            console.error("Failed to create TNA response-approved notifications:", err);
          }
        }
      }

      return { success: true, data: { approvalStatus } };
    },
  );

  // POST /tenant/tna-responses/:responseId/reopen — tna.manage only, never the approver's own
  // action (unlike approve above). Discards every existing approval so the point is fresh
  // sign-off, not honoring stale ones — the approver list itself (who's expected to review) is
  // left untouched.
  fastify.post<{ Params: { responseId: string } }>(
    "/tenant/tna-responses/:responseId/reopen",
    { preHandler: [requireTenantUserSession(), requireAnyPermission("tna.manage")] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });

      const [current] = await request.tenantDb.select({ approvalStatus: tnaResponses.approvalStatus }).from(tnaResponses).where(eq(tnaResponses.id, responseId));
      if (!current || current.approvalStatus !== "approved") {
        return reply.code(409).send({ success: false, message: "Only a fully approved response can be reopened for review." });
      }

      const approverIds = await listApproverUserIds(request.tenantDb, responseId);

      await request.tenantDb.update(tnaResponseApprovers).set({ approvedAt: null }).where(eq(tnaResponseApprovers.responseId, responseId));
      await request.tenantDb
        .update(tnaResponses)
        .set({ reopenedAt: new Date(), reopenedByUserId: request.user!.id, updatedAt: new Date() })
        .where(eq(tnaResponses.id, responseId));

      const approvalStatus = await recomputeResponseApprovalStatus(request.tenantDb, responseId);

      try {
        await createNotifications(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientIds: approverIds,
          type: "tna_response_reopened",
          title: "Training Needs Analysis response reopened for review",
          message: `A response to "${truncateForNotification(ctx.exerciseTitle)}" you approved has been reopened — please review it again.`,
          metadata: { entityType: "tna_response", entityId: responseId },
          actionUrl: responseActionUrl(ctx),
        });
      } catch (err) {
        console.error("Failed to create TNA response-reopened notifications:", err);
      }

      return { success: true, data: { approvalStatus } };
    },
  );

  // GET /tenant/tna-responses/:responseId/comments — flat list (parentCommentId null = top-level);
  // the client groups replies under their parent. Only one level of nesting exists.
  fastify.get<{ Params: { responseId: string } }>(
    "/tenant/tna-responses/:responseId/comments",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await isResponseApproverOrManager(request.tenantDb, request.user!.id, responseId))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const rows = await request.tenantDb
        .select({
          id: tnaResponseComments.id,
          authorUserId: tnaResponseComments.authorUserId,
          authorName: users.fullName,
          parentCommentId: tnaResponseComments.parentCommentId,
          body: tnaResponseComments.body,
          createdAt: tnaResponseComments.createdAt,
        })
        .from(tnaResponseComments)
        .innerJoin(users, eq(users.id, tnaResponseComments.authorUserId))
        .where(eq(tnaResponseComments.responseId, responseId))
        .orderBy(asc(tnaResponseComments.createdAt));

      return {
        success: true,
        data: rows.map((r) => ({
          id: r.id,
          authorUserId: r.authorUserId,
          authorName: r.authorName,
          parentCommentId: r.parentCommentId,
          body: r.body,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );

  // POST /tenant/tna-responses/:responseId/comments — { body, parentCommentId? }. A top-level
  // comment notifies every assigned approver except its own author; a reply notifies the parent
  // comment's author plus every assigned approver, except whoever just posted it (never notify
  // yourself).
  fastify.post<{ Params: { responseId: string }; Body: { body?: string; parentCommentId?: string | null } }>(
    "/tenant/tna-responses/:responseId/comments",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });
      if (!(await isResponseApproverOrManager(request.tenantDb, request.user!.id, responseId))) {
        return reply.code(404).send({ success: false, message: "Not found" });
      }

      const body = request.body?.body?.trim();
      if (!body) return reply.code(400).send({ success: false, message: "body is required" });

      const parentCommentId = request.body?.parentCommentId || null;
      let parentAuthorId: string | null = null;
      if (parentCommentId) {
        const [parent] = await request.tenantDb
          .select({ id: tnaResponseComments.id, authorUserId: tnaResponseComments.authorUserId, parentCommentId: tnaResponseComments.parentCommentId, responseId: tnaResponseComments.responseId })
          .from(tnaResponseComments)
          .where(eq(tnaResponseComments.id, parentCommentId));
        if (!parent || parent.responseId !== responseId) return reply.code(422).send({ success: false, message: "Parent comment not found." });
        if (parent.parentCommentId !== null) return reply.code(422).send({ success: false, message: "Can't reply to a reply." });
        parentAuthorId = parent.authorUserId;
      }

      const [created] = await request.tenantDb
        .insert(tnaResponseComments)
        .values({ tenantId: request.user!.tenantId, responseId, authorUserId: request.user!.id, parentCommentId, body })
        .returning();

      const approverIds = await listApproverUserIds(request.tenantDb, responseId);
      const recipientIds = new Set<string>(approverIds);
      if (parentAuthorId) recipientIds.add(parentAuthorId);
      recipientIds.delete(request.user!.id);

      if (recipientIds.size > 0) {
        try {
          await createNotifications(request.tenantDb, {
            tenantId: request.user!.tenantId,
            recipientIds: Array.from(recipientIds),
            type: "tna_response_commented",
            title: parentCommentId ? "New reply on a Training Needs Analysis response" : "New comment on a Training Needs Analysis response",
            message: `${truncateForNotification(body, 120)}`,
            metadata: { entityType: "tna_response", entityId: responseId },
            actionUrl: responseActionUrl(ctx),
          });
        } catch (err) {
          console.error("Failed to create TNA response comment notifications:", err);
        }
      }

      return reply.code(201).send({
        success: true,
        data: {
          id: created.id,
          authorUserId: created.authorUserId,
          parentCommentId: created.parentCommentId,
          body: created.body,
          createdAt: created.createdAt.toISOString(),
        },
      });
    },
  );
};

export default tenantTnaApprovalRoutes;
