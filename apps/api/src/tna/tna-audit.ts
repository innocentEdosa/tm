import { tnaAuditEvents } from "../db/schema/tna-audit-events";
import type { Db } from "../db/client";

export type TnaAuditAction =
  | "exercise_created"
  | "exercise_updated"
  | "exercise_deadline_changed"
  | "exercise_duplicated"
  | "exercise_started"
  | "exercise_closed"
  | "exercise_auto_closed"
  | "exercise_reopened"
  | "exercise_archived"
  | "review_started"
  | "exercise_committed"
  | "participant_added"
  | "participant_removed"
  | "response_submitted"
  | "response_resubmitted"
  | "approver_assigned"
  | "approver_removed"
  | "response_approved"
  | "response_reopened"
  | "revision_requested";

export interface TnaAuditInput {
  tenantId: string;
  exerciseId: string;
  /** Null for events the system performs itself (e.g. auto-close at the deadline). */
  actorUserId: string | null;
  action: TnaAuditAction;
  assignmentId?: string | null;
  responseId?: string | null;
  /** Small, event-specific facts (old/new deadline, approver id…). Never answer content. */
  details?: Record<string, unknown>;
}

/** Appends one audit event. Deliberately NOT wrapped in a savepoint: the event is part of the change
 * it records, so if it can't be written the change shouldn't commit either. */
export async function recordTnaAudit(tenantDb: Db, input: TnaAuditInput): Promise<void> {
  await tenantDb.insert(tnaAuditEvents).values({
    tenantId: input.tenantId,
    tnaExerciseId: input.exerciseId,
    tnaAssignmentId: input.assignmentId ?? null,
    tnaResponseId: input.responseId ?? null,
    actorUserId: input.actorUserId,
    action: input.action,
    details: input.details ?? {},
  });
}
