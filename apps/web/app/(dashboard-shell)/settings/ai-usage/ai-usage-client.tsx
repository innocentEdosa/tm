"use client";

import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@tm/ui";
import { getCurrentAiUsage, getAiUsageHistory } from "@/lib/ai-usage-api-client";

const FEATURE_LABELS: Record<string, string> = {
  assistant_chat: "AI assistant chat",
  assistant_chat_followup: "AI assistant chat",
  field_assist: "AI form assistance",
  assessment_generation: "Assessment generation",
  course_generation: "Course generation",
  course_draft_outline: "Course generation",
  course_draft_lesson: "Course generation",
  course_draft_document_extraction: "Course generation (document import)",
  forms_suggest_fields: "AI form assistance",
  video_scene_planning: "Video scene planning",
};

function featureLabel(feature: string): string {
  return FEATURE_LABELS[feature] ?? feature.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

function formatTokens(tokens: number): string {
  return tokens.toLocaleString();
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

/**
 * AI Usage Foundation Phase 2 — the tenant-facing, read-only counterpart of Phase 1's reservation/
 * reconciliation engine (every `invokeAi`/`invokeAiStream` call now goes through it). Mirrors
 * `settings/ai-activity/ai-activity-client.tsx`'s shape exactly (server `page.tsx` resolving the
 * subdomain, this client component doing the fetch/render). No quota-editing controls here —
 * tenant admins can see their organization's consumption but not change their own allowance (no
 * entitlement system exists yet to delegate that to them).
 */
export default function AiUsageClient({ subdomain }: { subdomain: string }) {
  const currentQuery = useQuery({
    queryKey: ["ai-usage-current", subdomain],
    queryFn: () => getCurrentAiUsage(subdomain),
  });
  const historyQuery = useQuery({
    queryKey: ["ai-usage-history", subdomain],
    queryFn: () => getAiUsageHistory(subdomain),
  });

  const data = currentQuery.data;
  const percentUsed = data && !data.unlimited && data.tokenAllowance ? Math.min(100, Math.round(((data.tokensConsumed + data.tokensReserved) / data.tokenAllowance) * 100)) : null;
  const tokensRemaining = data && !data.unlimited && data.tokenAllowance !== null ? Math.max(0, data.tokenAllowance - data.tokensConsumed - data.tokensReserved) : null;

  return (
    <div className="mx-auto max-w-3xl px-6 py-8">
      <PageHeader title="AI Usage" subtitle="Your organization's monthly AI token allowance and consumption." />

      {currentQuery.isLoading && <p className="mt-6 text-sm text-slate-400">Loading…</p>}
      {currentQuery.error && <p className="banner-error mt-6">{currentQuery.error instanceof Error ? currentQuery.error.message : "Couldn't load AI usage."}</p>}

      {data && (
        <>
          {!data.enabled && <div className="banner-info mt-6">AI features are currently disabled for your organization.</div>}

          <div className="surface-card mt-6 space-y-4 !p-6">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-secondary">Monthly allowance</p>
                <p className="font-heading text-2xl font-bold text-primary">{data.unlimited ? "Unlimited" : formatTokens(data.tokenAllowance ?? 0)}</p>
              </div>
              <div className="text-right">
                <p className="text-sm text-secondary">Tokens remaining</p>
                <p className="font-heading text-2xl font-bold text-primary">{data.unlimited ? "—" : formatTokens(tokensRemaining ?? 0)}</p>
              </div>
            </div>

            {!data.unlimited && (
              <div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div className="h-full rounded-full bg-cta" style={{ width: `${percentUsed ?? 0}%` }} />
                </div>
                <div className="mt-1.5 flex items-center justify-between text-xs text-secondary">
                  <span>
                    {percentUsed ?? 0}% used · {formatTokens(data.tokensConsumed)} tokens consumed
                    {data.tokensReserved > 0 ? ` (+${formatTokens(data.tokensReserved)} in progress)` : ""}
                  </span>
                  <span>Renews {formatDate(data.periodEnd)}</span>
                </div>
              </div>
            )}
          </div>

          {data.breakdownByFeature.length > 0 && (
            <div className="surface-card mt-4 !p-6">
              <h2 className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Usage by feature</h2>
              <div className="mt-3 space-y-2">
                {data.breakdownByFeature.map((row) => (
                  <div key={row.feature} className="flex items-center justify-between text-sm">
                    <span className="text-secondary">{featureLabel(row.feature)}</span>
                    <span className="font-medium text-primary">{formatTokens(row.tokens)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {historyQuery.data && historyQuery.data.length > 0 && (
            <div className="surface-card mt-4 !p-6">
              <h2 className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Monthly history</h2>
              <div className="mt-3 space-y-2">
                {historyQuery.data.map((period) => (
                  <div key={period.periodStart} className="flex items-center justify-between text-sm">
                    <span className="text-secondary">{formatDate(period.periodStart)}</span>
                    <span className="font-medium text-primary">
                      {formatTokens(period.tokensConsumed)} {period.unlimited ? "tokens" : `/ ${formatTokens(period.tokenAllowance ?? 0)} tokens`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
