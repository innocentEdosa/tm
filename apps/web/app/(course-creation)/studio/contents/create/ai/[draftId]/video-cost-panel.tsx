"use client";

import { AlertTriangle, Info } from "lucide-react";
import type { DraftVideoEstimate } from "@/lib/ai-course-drafts";

const usd = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const minutes = (seconds: number) => (seconds < 90 ? `${seconds} sec` : `${Math.round(seconds / 60)} min`);

/**
 * What creating this video course will cost, shown before the (billable) renders start: provider spend
 * itemized, the AI tokens used to plan each scene, and the tenant's remaining monthly video budget.
 * Figures are list-price estimates — the real total shifts slightly once narration is voiced and measured.
 */
export default function VideoCostPanel({ data, loading }: { data: DraftVideoEstimate | undefined; loading: boolean }) {
  if (!data) {
    return loading ? <p className="rounded-lg border border-border bg-white px-4 py-3 text-sm text-muted">Estimating video cost…</p> : null;
  }
  const { estimate, budget, wouldExceed, lessonsCounted } = data;
  if (lessonsCounted === 0) return null;
  const rows: [string, number][] = [
    ["Narration (voice)", estimate.breakdown.voiceUsd],
    ["Animated scenes", estimate.breakdown.clipsUsd],
    ["Illustrations", estimate.breakdown.stillsUsd],
    ["Adding narration to scenes", estimate.breakdown.narrationMixUsd],
    ["Joining scenes into lessons", estimate.breakdown.mergeUsd],
  ];
  return (
    <section aria-label="Estimated video cost" className={`rounded-lg border bg-white px-4 py-3 ${wouldExceed ? "border-red-300" : "border-border"}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted">Estimated video cost</p>
          <p className="text-2xl font-semibold text-primary">{usd(estimate.totalUsd)}</p>
          <p className="text-xs text-muted">
            {estimate.lessons} {estimate.lessons === 1 ? "lesson" : "lessons"} · {estimate.scenes} scenes · about {minutes(estimate.narrationSeconds)} of video · {estimate.model.label}
          </p>
        </div>
        <div className="text-sm sm:text-right">
          <p className="text-muted">
            AI scene planning: <span className="font-medium text-primary">~{tokens(estimate.planning.totalTokens)} tokens</span>
            {estimate.planning.costUsd !== null ? ` (~${usd(estimate.planning.costUsd)})` : ""}
          </p>
          <p className="text-xs text-muted">
            {tokens(estimate.planning.inputTokens)} in · {tokens(estimate.planning.outputTokens)} out, counted against your AI allowance
          </p>
          <p className="mt-1 text-muted">
            {budget.budgetUsd === null ? (
              "No monthly video budget set"
            ) : (
              <>
                Monthly video budget: <span className={`font-medium ${wouldExceed ? "text-red-700" : "text-primary"}`}>{usd(Math.max(0, budget.remainingUsd ?? 0))} left</span> of {usd(budget.budgetUsd)}
              </>
            )}
          </p>
        </div>
      </div>

      {wouldExceed && (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-red-700" role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          This is more than your remaining video budget, so the course can&apos;t be created yet. Shorten or remove some video lessons, or ask a platform admin to raise the budget.
        </p>
      )}

      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-xs font-medium text-cta hover:underline">See the breakdown</summary>
        <dl className="mt-2 grid max-w-sm grid-cols-[1fr_auto] gap-x-6 gap-y-1">
          {rows
            .filter(([, amount]) => amount > 0)
            .map(([label, amount]) => (
              <div key={label} className="contents">
                <dt className="text-muted">{label}</dt>
                <dd className="text-right text-primary">{usd(amount)}</dd>
              </div>
            ))}
        </dl>
        <p className="mt-2 flex items-start gap-1.5 text-xs text-muted">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Estimates use list prices and the scripts as written now; they update as you edit. Retrying a failed lesson never pays again for scenes that already finished.
        </p>
      </details>
    </section>
  );
}
