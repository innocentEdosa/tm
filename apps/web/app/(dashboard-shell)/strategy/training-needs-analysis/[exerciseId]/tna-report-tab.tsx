"use client";

import { useQuery } from "@tanstack/react-query";
import { Card } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";

interface ReportData {
  scoped: boolean;
  participation: { assigned: number; responded: number; completionPercent: number };
  approval: { pending: number; under_review: number; approved: number };
  byDepartment: { departmentName: string; assigned: number; responded: number; responses: number; approved: number; underReview: number; pending: number }[];
  byPriority: { label: string; count: number }[];
  byBusinessObjective: { label: string; count: number }[];
  topSkillGaps: { label: string; count: number }[];
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <p className="text-2xl font-bold text-primary">{value}</p>
      <p className="text-xs text-slate-500">{label}</p>
    </div>
  );
}

/** Priority is a free-form, tenant-configurable form-builder select (`tenant-tna-insights-routes.ts`'s
 * own `displayFieldValueForReport` reads it off the TNA response's "priority" custom field, not a
 * fixed enum) — so this matches common severity wording case-insensitively rather than switching on
 * exact values, and falls back to the app's own accent color for any tenant-defined label that
 * doesn't match one of these (e.g. a custom "P1"/"P2" scheme), the same unstyled look every bar had
 * before this. Ordered red → green, most to least urgent, the conventional priority color scale. */
function priorityBarColor(label: string): string {
  const l = label.trim().toLowerCase();
  if (l.includes("critical") || l.includes("urgent")) return "bg-red-500";
  if (l.includes("high")) return "bg-orange-500";
  if (l.includes("medium") || l.includes("moderate")) return "bg-amber-500";
  if (l.includes("low")) return "bg-emerald-500";
  return "bg-cta";
}

/** Horizontal bars, widths relative to the largest count — no chart library needed for a handful of
 * rows. `barColor` is optional (only the Priority list below passes one) — every other caller keeps
 * the plain accent-colored bar it already had. */
function BarList({
  title,
  rows,
  emptyText,
  barColor,
}: {
  title: string;
  rows: { label: string; count: number }[];
  emptyText: string;
  barColor?: (label: string) => string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <Card className="p-6">
      <h3 className="text-sm font-semibold text-primary">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-slate-500">{emptyText}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.map((row) => {
            const color = barColor?.(row.label) ?? "bg-cta";
            return (
              <li key={row.label}>
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-secondary capitalize" title={row.label}>
                    {barColor && <span className={`h-2 w-2 shrink-0 rounded-full ${color}`} aria-hidden="true" />}
                    {row.label}
                  </span>
                  <span className="shrink-0 font-medium text-primary">{row.count}</span>
                </div>
                <div className="mt-1 h-1.5 w-full rounded-full bg-slate-100">
                  <div className={`h-1.5 rounded-full ${color}`} style={{ width: `${Math.max(4, (row.count / max) * 100)}%` }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** Department-level report for one exercise: participation, approval status, and what the answers say
 * (priority, business objective, most repeated skill gaps). A department-scoped viewer sees only their
 * own department's numbers, which the server enforces and `scoped` tells us to label. */
export default function TnaReportTab({ subdomain, exerciseId }: { subdomain: string; exerciseId: string }) {
  const reportQuery = useQuery({
    queryKey: ["tna-exercise-report", exerciseId, subdomain],
    queryFn: async () => (await tenantFetch<{ data: ReportData }>(`/tna-exercises/${exerciseId}/report`, { subdomain })).data,
  });

  if (reportQuery.isPending) return <div className="p-8 text-center text-sm text-slate-500">Loading report…</div>;
  if (reportQuery.isError) return <div className="banner-error">{(reportQuery.error as Error).message}</div>;
  const report = reportQuery.data;

  return (
    <div className="space-y-4">
      {report.scoped && <p className="text-sm text-slate-500">These numbers cover your own department (and its sub-departments) only.</p>}

      <Card className="p-6">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          <Stat label="Participants" value={report.participation.assigned} />
          <Stat label="Responded" value={report.participation.responded} />
          <Stat label="Completion" value={`${report.participation.completionPercent}%`} />
          <Stat label="Awaiting review" value={report.approval.pending + report.approval.under_review} />
          <Stat label="Approved" value={report.approval.approved} />
        </div>
      </Card>

      <Card className="overflow-hidden p-0">
        <h3 className="p-4 text-sm font-semibold text-primary">By department</h3>
        {report.byDepartment.length === 0 ? (
          <div className="px-4 pb-6 text-sm text-slate-500">No participants.</div>
        ) : (
          <div className="table-scroll">
            <table className="w-full min-w-[640px] divide-y divide-border text-sm">
              <thead className="bg-slate-50">
                <tr>
                  <th className="px-4 py-2 text-left font-medium text-slate-600">Department</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Participants</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Responded</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Responses</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Approved</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">In review</th>
                  <th className="px-4 py-2 text-right font-medium text-slate-600">Unassigned</th>
                </tr>
              </thead>
              <tbody>
                {report.byDepartment.map((row) => (
                  <tr key={row.departmentName} className="border-t border-border">
                    <td className="px-4 py-2 text-primary">{row.departmentName}</td>
                    <td className="px-4 py-2 text-right text-secondary">{row.assigned}</td>
                    <td className="px-4 py-2 text-right text-secondary">
                      {row.responded} <span className="text-xs text-slate-400">({row.assigned > 0 ? Math.round((row.responded / row.assigned) * 100) : 0}%)</span>
                    </td>
                    <td className="px-4 py-2 text-right text-secondary">{row.responses}</td>
                    <td className="px-4 py-2 text-right text-secondary">{row.approved}</td>
                    <td className="px-4 py-2 text-right text-secondary">{row.underReview}</td>
                    <td className="px-4 py-2 text-right text-secondary">{row.pending}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <BarList title="Priority" rows={report.byPriority} emptyText="No priorities recorded yet." barColor={priorityBarColor} />
        <BarList title="Business objectives" rows={report.byBusinessObjective} emptyText="No objectives selected yet." />
        <BarList title="Most repeated skill gaps" rows={report.topSkillGaps} emptyText="No skill gaps recorded yet." />
      </div>
    </div>
  );
}
