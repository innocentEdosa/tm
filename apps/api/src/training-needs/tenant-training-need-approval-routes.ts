import type { FastifyPluginAsync } from "fastify";
import { eq, and, asc } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { userHasAnyPermission } from "../permissions/require-permission";
import { trainingNeeds } from "../db/schema/training-needs";
import { trainingNeedApprovers } from "../db/schema/training-need-approvers";
import { trainingNeedComments } from "../db/schema/training-need-comments";
import { users } from "../db/schema/users";
import { createNotification, createNotifications, truncateForNotification } from "../notifications/notification-service";
import {
  canDiscussTrainingNeed,
  canManageTrainingNeedApprovals,
  recomputeTrainingNeedApproval,
} from "./training-need-approval-shared";
import { runInSavepoint } from "../db/run-in-savepoint";
import type { Db } from "../db/client";

interface TrainingNeedContext {
  id: string;
  title: string;
  status: string;
  createdByUserId: string | null;
}

async function getContext(tenantDb: Db, trainingNeedId: string): Promise<TrainingNeedContext | null> {
  const [row] = await tenantDb
    .select({ id: trainingNeeds.id, title: trainingNeeds.title, status: trainingNeeds.status, createdByUserId: trainingNeeds.createdByUserId })
    .from(trainingNeeds)
    .where(eq(trainingNeeds.id, trainingNeedId));
  return row ?? null;
}

const actionUrl = (id: string) => `/learning/training-requests/${id}`;
const notFound = { success: false, message: "Not found" };

async function listApproverUserIds(tenantDb: Db, trainingNeedId: string): Promise<string[]> {
  const rows = await tenantDb.select({ userId: trainingNeedApprovers.userId }).from(trainingNeedApprovers).where(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId));
  return rows.map((r) => r.userId);
}

/**
 * Multi-approver workflow and threaded comments for training requests — mirrors the TNA response
 * workflow (`tna/tenant-tna-approval-routes.ts`). A request can have any number of assigned approvers
 * and is `approved` only once every one has individually approved it. Assigning/unassigning approvers
 * and reopening need `training_request.manage.all` or `training_request.approve`. Viewing approvers,
 * approving and commenting are open to those same holders or to an assigned approver; the request's
 * creator can additionally read and join the discussion. Anyone else gets 404 (never 403).
 */
const tenantTrainingNeedApprovalRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Params: { trainingNeedId: string } }>(
    "/tenant/training-needs/:trainingNeedId/approvers",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canDiscussTrainingNeed(request.tenantDb, request.user!.id, ctx))) return reply.code(404).send(notFound);

      const rows = await request.tenantDb
        .select({
          userId: trainingNeedApprovers.userId,
          userName: users.fullName,
          assignedAt: trainingNeedApprovers.assignedAt,
          approvedAt: trainingNeedApprovers.approvedAt,
        })
        .from(trainingNeedApprovers)
        .innerJoin(users, eq(users.id, trainingNeedApprovers.userId))
        .where(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId))
        .orderBy(asc(trainingNeedApprovers.assignedAt));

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

  fastify.post<{ Params: { trainingNeedId: string }; Body: { userId?: string } }>(
    "/tenant/training-needs/:trainingNeedId/approvers",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canManageTrainingNeedApprovals(request.tenantDb, request.user!.id))) return reply.code(404).send(notFound);
      if (ctx.status === "draft") {
        return reply.code(422).send({ success: false, message: "Only a submitted request can have approvers assigned." });
      }

      const userId = request.body?.userId;
      if (!userId) return reply.code(400).send({ success: false, message: "userId is required" });

      const [user] = await request.tenantDb.select({ id: users.id, fullName: users.fullName, archivedAt: users.archivedAt }).from(users).where(eq(users.id, userId));
      if (!user) return reply.code(422).send({ success: false, message: "User not found" });
      if (user.archivedAt) return reply.code(422).send({ success: false, message: "This user has been deactivated and cannot be assigned." });

      const [existing] = await request.tenantDb
        .select({ id: trainingNeedApprovers.id })
        .from(trainingNeedApprovers)
        .where(and(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId), eq(trainingNeedApprovers.userId, userId)));
      if (existing) return reply.code(409).send({ success: false, message: "This person is already an approver on this request." });

      const [created] = await request.tenantDb
        .insert(trainingNeedApprovers)
        .values({ tenantId: request.user!.tenantId, trainingNeedId, userId, assignedByUserId: request.user!.id })
        .returning();
      const { approvalStatus } = await recomputeTrainingNeedApproval(request.tenantDb, trainingNeedId);

      await runInSavepoint(request.tenantDb, "Failed to create training request approval-requested notification", () =>
        createNotification(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientId: userId,
          type: "training_request_approval_requested",
          title: "Training request needs your approval",
          message: `You've been asked to review "${truncateForNotification(ctx.title)}".`,
          metadata: { entityType: "training_need", entityId: trainingNeedId },
          actionUrl: actionUrl(trainingNeedId),
        }),
      );

      return reply.code(201).send({
        success: true,
        data: { userId, userName: user.fullName, assignedAt: created.assignedAt.toISOString(), approvedAt: null, approvalStatus },
      });
    },
  );

  fastify.delete<{ Params: { trainingNeedId: string; userId: string } }>(
    "/tenant/training-needs/:trainingNeedId/approvers/:userId",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId, userId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canManageTrainingNeedApprovals(request.tenantDb, request.user!.id))) return reply.code(404).send(notFound);

      const deleted = await request.tenantDb
        .delete(trainingNeedApprovers)
        .where(and(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId), eq(trainingNeedApprovers.userId, userId)))
        .returning({ id: trainingNeedApprovers.id });
      if (deleted.length === 0) return reply.code(404).send(notFound);

      const { approvalStatus, becameApproved } = await recomputeTrainingNeedApproval(request.tenantDb, trainingNeedId);
      if (becameApproved) await notifyApproved(request.tenantDb, request.user!.tenantId, ctx);
      return { success: true, data: { approvalStatus } };
    },
  );

  // The caller must BE :userId — nobody approves on someone else's behalf. A mismatch is a 404 so it
  // never confirms whether the other user is assigned. A `training_request.approve` holder who was
  // never assigned is added as an approver as they approve, so the pre-existing one-click approval
  // keeps working for them. `training_request.manage.all` holders (admins) count as well.
  fastify.post<{ Params: { trainingNeedId: string; userId: string } }>(
    "/tenant/training-needs/:trainingNeedId/approvers/:userId/approve",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId, userId } = request.params;
      if (request.user!.id !== userId) return reply.code(404).send(notFound);
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx) return reply.code(404).send(notFound);

      const [approverRow] = await request.tenantDb
        .select({ id: trainingNeedApprovers.id, approvedAt: trainingNeedApprovers.approvedAt })
        .from(trainingNeedApprovers)
        .where(and(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId), eq(trainingNeedApprovers.userId, userId)));

      if (!approverRow && !(await userHasAnyPermission(request.tenantDb, userId, ["training_request.approve", "training_request.manage.all"]))) {
        return reply.code(404).send(notFound);
      }
      if (ctx.status === "draft") return reply.code(409).send({ success: false, message: "Only a Submitted entry can be approved." });
      if (approverRow?.approvedAt) return reply.code(409).send({ success: false, message: "Already approved." });

      if (approverRow) {
        await request.tenantDb.update(trainingNeedApprovers).set({ approvedAt: new Date() }).where(eq(trainingNeedApprovers.id, approverRow.id));
      } else {
        await request.tenantDb
          .insert(trainingNeedApprovers)
          .values({ tenantId: request.user!.tenantId, trainingNeedId, userId, assignedByUserId: userId, approvedAt: new Date() });
      }

      const { approvalStatus, becameApproved } = await recomputeTrainingNeedApproval(request.tenantDb, trainingNeedId);
      if (becameApproved) await notifyApproved(request.tenantDb, request.user!.tenantId, ctx);
      return { success: true, data: { approvalStatus } };
    },
  );

  // Discards every existing approval so the point is fresh sign-off; the approver list itself (who's
  // expected to review) is left untouched.
  fastify.post<{ Params: { trainingNeedId: string } }>(
    "/tenant/training-needs/:trainingNeedId/reopen",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canManageTrainingNeedApprovals(request.tenantDb, request.user!.id))) return reply.code(404).send(notFound);
      if (ctx.status !== "approved") {
        return reply.code(409).send({ success: false, message: "Only a fully approved request can be reopened for review." });
      }

      const approverIds = await listApproverUserIds(request.tenantDb, trainingNeedId);
      await request.tenantDb.update(trainingNeedApprovers).set({ approvedAt: null }).where(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId));
      await request.tenantDb
        .update(trainingNeeds)
        .set({ status: "submitted", approvedByUserId: null, approvedAt: null, updatedAt: new Date() })
        .where(eq(trainingNeeds.id, trainingNeedId));

      const recipientIds = new Set<string>(approverIds);
      if (ctx.createdByUserId) recipientIds.add(ctx.createdByUserId);
      recipientIds.delete(request.user!.id);
      if (recipientIds.size > 0) {
        await runInSavepoint(request.tenantDb, "Failed to create training request reopened notifications", () =>
          createNotifications(request.tenantDb, {
            tenantId: request.user!.tenantId,
            recipientIds: Array.from(recipientIds),
            type: "training_request_reopened",
            title: "Training request reopened for review",
            message: `"${truncateForNotification(ctx.title)}" has been reopened — please review it again.`,
            metadata: { entityType: "training_need", entityId: trainingNeedId },
            actionUrl: actionUrl(trainingNeedId),
          }),
        );
      }

      return { success: true, data: { approvalStatus: approverIds.length > 0 ? "under_review" : "pending" } };
    },
  );

  fastify.get<{ Params: { trainingNeedId: string } }>(
    "/tenant/training-needs/:trainingNeedId/comments",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canDiscussTrainingNeed(request.tenantDb, request.user!.id, ctx))) return reply.code(404).send(notFound);

      const rows = await request.tenantDb
        .select({
          id: trainingNeedComments.id,
          authorUserId: trainingNeedComments.authorUserId,
          authorName: users.fullName,
          parentCommentId: trainingNeedComments.parentCommentId,
          body: trainingNeedComments.body,
          createdAt: trainingNeedComments.createdAt,
        })
        .from(trainingNeedComments)
        .innerJoin(users, eq(users.id, trainingNeedComments.authorUserId))
        .where(eq(trainingNeedComments.trainingNeedId, trainingNeedId))
        .orderBy(asc(trainingNeedComments.createdAt));

      return { success: true, data: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) };
    },
  );

  // A top-level comment notifies every assigned approver and the request's creator; a reply also
  // notifies the parent comment's author — always excluding whoever just posted it.
  fastify.post<{ Params: { trainingNeedId: string }; Body: { body?: string; parentCommentId?: string | null } }>(
    "/tenant/training-needs/:trainingNeedId/comments",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { trainingNeedId } = request.params;
      const ctx = await getContext(request.tenantDb, trainingNeedId);
      if (!ctx || !(await canDiscussTrainingNeed(request.tenantDb, request.user!.id, ctx))) return reply.code(404).send(notFound);

      const body = request.body?.body?.trim();
      if (!body) return reply.code(400).send({ success: false, message: "body is required" });

      const parentCommentId = request.body?.parentCommentId || null;
      let parentAuthorId: string | null = null;
      if (parentCommentId) {
        const [parent] = await request.tenantDb
          .select({
            authorUserId: trainingNeedComments.authorUserId,
            parentCommentId: trainingNeedComments.parentCommentId,
            trainingNeedId: trainingNeedComments.trainingNeedId,
          })
          .from(trainingNeedComments)
          .where(eq(trainingNeedComments.id, parentCommentId));
        if (!parent || parent.trainingNeedId !== trainingNeedId) return reply.code(422).send({ success: false, message: "Parent comment not found." });
        if (parent.parentCommentId !== null) return reply.code(422).send({ success: false, message: "Can't reply to a reply." });
        parentAuthorId = parent.authorUserId;
      }

      const [created] = await request.tenantDb
        .insert(trainingNeedComments)
        .values({ tenantId: request.user!.tenantId, trainingNeedId, authorUserId: request.user!.id, parentCommentId, body })
        .returning();

      const recipientIds = new Set<string>(await listApproverUserIds(request.tenantDb, trainingNeedId));
      if (ctx.createdByUserId) recipientIds.add(ctx.createdByUserId);
      if (parentAuthorId) recipientIds.add(parentAuthorId);
      recipientIds.delete(request.user!.id);

      if (recipientIds.size > 0) {
        await runInSavepoint(request.tenantDb, "Failed to create training request comment notifications", () =>
          createNotifications(request.tenantDb, {
            tenantId: request.user!.tenantId,
            recipientIds: Array.from(recipientIds),
            type: "training_request_commented",
            title: parentCommentId ? "New reply on a training request" : "New comment on a training request",
            message: truncateForNotification(body, 120),
            metadata: { entityType: "training_need", entityId: trainingNeedId },
            actionUrl: actionUrl(trainingNeedId),
          }),
        );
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

async function notifyApproved(tenantDb: Db, tenantId: string, ctx: TrainingNeedContext): Promise<void> {
  if (!ctx.createdByUserId) return;
  const creatorId = ctx.createdByUserId;
  await runInSavepoint(tenantDb, "Failed to create training request approved notification", () =>
    createNotification(tenantDb, {
      tenantId,
      recipientId: creatorId,
      type: "training_request_approved",
      title: "Training request approved",
      message: `Your training request "${truncateForNotification(ctx.title)}" has been approved.`,
      metadata: { entityType: "training_need", entityId: ctx.id },
      actionUrl: actionUrl(ctx.id),
    }),
  );
}

export default tenantTrainingNeedApprovalRoutes;
