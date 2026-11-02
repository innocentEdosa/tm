import type { FastifyPluginAsync } from "fastify";
import { eq, and, asc, ne } from "drizzle-orm";
import { requireTenantUserSession } from "../tenant-auth/require-tenant-user-session";
import { requireAnyPermission, listUsersWithPermission, userHasAnyPermission } from "../permissions/require-permission";
import { tnaResponses } from "../db/schema/tna-responses";
import { tnaResponseApprovers } from "../db/schema/tna-response-approvers";
import { tnaResponseComments } from "../db/schema/tna-response-comments";
import { tnaAssignments } from "../db/schema/tna-assignments";
import { tnaExercises } from "../db/schema/tna-exercises";
import { users } from "../db/schema/users";
import { createNotification, createNotifications, truncateForNotification } from "../notifications/notification-service";
import { isResponseApproverOrManager, recomputeResponseApprovalStatus } from "./tna-shared";
import { runInSavepoint } from "../db/run-in-savepoint";
import { recordTnaAudit } from "./tna-audit";
import { prepareTnaAssignmentEmails, dispatchTnaAssignmentEmails } from "./tna-assignment-mailer";
import { generateSessionToken, hashSessionToken } from "../platform-auth/session";
import { isExerciseOpenForSubmission } from "./tna-shared";
import type { Db } from "../db/client";

interface ResponseContext {
  status: string;
  assignmentId: string;
  assignmentUserId: string;
  exerciseId: string;
  exerciseTitle: string;
  exerciseStatus: string;
  exerciseEndDate: string;
  exerciseCreatedByUserId: string | null;
}

async function canManage(tenantDb: Db, userId: string): Promise<boolean> {
  return userHasAnyPermission(tenantDb, userId, ["tna.manage"]);
}

const COMMITTED_MESSAGE = "This exercise has been committed, so its responses can no longer be reviewed.";

/** Row-locks the response for the rest of the request's transaction, so two approvers acting at the
 * same moment recompute the approval status one after the other (each seeing the other's approval)
 * instead of both seeing "still waiting" and losing the "fully approved" notification. */
async function lockResponse(tenantDb: Db, responseId: string): Promise<void> {
  await tenantDb.select({ id: tnaResponses.id }).from(tnaResponses).where(eq(tnaResponses.id, responseId)).for("update");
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
      exerciseStatus: tnaExercises.status,
      exerciseEndDate: tnaExercises.endDate,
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
          archivedAt: users.archivedAt,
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
          // A deactivated approver can never approve — surfaced so HR can remove them and unblock the response.
          isActive: !r.archivedAt,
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
      if (ctx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });

      const userId = request.body?.userId;
      if (!userId) return reply.code(400).send({ success: false, message: "userId is required" });
      if (userId === ctx.assignmentUserId) {
        return reply.code(422).send({ success: false, message: "The person who wrote this response can't be its approver." });
      }
      await lockResponse(request.tenantDb, responseId);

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
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: ctx.exerciseId,
        assignmentId: ctx.assignmentId,
        responseId,
        actorUserId: request.user!.id,
        action: "approver_assigned",
        details: { approverUserId: userId },
      });

      await runInSavepoint(request.tenantDb, "Failed to create TNA approval-requested notification", () =>
        createNotification(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientId: userId,
          type: "tna_approval_requested",
          title: "Training Needs Analysis response needs your approval",
          message: `You've been asked to review a response to "${truncateForNotification(ctx.exerciseTitle)}".`,
          metadata: { entityType: "tna_response", entityId: responseId },
          actionUrl: responseActionUrl(ctx),
        }),
      );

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
      if (ctx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });
      await lockResponse(request.tenantDb, responseId);

      const deleted = await request.tenantDb
        .delete(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)))
        .returning({ id: tnaResponseApprovers.id });
      if (deleted.length === 0) return reply.code(404).send({ success: false, message: "Not found" });
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: ctx.exerciseId,
        assignmentId: ctx.assignmentId,
        responseId,
        actorUserId: request.user!.id,
        action: "approver_removed",
        details: { approverUserId: userId },
      });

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
      const approveCtx = await getResponseContext(request.tenantDb, responseId);
      if (!approveCtx) return reply.code(404).send({ success: false, message: "Not found" });
      if (approveCtx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });
      if (approveCtx.status !== "submitted") {
        return reply.code(409).send({ success: false, message: "This response is back with its author for changes and can't be approved until it is resubmitted." });
      }
      await lockResponse(request.tenantDb, responseId);

      const [approverRow] = await request.tenantDb
        .select({ id: tnaResponseApprovers.id, approvedAt: tnaResponseApprovers.approvedAt })
        .from(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, userId)));
      if (!approverRow) return reply.code(404).send({ success: false, message: "Not found" });
      if (approverRow.approvedAt) return reply.code(409).send({ success: false, message: "Already approved." });

      await request.tenantDb.update(tnaResponseApprovers).set({ approvedAt: new Date() }).where(eq(tnaResponseApprovers.id, approverRow.id));
      const approvalStatus = await recomputeResponseApprovalStatus(request.tenantDb, responseId);
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: approveCtx.exerciseId,
        assignmentId: approveCtx.assignmentId,
        responseId,
        actorUserId: request.user!.id,
        action: "response_approved",
        details: { overall: approvalStatus },
      });

      if (approvalStatus === "approved") {
        const managers = await listUsersWithPermission(request.tenantDb, "tna.manage");
        const recipientIds = new Set<string>(managers.map((m) => m.id));
        if (recipientIds.size === 0 && approveCtx.exerciseCreatedByUserId) recipientIds.add(approveCtx.exerciseCreatedByUserId);
        if (approveCtx.assignmentUserId) recipientIds.add(approveCtx.assignmentUserId);
        await runInSavepoint(request.tenantDb, "Failed to create TNA response-approved notifications", () =>
          createNotifications(request.tenantDb, {
            tenantId: request.user!.tenantId,
            recipientIds: Array.from(recipientIds),
            type: "tna_response_approved",
            title: "Training Needs Analysis response fully approved",
            message: `A response to "${truncateForNotification(approveCtx.exerciseTitle)}" has been approved by every assigned approver.`,
            metadata: { entityType: "tna_response", entityId: responseId },
            actionUrl: responseActionUrl(approveCtx),
          }),
        );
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

      if (ctx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });
      await lockResponse(request.tenantDb, responseId);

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
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: ctx.exerciseId,
        assignmentId: ctx.assignmentId,
        responseId,
        actorUserId: request.user!.id,
        action: "response_reopened",
      });

      // The participant is told too — they were notified when it was approved.
      const reopenRecipients = new Set<string>(approverIds);
      if (ctx.assignmentUserId) reopenRecipients.add(ctx.assignmentUserId);
      reopenRecipients.delete(request.user!.id);
      await runInSavepoint(request.tenantDb, "Failed to create TNA response-reopened notifications", () =>
        createNotifications(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientIds: Array.from(reopenRecipients),
          type: "tna_response_reopened",
          title: "Training Needs Analysis response reopened for review",
          message: `A response to "${truncateForNotification(ctx.exerciseTitle)}" has been reopened for review.`,
          metadata: { entityType: "tna_response", entityId: responseId },
          actionUrl: responseActionUrl(ctx),
        }),
      );

      return { success: true, data: { approvalStatus } };
    },
  );

  // POST /tenant/tna-responses/:responseId/request-revision — { note }. An assigned approver or a
  // `tna.manage` holder sends a submitted response back to its author as an editable draft: approvals
  // are cleared (the approver list itself is kept), the note is recorded as a comment and shown to the
  // participant, and a fresh no-login link is emailed (the old one is retired). The participant
  // resubmits through the normal submit route, which re-notifies the approvers. Only possible while the
  // exercise can still accept responses — otherwise the participant could never act on it.
  fastify.post<{ Params: { responseId: string }; Body: { note?: string } }>(
    "/tenant/tna-responses/:responseId/request-revision",
    { preHandler: [requireTenantUserSession()] },
    async (request, reply) => {
      const { responseId } = request.params;
      const ctx = await getResponseContext(request.tenantDb, responseId);
      if (!ctx) return reply.code(404).send({ success: false, message: "Not found" });

      const isManager = await canManage(request.tenantDb, request.user!.id);
      const [approverRow] = await request.tenantDb
        .select({ id: tnaResponseApprovers.id })
        .from(tnaResponseApprovers)
        .where(and(eq(tnaResponseApprovers.responseId, responseId), eq(tnaResponseApprovers.userId, request.user!.id)));
      if (!isManager && !approverRow) return reply.code(404).send({ success: false, message: "Not found" });

      if (ctx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });
      if (ctx.status !== "submitted") {
        return reply.code(409).send({ success: false, message: "Only a submitted response can be sent back for changes." });
      }
      if (!isExerciseOpenForSubmission(ctx.exerciseStatus, ctx.exerciseEndDate)) {
        return reply.code(409).send({
          success: false,
          message: "The exercise isn't accepting responses. Reopen it and extend the deadline first, so the participant can revise.",
        });
      }
      const note = request.body?.note?.trim();
      if (!note) return reply.code(400).send({ success: false, message: "A note explaining what to change is required." });
      if (note.length > 2000) return reply.code(400).send({ success: false, message: "The note must be 2000 characters or fewer." });

      await lockResponse(request.tenantDb, responseId);
      const [otherDraft] = await request.tenantDb
        .select({ id: tnaResponses.id })
        .from(tnaResponses)
        .where(and(eq(tnaResponses.tnaAssignmentId, ctx.assignmentId), eq(tnaResponses.status, "draft"), ne(tnaResponses.id, responseId)));
      if (otherDraft) {
        return reply.code(409).send({ success: false, message: "The participant has another response open. Ask them to submit or discard it first." });
      }

      await request.tenantDb
        .update(tnaResponses)
        .set({
          status: "draft",
          submittedAt: null,
          approvalStatus: "pending",
          revisionRequestedAt: new Date(),
          revisionRequestedByUserId: request.user!.id,
          revisionNote: note,
          updatedAt: new Date(),
        })
        .where(eq(tnaResponses.id, responseId));
      await request.tenantDb.update(tnaResponseApprovers).set({ approvedAt: null }).where(eq(tnaResponseApprovers.responseId, responseId));
      await request.tenantDb.insert(tnaResponseComments).values({
        tenantId: request.user!.tenantId,
        responseId,
        authorUserId: request.user!.id,
        parentCommentId: null,
        body: `Revision requested: ${note}`,
      });
      await recordTnaAudit(request.tenantDb, {
        tenantId: request.user!.tenantId,
        exerciseId: ctx.exerciseId,
        assignmentId: ctx.assignmentId,
        responseId,
        actorUserId: request.user!.id,
        action: "revision_requested",
        details: { note: note.slice(0, 200) },
      });

      // Retire the participant's old no-login link and mint a fresh one for the revision email.
      const token = generateSessionToken();
      await request.tenantDb.update(tnaAssignments).set({ magicLinkTokenHash: hashSessionToken(token) }).where(eq(tnaAssignments.id, ctx.assignmentId));
      const emails = await prepareTnaAssignmentEmails(request.tenantDb, request.user!.tenantId, [{ id: ctx.assignmentId, userId: ctx.assignmentUserId, token }]);
      dispatchTnaAssignmentEmails(emails, ctx.exerciseTitle, ctx.exerciseEndDate, { type: "revision", note });

      await runInSavepoint(request.tenantDb, "Failed to create TNA revision-requested notification", () =>
        createNotification(request.tenantDb, {
          tenantId: request.user!.tenantId,
          recipientId: ctx.assignmentUserId,
          type: "tna_revision_requested",
          title: "Changes requested on your Training Needs Analysis response",
          message: truncateForNotification(note, 120),
          metadata: { entityType: "tna_response", entityId: responseId },
          actionUrl: `/strategy/training-needs-analysis/my/${ctx.assignmentId}`,
        }),
      );

      return { success: true, data: { status: "draft", approvalStatus: "pending" } };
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

      if (ctx.exerciseStatus === "committed") return reply.code(409).send({ success: false, message: COMMITTED_MESSAGE });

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
        await runInSavepoint(request.tenantDb, "Failed to create TNA response comment notifications", () =>
          createNotifications(request.tenantDb, {
            tenantId: request.user!.tenantId,
            recipientIds: Array.from(recipientIds),
            type: "tna_response_commented",
            title: parentCommentId ? "New reply on a Training Needs Analysis response" : "New comment on a Training Needs Analysis response",
            message: `${truncateForNotification(body, 120)}`,
            metadata: { entityType: "tna_response", entityId: responseId },
            actionUrl: responseActionUrl(ctx),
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

export default tenantTnaApprovalRoutes;
