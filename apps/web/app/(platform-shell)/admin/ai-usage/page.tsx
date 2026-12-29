"use client";

// AI Usage Foundation Phase 3/5 — the platform-wide counterpart of the per-tenant "AI Usage" tab on
// tenants/[tenantId]/page.tsx, plus (Phase 5) the model pricing catalog. Tabbed (Usage/Diagnostics/
// Pricing/Settings) so data views and admin-configurable settings live in clearly separate places,
// each sized for real volume (search + client-side pagination, mirroring admin/permissions/page.tsx's
// own established "small, fixed list returned whole — search/filter/page happens in the browser"
// pattern) rather than one long, un-navigable scroll.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Search } from "lucide-react";
import type { ApiResponse } from "@tm/types";
import { Badge, Button, Card, Input, PageHeader, Pagination } from "@tm/ui";

const API_BASE = "/platform-api";
const USAGE_PAGE_SIZE = 10;
const PRICING_PAGE_SIZE = 10;

type Tab = "usage" | "diagnostics" | "pricing" | "settings";

const TABS: { id: Tab; label: string }[] = [
  { id: "usage", label: "Usage" },
  { id: "diagnostics", label: "Diagnostics" },
  { id: "pricing", label: "Pricing" },
  { id: "settings", label: "Settings" },
];

interface AggregateTenantRow {
  tenantId: string;
  tenantName: string;
  subdomain: string;
  enabled: boolean;
  enforcementMode: "tracking_only" | "enforced";
  tokensConsumed: number;
  tokensReserved: number;
  tokenAllowance: number | null;
  unlimited: boolean;
  totalCostUsd: number | null;
}

interface AggregateResponse {
  periodStart: string;
  periodEnd: string;
  tenants: AggregateTenantRow[];
}

interface ModelPriceRow {
  id: string;
  provider: string;
  model: string;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  effectiveFrom: string;
}

interface DefaultAllowance {
  unlimited: boolean;
  tokenAllowance: number | null;
}

interface DiagnosticsResponse {
  activeReservations: number;
  staleReservations: number;
  staleThresholdMinutes: number;
  expiredReservationsLast7Days: number;
  unknownPricing: { provider: string | null; model: string | null; count: number; totalTokens: number }[];
  inconsistentConfigs: { tenantId: string; enforcementMode: string }[];
}

async function fetchAggregate(): Promise<AggregateResponse> {
  const res = await fetch(`${API_BASE}/ai-usage/aggregate`, { credentials: "include", cache: "no-store" });
  const json = (await res.json()) as ApiResponse<AggregateResponse>;
  return json.data;
}

async function fetchModelPricing(): Promise<ModelPriceRow[]> {
  const res = await fetch(`${API_BASE}/ai-model-pricing`, { credentials: "include", cache: "no-store" });
  const json = (await res.json()) as ApiResponse<ModelPriceRow[]>;
  return json.data ?? [];
}

async function fetchDefaultAllowance(): Promise<DefaultAllowance> {
  const res = await fetch(`${API_BASE}/ai-usage/default-allowance`, { credentials: "include", cache: "no-store" });
  const json = (await res.json()) as ApiResponse<DefaultAllowance>;
  return json.data;
}

async function fetchDiagnostics(): Promise<DiagnosticsResponse> {
  const res = await fetch(`${API_BASE}/ai-usage/diagnostics`, { credentials: "include", cache: "no-store" });
  const json = (await res.json()) as ApiResponse<DiagnosticsResponse>;
  return json.data;
}

function percentUsed(row: AggregateTenantRow): number | null {
  if (row.unlimited || !row.tokenAllowance) return null;
  return Math.min(100, Math.round(((row.tokensConsumed + row.tokensReserved) / row.tokenAllowance) * 100));
}

function formatCost(cost: number | null): string {
  return cost === null ? "unknown" : `$${cost.toFixed(4)}`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return tokens.toLocaleString();
}

const EMPTY_PRICE_FORM = { provider: "", model: "", inputPricePerMillion: "", outputPricePerMillion: "" };

export default function AdminAiUsagePage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("usage");

  const aggregateQuery = useQuery({ queryKey: ["admin-ai-usage-aggregate"], queryFn: fetchAggregate });
  const rows = aggregateQuery.data?.tenants ?? [];
  const diagnosticsQuery = useQuery({ queryKey: ["admin-ai-usage-diagnostics"], queryFn: fetchDiagnostics });
  const pricingQuery = useQuery({ queryKey: ["admin-ai-model-pricing"], queryFn: fetchModelPricing });
  const defaultAllowanceQuery = useQuery({ queryKey: ["admin-ai-default-allowance"], queryFn: fetchDefaultAllowance });

  // ---- Usage tab: search + pagination over the already-fetched, ranked tenant list ----
  const [usageSearch, setUsageSearch] = useState("");
  const [usagePage, setUsagePage] = useState(1);
  const usageNeedle = usageSearch.trim().toLowerCase();
  const filteredRows = rows.filter((r) => !usageNeedle || r.tenantName.toLowerCase().includes(usageNeedle) || r.subdomain.toLowerCase().includes(usageNeedle));
  const pagedRows = filteredRows.slice((usagePage - 1) * USAGE_PAGE_SIZE, usagePage * USAGE_PAGE_SIZE);

  // ---- Pricing tab: search + pagination + the add-price form ----
  const pricingRows = pricingQuery.data ?? [];
  const [pricingSearch, setPricingSearch] = useState("");
  const [pricingPage, setPricingPage] = useState(1);
  const pricingNeedle = pricingSearch.trim().toLowerCase();
  const filteredPricing = pricingRows.filter((p) => !pricingNeedle || p.provider.toLowerCase().includes(pricingNeedle) || p.model.toLowerCase().includes(pricingNeedle));
  const pagedPricing = filteredPricing.slice((pricingPage - 1) * PRICING_PAGE_SIZE, pricingPage * PRICING_PAGE_SIZE);

  const [priceForm, setPriceForm] = useState(EMPTY_PRICE_FORM);
  const [priceFormError, setPriceFormError] = useState<string | null>(null);
  const createPriceMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        provider: priceForm.provider.trim(),
        model: priceForm.model.trim(),
        inputPricePerMillion: Number(priceForm.inputPricePerMillion),
        outputPricePerMillion: Number(priceForm.outputPricePerMillion),
      };
      const res = await fetch(`${API_BASE}/ai-model-pricing`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save this price. Try again.");
    },
    onSuccess: () => {
      setPriceForm(EMPTY_PRICE_FORM);
      queryClient.invalidateQueries({ queryKey: ["admin-ai-model-pricing"] });
    },
    onError: (err: Error) => setPriceFormError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitPriceForm() {
    if (!priceForm.provider.trim() || !priceForm.model.trim() || !priceForm.inputPricePerMillion || !priceForm.outputPricePerMillion) {
      setPriceFormError("Provider, model, and both prices are required.");
      return;
    }
    setPriceFormError(null);
    createPriceMutation.mutate();
  }

  // ---- Settings tab: platform-wide default allowance ----
  const [defaultAllowanceForm, setDefaultAllowanceForm] = useState<{ unlimited: boolean; tokenAllowance: string } | null>(null);
  const [defaultAllowanceError, setDefaultAllowanceError] = useState<string | null>(null);
  useEffect(() => {
    if (defaultAllowanceQuery.data && !defaultAllowanceForm) {
      setDefaultAllowanceForm({ unlimited: defaultAllowanceQuery.data.unlimited, tokenAllowance: defaultAllowanceQuery.data.tokenAllowance !== null ? String(defaultAllowanceQuery.data.tokenAllowance) : "" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultAllowanceQuery.data]);

  const defaultAllowanceMutation = useMutation({
    mutationFn: async () => {
      if (!defaultAllowanceForm) return;
      const payload = { unlimited: defaultAllowanceForm.unlimited, tokenAllowance: defaultAllowanceForm.unlimited ? null : Number(defaultAllowanceForm.tokenAllowance) };
      const res = await fetch(`${API_BASE}/ai-usage/default-allowance`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse<unknown>;
      if (!res.ok || !json.success) throw new Error(json.message ?? "Couldn't save the default allowance. Try again.");
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin-ai-default-allowance"] }),
    onError: (err: Error) => setDefaultAllowanceError(err.message || "Couldn't reach the server. Try again."),
  });

  function submitDefaultAllowanceForm() {
    if (!defaultAllowanceForm) return;
    if (!defaultAllowanceForm.unlimited && (!defaultAllowanceForm.tokenAllowance.trim() || Number(defaultAllowanceForm.tokenAllowance) <= 0)) {
      setDefaultAllowanceError("Enter a positive default allowance, or mark it unlimited.");
      return;
    }
    setDefaultAllowanceError(null);
    defaultAllowanceMutation.mutate();
  }

  // ---- Top summary strip — visible regardless of tab, so the headline numbers are never buried ----
  const totalTokensConsumed = rows.reduce((sum, r) => sum + r.tokensConsumed, 0);
  const enforcedCount = rows.filter((r) => r.enforcementMode === "enforced").length;
  const atRiskCount = rows.filter((r) => {
    const pct = percentUsed(r);
    return pct !== null && pct >= 90;
  }).length;
  const anomalyCount = (diagnosticsQuery.data?.staleReservations ?? 0) + (diagnosticsQuery.data?.inconsistentConfigs.length ?? 0) + (diagnosticsQuery.data?.unknownPricing.length ?? 0);

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <PageHeader title="AI Usage" subtitle="Token consumption, spending controls, and enforcement across every tenant." />

      <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Card className="!p-4">
          <p className="text-sm text-slate-500">Tenants active this period</p>
          <p className="font-heading text-2xl font-bold text-primary">{rows.length.toLocaleString()}</p>
        </Card>
        <Card className="!p-4">
          <p className="text-sm text-slate-500">Tokens consumed</p>
          <p className="font-heading text-2xl font-bold text-primary">{formatTokens(totalTokensConsumed)}</p>
        </Card>
        <Card className="!p-4">
          <p className="text-sm text-slate-500">Enforced tenants</p>
          <p className="font-heading text-2xl font-bold text-primary">{enforcedCount.toLocaleString()}</p>
        </Card>
        <Card className="!p-4">
          <p className="text-sm text-slate-500">Need attention</p>
          <p className={`font-heading text-2xl font-bold ${atRiskCount + anomalyCount > 0 ? "text-amber-600" : "text-primary"}`}>{(atRiskCount + anomalyCount).toLocaleString()}</p>
        </Card>
      </div>

      <div className="mt-6 flex gap-1 border-b border-border">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={
              tab === t.id
                ? "border-b-2 border-cta px-4 py-2 text-sm font-medium text-primary"
                : "px-4 py-2 text-sm font-medium text-slate-600 hover:text-primary"
            }
          >
            {t.label}
            {t.id === "diagnostics" && anomalyCount > 0 && (
              <span className="ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-100 px-1 text-xs font-semibold text-amber-700">{anomalyCount}</span>
            )}
          </button>
        ))}
      </div>

      {tab === "usage" && (
        <div className="mt-6">
          {aggregateQuery.isLoading && <p className="text-sm text-slate-600">Loading…</p>}
          {aggregateQuery.error && <p className="banner-error">Couldn't load platform-wide AI usage.</p>}

          {!aggregateQuery.isLoading && !aggregateQuery.error && rows.length === 0 && (
            <Card className="text-center !p-8">
              <p className="text-sm text-slate-500">No tenant has made an AI call yet this period.</p>
            </Card>
          )}

          {rows.length > 0 && (
            <>
              <div className="relative max-w-xs">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  className="field-input !pl-9"
                  placeholder="Search tenants…"
                  aria-label="Search tenants by name or subdomain"
                  value={usageSearch}
                  onChange={(e) => {
                    setUsageSearch(e.target.value);
                    setUsagePage(1);
                  }}
                />
              </div>

              <Card className="mt-4 overflow-hidden !p-0">
                {filteredRows.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">No tenant matches this search.</div>
                ) : (
                  <div className="table-scroll">
                    <table className="min-w-full divide-y divide-border text-sm">
                      <thead className="bg-slate-50">
                        <tr>
                          <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">Tenant</th>
                          <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">Enforcement</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">Consumed</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">Allowance</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">% used</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">Est. cost</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {pagedRows.map((row) => {
                          const pct = percentUsed(row);
                          return (
                            <tr key={row.tenantId} className="hover:bg-slate-50">
                              <td className="px-4 py-3 text-primary">
                                <Link href={`/tenants/${row.tenantId}`} className="font-medium hover:underline">
                                  {row.tenantName}
                                </Link>
                                <span className="ml-1 text-xs text-slate-400">({row.subdomain})</span>
                              </td>
                              <td className="px-4 py-3">
                                <div className="flex flex-wrap gap-1">
                                  <Badge variant={row.enforcementMode === "enforced" ? "warning" : "neutral"}>{row.enforcementMode}</Badge>
                                  {!row.enabled && <Badge variant="neutral">disabled</Badge>}
                                </div>
                              </td>
                              <td className="px-4 py-3 text-right text-slate-600">
                                {row.tokensConsumed.toLocaleString()}
                                {row.tokensReserved > 0 ? ` (+${row.tokensReserved.toLocaleString()})` : ""}
                              </td>
                              <td className="px-4 py-3 text-right text-slate-600">{row.unlimited ? "Unlimited" : (row.tokenAllowance ?? 0).toLocaleString()}</td>
                              <td className="px-4 py-3 text-right font-medium text-primary">
                                {pct !== null ? <span className={pct >= 100 ? "text-red-600" : pct >= 90 ? "text-amber-600" : ""}>{pct}%</span> : "—"}
                              </td>
                              <td className="px-4 py-3 text-right text-slate-600">{formatCost(row.totalCostUsd)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              {filteredRows.length > 0 && <Pagination className="mt-3" page={usagePage} pageSize={USAGE_PAGE_SIZE} total={filteredRows.length} onPageChange={setUsagePage} />}
            </>
          )}
        </div>
      )}

      {tab === "diagnostics" && (
        <div className="mt-6 space-y-6">
          <p className="text-sm text-slate-500">Reconciliation signals across every tenant — read-only, fixes nothing itself.</p>

          {diagnosticsQuery.data && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Card className="!p-4">
                <p className="text-sm text-slate-500">Active reservations</p>
                <p className="font-heading text-xl font-bold text-primary">{diagnosticsQuery.data.activeReservations.toLocaleString()}</p>
              </Card>
              <Card className="!p-4">
                <p className="text-sm text-slate-500">Stale (&gt;{diagnosticsQuery.data.staleThresholdMinutes}m, un-swept)</p>
                <p className={`font-heading text-xl font-bold ${diagnosticsQuery.data.staleReservations > 0 ? "text-amber-600" : "text-primary"}`}>{diagnosticsQuery.data.staleReservations.toLocaleString()}</p>
              </Card>
              <Card className="!p-4">
                <p className="text-sm text-slate-500">Expired, last 7 days</p>
                <p className="font-heading text-xl font-bold text-primary">{diagnosticsQuery.data.expiredReservationsLast7Days.toLocaleString()}</p>
              </Card>
            </div>
          )}

          {diagnosticsQuery.data && diagnosticsQuery.data.inconsistentConfigs.length > 0 && (
            <div className="banner-error">
              {diagnosticsQuery.data.inconsistentConfigs.length} tenant config(s) have a finite allowance flag but no allowance recorded — check these directly.
            </div>
          )}

          <div>
            <p className="field-label">Reconciled usage with unknown cost (no pricing configured)</p>
            {diagnosticsQuery.data && diagnosticsQuery.data.unknownPricing.length > 0 ? (
              <Card className="mt-2 overflow-hidden !p-0">
                <div className="divide-y divide-border">
                  {diagnosticsQuery.data.unknownPricing.map((row) => (
                    <div key={`${row.provider}-${row.model}`} className="flex items-center justify-between px-4 py-3 text-sm">
                      <span className="text-slate-600">
                        {row.provider ?? "unknown"} / {row.model ?? "unknown"}
                      </span>
                      <div className="flex items-center gap-3">
                        <span className="font-medium text-primary">
                          {row.count.toLocaleString()} calls, {row.totalTokens.toLocaleString()} tokens
                        </span>
                        <Button type="button" variant="outline" onClick={() => setTab("pricing")}>
                          Add price
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            ) : (
              <p className="mt-2 text-sm text-slate-500">Every reconciled call this period has a known price.</p>
            )}
          </div>
        </div>
      )}

      {tab === "pricing" && (
        <div className="mt-6 space-y-4">
          <p className="text-sm text-slate-500">
            Per-million-token USD prices used to estimate cost. A new price is always a separate row — it never rewrites history, so already-reconciled usage keeps the price in effect when it ran.
          </p>

          <Card className="!p-4">
            {priceFormError && <p className="banner-error mb-3">{priceFormError}</p>}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              <Input label="Provider" placeholder="anthropic" value={priceForm.provider} onChange={(e) => setPriceForm({ ...priceForm, provider: e.target.value })} />
              <Input label="Model" placeholder="claude-sonnet-5" value={priceForm.model} onChange={(e) => setPriceForm({ ...priceForm, model: e.target.value })} />
              <Input
                label="Input $/1M tokens"
                type="number"
                step="any"
                min={0}
                value={priceForm.inputPricePerMillion}
                onChange={(e) => setPriceForm({ ...priceForm, inputPricePerMillion: e.target.value })}
              />
              <Input
                label="Output $/1M tokens"
                type="number"
                step="any"
                min={0}
                value={priceForm.outputPricePerMillion}
                onChange={(e) => setPriceForm({ ...priceForm, outputPricePerMillion: e.target.value })}
              />
            </div>
            <div className="mt-4 flex justify-end">
              <Button type="button" onClick={submitPriceForm} isLoading={createPriceMutation.isPending}>
                Add price
              </Button>
            </div>
          </Card>

          {pricingRows.length > 0 && (
            <>
              <div className="relative max-w-xs">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  className="field-input !pl-9"
                  placeholder="Search provider or model…"
                  aria-label="Search model pricing by provider or model"
                  value={pricingSearch}
                  onChange={(e) => {
                    setPricingSearch(e.target.value);
                    setPricingPage(1);
                  }}
                />
              </div>

              <Card className="overflow-hidden !p-0">
                {filteredPricing.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">No price matches this search.</div>
                ) : (
                  <div className="table-scroll">
                    <table className="min-w-full divide-y divide-border text-sm">
                      <thead className="bg-slate-50">
                        <tr>
                          <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">Provider</th>
                          <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">Model</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">Input $/1M</th>
                          <th scope="col" className="px-4 py-2 text-right font-medium text-slate-600">Output $/1M</th>
                          <th scope="col" className="px-4 py-2 text-left font-medium text-slate-600">Effective from</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {pagedPricing.map((price) => (
                          <tr key={price.id} className="hover:bg-slate-50">
                            <td className="px-4 py-3 text-primary">{price.provider}</td>
                            <td className="px-4 py-3 text-slate-600">{price.model}</td>
                            <td className="px-4 py-3 text-right text-slate-600">${price.inputPricePerMillion}</td>
                            <td className="px-4 py-3 text-right text-slate-600">${price.outputPricePerMillion}</td>
                            <td className="px-4 py-3 text-slate-600">{new Date(price.effectiveFrom).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              {filteredPricing.length > 0 && <Pagination page={pricingPage} pageSize={PRICING_PAGE_SIZE} total={filteredPricing.length} onPageChange={setPricingPage} />}
            </>
          )}
        </div>
      )}

      {tab === "settings" && (
        <div className="mt-6 space-y-4">
          <div>
            <h2 className="font-heading text-sm font-bold tracking-wide text-primary uppercase">Default allowance for new tenants</h2>
            <p className="mt-1 text-sm text-slate-500">Applied only when a brand-new tenant's AI usage config is first created — never changes an already-provisioned tenant's own allowance.</p>
          </div>
          {defaultAllowanceForm && (
            <Card className="!p-4">
              {defaultAllowanceError && <p className="banner-error mb-3">{defaultAllowanceError}</p>}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="flex items-center gap-2 text-sm text-primary">
                  <input
                    type="checkbox"
                    checked={defaultAllowanceForm.unlimited}
                    onChange={(e) => setDefaultAllowanceForm({ ...defaultAllowanceForm, unlimited: e.target.checked })}
                  />
                  Unlimited by default
                </label>
                <Input
                  label="Default monthly token allowance"
                  type="number"
                  min={1}
                  disabled={defaultAllowanceForm.unlimited}
                  value={defaultAllowanceForm.tokenAllowance}
                  onChange={(e) => setDefaultAllowanceForm({ ...defaultAllowanceForm, tokenAllowance: e.target.value })}
                />
              </div>
              <div className="mt-4 flex justify-end">
                <Button type="button" onClick={submitDefaultAllowanceForm} isLoading={defaultAllowanceMutation.isPending}>
                  Save
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
