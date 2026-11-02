import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { trainingNeeds } from "../db/schema/training-needs";
import { trainingNeedApprovers } from "../db/schema/training-need-approvers";
import { userHasAnyPermission } from "../permissions/require-permission";

export type TrainingNeedApprovalStatus = "pending" | "under_review" | "approved";

/** Who may assign/unassign approvers and reopen an approved request — `manage.all` or the dedicated
 * `approve` permission (a tenant can grant approval authority without edit rights). */
export async function canManageTrainingNeedApprovals(tenantDb: Db, userId: string): Promise<boolean> {
  return userHasAnyPermission(tenantDb, userId, ["training_request.manage.all", "training_request.approve"]);
}

/** Gates viewing approvers, approving, and comments: a manager/approval-permission holder, or someone
 * assigned as an approver on this exact request — so an approver with no training-request permission
 * at all can still reach it via the notification link. Routes 404 (never 403) when this is false. */
export async function isTrainingNeedApproverOrManager(tenantDb: Db, userId: string, trainingNeedId: string): Promise<boolean> {
  if (await canManageTrainingNeedApprovals(tenantDb, userId)) return true;
  const [row] = await tenantDb
    .select({ id: trainingNeedApprovers.id })
    .from(trainingNeedApprovers)
    .where(and(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId), eq(trainingNeedApprovers.userId, userId)));
  return !!row;
}

/** Same as above, but the request's own creator can also read and take part in the discussion. */
export async function canDiscussTrainingNeed(
  tenantDb: Db,
  userId: string,
  trainingNeed: { id: string; createdByUserId: string | null },
): Promise<boolean> {
  if (trainingNeed.createdByUserId === userId) return true;
  return isTrainingNeedApproverOrManager(tenantDb, userId, trainingNeed.id);
}

export interface RecomputeResult {
  approvalStatus: TrainingNeedApprovalStatus;
  /** True only when this call moved the request from not-approved to approved. */
  becameApproved: boolean;
}

/** The single place `training_needs.status` moves between `submitted` and `approved` as a result of
 * assign/unassign/approve: no approvers → `pending` (status untouched); some not yet approved →
 * `under_review` (an approved request falls back to `submitted`); all approved → `approved`, with
 * `approvedBy/At` set to whoever approved last. Never touches a draft. */
export async function recomputeTrainingNeedApproval(tenantDb: Db, trainingNeedId: string): Promise<RecomputeResult> {
  const [current] = await tenantDb.select({ status: trainingNeeds.status }).from(trainingNeeds).where(eq(trainingNeeds.id, trainingNeedId));
  const approvers = await tenantDb
    .select({ userId: trainingNeedApprovers.userId, approvedAt: trainingNeedApprovers.approvedAt })
    .from(trainingNeedApprovers)
    .where(eq(trainingNeedApprovers.trainingNeedId, trainingNeedId));

  if (!current || current.status === "draft") return { approvalStatus: "pending", becameApproved: false };
  if (approvers.length === 0) {
    return { approvalStatus: current.status === "approved" ? "approved" : "pending", becameApproved: false };
  }

  const allApproved = approvers.every((a) => a.approvedAt !== null);
  if (!allApproved) {
    if (current.status === "approved") {
      await tenantDb
        .update(trainingNeeds)
        .set({ status: "submitted", approvedByUserId: null, approvedAt: null, updatedAt: new Date() })
        .where(eq(trainingNeeds.id, trainingNeedId));
    }
    return { approvalStatus: "under_review", becameApproved: false };
  }

  const last = approvers.reduce((a, b) => (a.approvedAt! >= b.approvedAt! ? a : b));
  if (current.status !== "approved") {
    await tenantDb
      .update(trainingNeeds)
      .set({ status: "approved", approvedByUserId: last.userId, approvedAt: last.approvedAt, updatedAt: new Date() })
      .where(eq(trainingNeeds.id, trainingNeedId));
  }
  return { approvalStatus: "approved", becameApproved: current.status !== "approved" };
}
