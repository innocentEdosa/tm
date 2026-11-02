"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, Pagination } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";

interface AuditEvent {
  id: string;
  action: string;
  details: Record<string, unknown>;
  createdAt: string;
  actorName: string | null;
}

const ACTION_LABEL: Record<string, string> = {
  exercise_created: "created the exercise",
  exercise_updated: "edited the exercise",
  exercise_deadline_changed: "changed the deadline",
  exercise_duplicated: "created this exercise by duplicating another",
  exercise_started: "started the exercise",
  exercise_closed: "closed the exercise",
  exercise_auto_closed: "closed automatically at the deadline",
  exercise_reopened: "reopened the exercise",
  exercise_archived: "archived the exercise",
  review_started: "moved the exercise to review",
  exercise_committed: "committed the exercise",
  participant_added: "added a participant",
  participant_removed: "removed a participant",
  response_submitted: "submitted a response",
  response_resubmitted: "resubmitted a revised response",
  approver_assigned: "assigned an approver",
  approver_removed: "removed an approver",
  response_approved: "approved a response",
  response_reopened: "reopened an approved response",
  revision_requested: "asked for a revision",
};

function describe(event: AuditEvent): string | null {
  const d = event.details;
  if (event.action === "exercise_deadline_changed") return `${d.from as string} → ${d.to as string}`;
  if (event.action === "exercise_started") return `${d.participantsAssigned as number} participant(s)`;
  if (event.action === "exercise_auto_closed") return `${d.pendingAtClose as number} still pending`;
  if (event.action === "revision_requested" && typeof d.note === "string") return `“${d.note}”`;
  if (event.action === "response_approved" && d.overall === "approved") return "now fully approved";
  return null;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })} · ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

const PAGE_SIZE = 25;

/** Append-only history of the exercise (lifecycle, deadline edits, roster, submissions, approvals,
 * revision requests), newest first. Actor is "System" for events the app performs itself. */
export default function TnaActivityTab({ subdomain, exerciseId }: { subdomain: string; exerciseId: string }) {
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["tna-exercise-audit", exerciseId, subdomain, page],
    queryFn: () =>
      tenantFetch<{ data: AuditEvent[]; pagination: { total: number } }>(`/tna-exercises/${exerciseId}/audit-log?page=${page}&pageSize=${PAGE_SIZE}`, { subdomain }),
    placeholderData: (previous) => previous,
  });

  if (query.isPending) return <div className="p-8 text-center text-sm text-slate-500">Loading activity…</div>;
  if (query.isError) return <div className="banner-error">{(query.error as Error).message}</div>;
  const events = query.data.data;
  const total = query.data.pagination.total;

  return (
    <Card className="overflow-hidden p-0">
      {events.length === 0 ? (
        <div className="p-8 text-center text-sm text-slate-500">No activity recorded yet.</div>
      ) : (
        <ul>
          {events.map((event) => {
            const detail = describe(event);
            return (
              <li key={event.id} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-4 py-3 last:border-b-0">
                <p className="text-sm text-secondary">
                  <span className="font-medium text-primary">{event.actorName ?? "System"}</span> {ACTION_LABEL[event.action] ?? event.action}
                  {detail && <span className="text-slate-500"> — {detail}</span>}
                </p>
                <span className="shrink-0 text-xs text-slate-500">{formatDateTime(event.createdAt)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {total > PAGE_SIZE && (
        <div className="border-t border-border p-3">
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
        </div>
      )}
    </Card>
  );
}
