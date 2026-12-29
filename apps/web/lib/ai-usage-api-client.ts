import { tenantFetch } from "./tenant-api-client";

export interface AiUsageFeatureBreakdown {
  feature: string;
  tokens: number;
}

export interface AiUsageCurrent {
  enabled: boolean;
  enforcementMode: "tracking_only" | "enforced";
  unlimited: boolean;
  tokenAllowance: number | null;
  tokensConsumed: number;
  tokensReserved: number;
  periodStart: string;
  periodEnd: string;
  breakdownByFeature: AiUsageFeatureBreakdown[];
}

export interface AiUsagePeriodSummary {
  periodStart: string;
  periodEnd: string;
  tokensConsumed: number;
  tokenAllowance: number | null;
  unlimited: boolean;
}

/** Thin wrappers around the AI Usage Foundation's read-only tenant routes
 * (`apps/api/src/ai/usage/tenant-usage-routes.ts`), using the same `tenantFetch` every other
 * tenant-scoped call in this app already uses. */
export async function getCurrentAiUsage(subdomain: string): Promise<AiUsageCurrent> {
  const json = await tenantFetch<{ success: boolean; data: AiUsageCurrent }>("/ai/usage/current", { subdomain });
  return json.data;
}

export async function getAiUsageHistory(subdomain: string, months = 6): Promise<AiUsagePeriodSummary[]> {
  const json = await tenantFetch<{ success: boolean; data: AiUsagePeriodSummary[] }>(`/ai/usage/history?months=${months}`, { subdomain });
  return json.data;
}
