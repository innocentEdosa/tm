/**
 * Client-side counterpart of the Super Admin Tenant Console's own bulk-import routes
 * (`apps/api/src/super-admin-tenant-console/super-admin-tenant-console-routes.ts`'s `/tenants/:id/
 * members/bulk-import*` routes) — the Platform-admin equivalent of `lib/team-bulk-import.ts`, reused
 * by `app/_shared/team-bulk-import-modal.tsx` when the Super Admin Tenant Console
 * (`(platform-shell)/tenants/[tenantId]/page.tsx`) opens it. Not merged into `team-bulk-import.ts`
 * itself — that module's `fetchJson` hardcodes the tenant-session shape (`/tenant-api/tenant-auth`
 * base, a `?subdomain=` query param); this one targets a specific tenant by id, authenticated via
 * the Super Admin's own session cookie, same as every other platform-console fetch
 * (`(platform-shell)/tenants/[tenantId]/page.tsx`'s own `API_BASE = "/platform-api"` convention).
 * Shares every pure/type piece with the tenant-side module (`BulkImportJob`, `StartBulkImportRow`,
 * `downloadCsv`, etc.) via re-export — only the network calls themselves differ.
 */
import type { BulkImportJob, BulkImportJobSummary, StartBulkImportRow } from "./team-bulk-import";

export type {
  BulkImportJobStatus,
  BulkImportRowStatus,
  BulkImportResultRow,
  BulkImportJob,
  BulkImportJobSummary,
  StartBulkImportRow,
} from "./team-bulk-import";
export { downloadCsv, downloadBulkImportErrorReport } from "./team-bulk-import";

const API_BASE = "/platform-api";

async function fetchJson<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: init.method ?? "GET",
    credentials: "include",
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const json = (await res.json().catch(() => null)) as { success?: boolean; message?: string; data?: T } | null;
  if (!res.ok || !json?.success) {
    throw new Error(json?.message ?? "Request failed. Try again.");
  }
  return json.data as T;
}

export async function startTenantBulkImport(tenantId: string, rows: StartBulkImportRow[]): Promise<{ jobId: string }> {
  return fetchJson<{ jobId: string }>(`/tenants/${tenantId}/members/bulk-import`, { method: "POST", body: { rows } });
}

const POLL_INTERVAL_MS = 1500;
/** Same reasoning as `team-bulk-import.ts`'s own `POLL_TIMEOUT_MS` — generous relative to the
 * concurrent-batched email sending's own expected worst case; the job itself is never abandoned
 * server-side past this, only the browser tab stops watching. */
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `GET /tenants/:id/members/bulk-import/jobs/:jobId` until `status` is `"completed"` — same
 * shape as `team-bulk-import.ts`'s own `pollBulkImportJob`, just targeting the Tenant Console's own
 * route instead of the tenant-session one. */
export async function pollTenantBulkImportJob(
  tenantId: string,
  jobId: string,
  onUpdate?: (job: BulkImportJob) => void,
): Promise<BulkImportJob> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const job = await fetchJson<BulkImportJob>(`/tenants/${tenantId}/members/bulk-import/jobs/${jobId}`);
    onUpdate?.(job);
    if (job.status === "completed") {
      return job;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("This is taking longer than expected — it's still working in the background. Check the member list shortly.");
}

/** The console's own mount-time check — "is there a bulk import still running against this tenant,
 * possibly started before a reload." Mirrors `team-bulk-import.ts`'s own
 * `fetchProcessingBulkImportJobs`. */
export async function fetchProcessingTenantBulkImportJobs(tenantId: string): Promise<BulkImportJobSummary[]> {
  return fetchJson<BulkImportJobSummary[]>(`/tenants/${tenantId}/members/bulk-import/jobs?status=processing`);
}
