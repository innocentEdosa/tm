/**
 * Client-side counterpart of `apps/api/src/tenant-auth/tenant-team-routes.ts`'s bulk-import routes —
 * shared by both `bulk-import-modal.tsx` (the modal's own generate-and-poll flow) and
 * `team-settings-client.tsx` (the list page's own "pick a still-running import back up" flow), so
 * there's exactly one polling implementation and one CSV-download implementation, not two apiece.
 *
 * "Send N invite emails serially in one request" fix: `POST .../bulk-import` now replies almost
 * immediately with `{ jobId }` instead of waiting out every row's DB write and every invite email's
 * SMTP round trip — the actual work happens as a durable background job on the server.
 * `pollBulkImportJob` below is what turns a `jobId` into the eventual final `BulkImportJob` (or a
 * thrown error), reporting live progress via `onUpdate` along the way.
 */
const API_BASE = "/tenant-api/tenant-auth";

export type BulkImportJobStatus = "processing" | "completed";
export type BulkImportRowStatus = "created" | "error";

export interface BulkImportResultRow {
  row: number;
  email: string;
  status: BulkImportRowStatus;
  message?: string;
}

export interface BulkImportJob {
  status: BulkImportJobStatus;
  totalRows: number;
  processedRows: number;
  results: BulkImportResultRow[];
}

export interface BulkImportJobSummary {
  id: string;
  status: BulkImportJobStatus;
  totalRows: number;
  processedRows: number;
  createdAt: string;
}

export interface StartBulkImportRow {
  rowNumber: number;
  fullName: string;
  /** Optional when a phone number is given. */
  email?: string;
  roleName: string;
  departmentName?: string;
  /** Optional sign-in phone in E.164; imported unverified. */
  phone?: string;
  customFieldValues?: Record<string, unknown>;
}

async function fetchJson<T>(path: string, subdomain: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const separator = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API_BASE}${path}${separator}subdomain=${encodeURIComponent(subdomain)}`, {
    method: init.method ?? "GET",
    credentials: "include",
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as { success?: boolean; message?: string; data?: T } | null;
  if (!res.ok || !json?.success) {
    throw new Error(json?.message ?? "Request failed. Try again.");
  }
  return json.data as T;
}

export async function startBulkImport(subdomain: string, rows: StartBulkImportRow[]): Promise<{ jobId: string }> {
  return fetchJson<{ jobId: string }>("/team/bulk-import", subdomain, { method: "POST", body: { rows } });
}

const POLL_INTERVAL_MS = 1500;
/** How long the CALLER'S polling loop waits before giving up and telling the admin to check back —
 * the job itself is never abandoned server-side past this; it just means the browser tab stops
 * watching. Generous relative to the concurrent-batched email sending's own expected worst case (a
 * full 500-row import in a few minutes, not the ~25 the old serial sends would have taken). */
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `GET .../bulk-import/jobs/:jobId` until `status` is `"completed"`, calling `onUpdate` on
 * every tick (including the final one) so a caller can show live progress. Safe to call again later
 * for the same `jobId` — e.g. the list page picking a job back up after a reload — since it's just
 * reading server-persisted state, not consuming anything. */
export async function pollBulkImportJob(jobId: string, subdomain: string, onUpdate?: (job: BulkImportJob) => void): Promise<BulkImportJob> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const job = await fetchJson<BulkImportJob>(`/team/bulk-import/jobs/${jobId}`, subdomain);
    onUpdate?.(job);
    if (job.status === "completed") {
      return job;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("This is taking longer than expected — it's still working in the background. Check the team list shortly.");
}

/** The list page's own mount-time check (`team-settings-client.tsx`) — "is there a bulk import still
 * running, possibly started before a reload (or in a tab that's now closed)." Tenant-scoped, not
 * scoped to the requesting admin alone — unlike AI-generation jobs, an import another admin started
 * still affects the same team list every manager is looking at. Capped small server-side since this
 * should normally return 0 or 1 rows. */
export async function fetchProcessingBulkImportJobs(subdomain: string): Promise<BulkImportJobSummary[]> {
  return fetchJson<BulkImportJobSummary[]>("/team/bulk-import/jobs?status=processing", subdomain);
}

function csvCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Manual CSV-building/download — same approach `learners-tab.tsx`'s own CSV export already
 * established (no library needed for this direction; only *parsing* an uploaded file needs
 * papaparse). Shared here so the modal's template/error-report downloads and the list-page banner's
 * error-report download all go through one implementation. */
export function downloadCsv(filename: string, headerRow: string[], rows: string[][]): void {
  const lines = [headerRow, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");
  const blob = new Blob([lines], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** The list-page banner's own error-report download — necessarily narrower than the modal's own
 * (`bulk-import-modal.tsx` additionally knows about rows the client-side preview step skipped before
 * ever submitting them, which aren't part of a job's server-recorded `results` at all): this only
 * covers rows the server actually attempted and reported back. */
export function downloadBulkImportErrorReport(results: BulkImportResultRow[]): void {
  const rows = results.filter((r) => r.status !== "created").map((r) => [String(r.row), r.email, r.message ?? "Import failed"]);
  downloadCsv("team-import-errors.csv", ["Row", "Email", "Reason"], rows);
}

/** Whether an SMS provider that can send the "verify your number" invitation is configured right now. */
export async function fetchInviteSmsAvailable(subdomain: string): Promise<boolean> {
  try {
    const data = await fetchJson<{ available: boolean }>("/team/invite-sms-status", subdomain);
    return data.available;
  } catch {
    return false;
  }
}
