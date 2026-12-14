"use client";

import { parsePhoneNumberFromString } from "libphonenumber-js";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Papa from "papaparse";
import { CheckCircle2, FileUp, XCircle } from "lucide-react";
import { Button, Modal } from "@tm/ui";
import { downloadCsv, type BulkImportJob, type BulkImportResultRow, type StartBulkImportRow } from "@/lib/team-bulk-import";

export interface BulkImportCustomField {
  fieldKey: string;
  label: string;
  fieldType: string;
  isRequired: boolean;
}

// Mirrors `BULK_IMPORT_MAX_ROWS` in apps/api/src/tenant-auth/tenant-team-routes.ts — kept in sync by
// hand (no shared package boundary between apps/api and apps/web for a single constant like this).
// Enforced here too so an over-large file gets an immediate, clear message before ever uploading,
// not just a 422 after the round trip.
const MAX_ROWS = 500;
const CSV_ACCEPT = ".csv";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type SystemTarget = "fullName" | "email" | "roleName" | "departmentName" | "phone";
type MappingTarget = SystemTarget | `custom:${string}` | "skip";
type Step = "upload" | "map" | "preview" | "importing" | "results";

const STEP_TITLES: Record<Step, string> = {
  upload: "Import team members",
  map: "Map CSV columns",
  preview: "Preview import",
  importing: "Importing…",
  results: "Import results",
};

interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

interface MappedRow {
  rowNumber: number;
  fullName: string;
  email: string;
  roleName: string;
  departmentName: string;
  /** Optional sign-in phone, normalized to E.164; imported unverified. */
  phone: string;
  customFieldValues: Record<string, unknown>;
  errors: string[];
}

/** Best-effort auto-mapping (case-insensitive exact-or-substring match against each target's own
 * label) — a CSV matching the downloaded template needs zero manual mapping, while an admin can
 * still override anything that guesses wrong on the Map step. */
function guessMapping(header: string, customFields: BulkImportCustomField[]): MappingTarget {
  const h = header.trim().toLowerCase();
  if (!h) return "skip";
  if (h === "full name" || h === "fullname" || h === "name" || h.includes("full name")) return "fullName";
  if (h.includes("email")) return "email";
  if (h.includes("phone") || h.includes("mobile")) return "phone";
  if (h === "role" || h.includes("role")) return "roleName";
  if (h === "department" || h.includes("department") || h.includes("dept")) return "departmentName";
  const customMatch = customFields.find((f) => {
    const label = f.label.trim().toLowerCase();
    return label === h || h.includes(label);
  });
  return customMatch ? `custom:${customMatch.fieldKey}` : "skip";
}

/** The two network calls this modal needs — injected rather than imported directly, so the exact
 * same multi-step upload/map/preview/import/results flow below serves both callers: the tenant
 * admin's own Settings → Team page (`lib/team-bulk-import.ts`'s `startBulkImport`/
 * `pollBulkImportJob`, tenant-session-authenticated) and the Super Admin Tenant Console's "Import
 * CSV" on a specific tenant's Members tab (`lib/platform-team-bulk-import.ts`'s
 * `startTenantBulkImport`/`pollTenantBulkImportJob`, Super-Admin-session-authenticated, targeting
 * the tenant by id instead of by subdomain cookie). Neither caller's own ids/subdomain need to be
 * known in here at all — each just closes over whatever it needs when building this object. */
export interface BulkImportApi {
  start: (rows: StartBulkImportRow[]) => Promise<{ jobId: string }>;
  poll: (jobId: string, onUpdate?: (job: BulkImportJob) => void) => Promise<BulkImportJob>;
  /** Optional: whether invitation texts can be sent right now (callers that can't tell omit it). */
  smsAvailable?: () => Promise<boolean>;
}

/**
 * CSV Bulk Import of Team Members — a multi-step `Modal` (upload → map columns → preview & validate
 * → import & results), alongside the existing single "Add member" drawer/modal each caller already
 * has. Client-side validation in the Preview step is cheap, fast feedback only — the server is the
 * authoritative check either way, since it can catch things this step can't (e.g. an email that's
 * free within the file but already exists in the tenant). Column mapping targets human-readable
 * role/department *names*, not ids — the server resolves those itself, mirroring what a CSV
 * realistically contains.
 */
export default function BulkImportModal({
  open,
  onClose,
  api,
  tenantCustomFields,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  api: BulkImportApi;
  tenantCustomFields: BulkImportCustomField[];
  onImported: () => void;
}) {
  const [step, setStep] = useState<Step>("upload");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<Record<string, MappingTarget>>({});
  const [mappedRows, setMappedRows] = useState<MappedRow[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importProgress, setImportProgress] = useState<{ processed: number; total: number } | null>(null);
  const [results, setResults] = useState<BulkImportResultRow[] | null>(null);

  const isMountedRef = useRef(true);
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Bumped at the start of every `handleImport` call and by `reset()` — the background job is now
  // durable server-side (survives the modal closing), but this component instance's own polling loop
  // isn't automatically invalidated just because the admin closed and reopened the modal (`Modal`
  // itself only hides while closed, it doesn't unmount — see its own doc comment). Without this guard,
  // a stale poll from an import the admin already closed out of could still land and clobber whatever
  // this modal instance is showing now (e.g. flip back to "results" after the admin navigated back to
  // "upload" to start a fresh one). Checked before every `setStep`/`setResults`/`setImportProgress`
  // call inside `handleImport`, the same way `isMountedRef` guards against updates after unmount.
  const importAttemptRef = useRef(0);

  function reset() {
    importAttemptRef.current += 1;
    setStep("upload");
    setUploadError(null);
    setParsed(null);
    setMapping({});
    setMappedRows([]);
    setImportError(null);
    setImportProgress(null);
    setResults(null);
  }

  function handleClose() {
    // No "block close mid-flight" guard anymore — the import now runs as a durable background job
    // (`POST .../bulk-import` replies as soon as the job is created), so closing just stops watching
    // it locally; `team-settings-client.tsx`'s own banner is what picks it back up.
    reset();
    onClose();
  }

  function downloadTemplate() {
    const header = ["Full name", "Email", "Phone (with country code)", "Role", "Department", ...tenantCustomFields.map((f) => f.label)];
    downloadCsv("team-import-template.csv", header, []);
  }

  async function handleFileSelected(file: File | undefined) {
    if (!file) return;
    setUploadError(null);
    if (!file.name.toLowerCase().endsWith(".csv")) {
      setUploadError("Please upload a .csv file.");
      return;
    }

    const text = await file.text();
    const result = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: true });
    if (result.errors.length > 0) {
      setUploadError(`Couldn't read that file — ${result.errors[0].message}.`);
      return;
    }
    const headers = result.meta.fields ?? [];
    if (headers.length === 0 || result.data.length === 0) {
      setUploadError("That file doesn't have any rows to import.");
      return;
    }
    if (result.data.length > MAX_ROWS) {
      setUploadError(`This file has ${result.data.length} rows — bulk import supports up to ${MAX_ROWS} at a time. Split it into multiple files and try again.`);
      return;
    }

    const initialMapping: Record<string, MappingTarget> = {};
    const usedTargets = new Set<MappingTarget>();
    for (const header of headers) {
      const guess = guessMapping(header, tenantCustomFields);
      const target = guess !== "skip" && usedTargets.has(guess) ? "skip" : guess;
      initialMapping[header] = target;
      if (target !== "skip") usedTargets.add(target);
    }

    setParsed({ headers, rows: result.data });
    setMapping(initialMapping);
    setStep("map");
  }

  function setColumnMapping(header: string, target: MappingTarget) {
    setMapping((prev) => {
      const next: Record<string, MappingTarget> = { ...prev, [header]: target };
      if (target !== "skip") {
        // One column per target — if another column already claims this target, clear it rather
        // than silently letting two columns both feed the same field.
        for (const h of Object.keys(next)) {
          if (h !== header && next[h] === target) next[h] = "skip";
        }
      }
      return next;
    });
  }

  const mappingByTarget = useMemo(() => {
    const byTarget: Record<string, string> = {};
    for (const [header, target] of Object.entries(mapping)) {
      if (target !== "skip") byTarget[target] = header;
    }
    return byTarget;
  }, [mapping]);

  // Every member needs a name, a role, and at least one way to reach them — an email or a phone number.
  const mappingComplete = !!mappingByTarget.fullName && !!mappingByTarget.roleName && (!!mappingByTarget.email || !!mappingByTarget.phone);

  function buildPreview() {
    if (!parsed) return;
    const seenEmailRows = new Map<string, number>();
    const built: MappedRow[] = parsed.rows.map((csvRow, index) => {
      const rowNumber = index + 1;
      const fullName = (csvRow[mappingByTarget.fullName] ?? "").trim();
      const email = mappingByTarget.email ? (csvRow[mappingByTarget.email] ?? "").trim() : "";
      const roleName = (csvRow[mappingByTarget.roleName] ?? "").trim();
      const departmentName = mappingByTarget.departmentName ? (csvRow[mappingByTarget.departmentName] ?? "").trim() : "";
      const rawPhone = mappingByTarget.phone ? (csvRow[mappingByTarget.phone] ?? "").trim() : "";
      const parsedPhone = rawPhone ? parsePhoneNumberFromString(rawPhone) : undefined;

      const customFieldValues: Record<string, unknown> = {};
      const errors: string[] = [];

      for (const field of tenantCustomFields) {
        const header = mappingByTarget[`custom:${field.fieldKey}`];
        if (!header) continue;
        const rawValue = (csvRow[header] ?? "").trim();
        if (!rawValue) {
          if (field.isRequired) errors.push(`${field.label} is required`);
          continue;
        }
        if (field.fieldType === "number") {
          const n = Number(rawValue);
          if (Number.isNaN(n)) errors.push(`${field.label} must be a number`);
          else customFieldValues[field.fieldKey] = n;
        } else if (field.fieldType === "multiselect") {
          customFieldValues[field.fieldKey] = rawValue
            .split(/[,;]/)
            .map((v) => v.trim())
            .filter(Boolean);
        } else {
          customFieldValues[field.fieldKey] = rawValue;
        }
      }

      if (!fullName) errors.push("Full name is required");
      if (!email && !rawPhone) errors.push("Email or phone number is required");
      else if (email && !EMAIL_RE.test(email)) errors.push("Email doesn't look valid");
      if (!roleName) errors.push("Role is required");
      if (rawPhone && !(parsedPhone && parsedPhone.isValid())) {
        errors.push("Phone number must include the country code, e.g. +2348012345678");
      }

      if (email) {
        const lower = email.toLowerCase();
        const firstSeenRow = seenEmailRows.get(lower);
        if (firstSeenRow !== undefined) {
          errors.push(`Duplicate email in this file (also on row ${firstSeenRow})`);
        } else {
          seenEmailRows.set(lower, rowNumber);
        }
      }

      return { rowNumber, fullName, email, roleName, departmentName, phone: parsedPhone?.isValid() ? parsedPhone.number : "", customFieldValues, errors };
    });
    setMappedRows(built);
    setStep("preview");
  }

  const validRows = mappedRows.filter((r) => r.errors.length === 0);
  const invalidRows = mappedRows.filter((r) => r.errors.length > 0);
  // Each imported member with a phone number is texted once (they're all new, so none are verified yet).
  const smsCount = validRows.filter((r) => r.phone).length;
  const [smsAvailable, setSmsAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (step !== "preview" || smsCount === 0 || !api.smsAvailable) return;
    let cancelled = false;
    void api.smsAvailable().then((ok) => {
      if (!cancelled) setSmsAvailable(ok);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, smsCount]);

  async function handleImport() {
    const attempt = ++importAttemptRef.current;
    setStep("importing");
    setImportError(null);
    setImportProgress({ processed: 0, total: validRows.length });
    try {
      const { jobId } = await api.start(
        validRows.map((r) => ({
          rowNumber: r.rowNumber,
          fullName: r.fullName,
          email: r.email || undefined,
          roleName: r.roleName,
          departmentName: r.departmentName || undefined,
          phone: r.phone || undefined,
          customFieldValues: Object.keys(r.customFieldValues).length > 0 ? r.customFieldValues : undefined,
        })),
      );
      const job = await api.poll(jobId, (update) => {
        if (!isMountedRef.current || importAttemptRef.current !== attempt) return;
        setImportProgress({ processed: update.processedRows, total: update.totalRows });
      });
      if (!isMountedRef.current || importAttemptRef.current !== attempt) return;
      setResults(job.results);
      setStep("results");
      onImported();
    } catch (err) {
      if (!isMountedRef.current || importAttemptRef.current !== attempt) return;
      setImportError((err as Error).message);
      setStep("preview");
    }
  }

  const resultByRow = useMemo(() => new Map((results ?? []).map((r) => [r.row, r])), [results]);
  const displayRows = mappedRows.map((r) => {
    if (r.errors.length > 0) {
      return { rowNumber: r.rowNumber, fullName: r.fullName, email: r.email || r.phone, status: "skipped" as const, message: r.errors.join("; ") };
    }
    const serverResult = resultByRow.get(r.rowNumber);
    return {
      rowNumber: r.rowNumber,
      fullName: r.fullName,
      email: r.email || r.phone,
      status: serverResult?.status ?? "error",
      message: serverResult?.message ?? "",
    };
  });
  const createdCount = displayRows.filter((r) => r.status === "created").length;
  const failedCount = displayRows.length - createdCount;

  function downloadErrorReport() {
    const rows = displayRows.filter((r) => r.status !== "created").map((r) => [String(r.rowNumber), r.email, r.message]);
    downloadCsv("team-import-errors.csv", ["Row", "Email", "Reason"], rows);
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      onBack={step === "map" ? () => setStep("upload") : step === "preview" ? () => setStep("map") : undefined}
      title={STEP_TITLES[step]}
      size="lg"
    >
      {step === "upload" && (
        <div className="flex min-h-[420px] flex-col gap-4">
          <p className="text-sm text-secondary">
            Upload a CSV with each new member&apos;s full name, role, and an email or phone number, plus (optionally) department and custom fields.
            Members with an email get an email with a one-time password; members with a phone number get a text message with a link to verify their number and set a password.
          </p>
          <button type="button" onClick={downloadTemplate} className="cursor-pointer self-start text-sm font-medium text-cta underline">
            Download CSV template
          </button>

          {uploadError && <p className="banner-error">{uploadError}</p>}

          <input
            id="team-bulk-import-file"
            type="file"
            accept={CSV_ACCEPT}
            className="hidden"
            onChange={(e) => {
              handleFileSelected(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <label
            htmlFor="team-bulk-import-file"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              handleFileSelected(e.dataTransfer.files?.[0]);
            }}
            className="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-dashed border-border bg-slate-50 px-4 py-3 text-left hover:bg-slate-100"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-secondary">
              <FileUp className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-secondary">
                <span className="font-semibold underline">Click to upload</span> or drag and drop
              </span>
              <span className="block text-xs text-muted">CSV up to {MAX_ROWS} rows</span>
            </span>
          </label>
        </div>
      )}

      {step === "map" && parsed && (
        <div className="flex min-h-[420px] flex-col">
          <div className="flex-1">
            <p className="mb-3 text-sm text-secondary">Match each column in your file to a field. We&apos;ve pre-filled our best guess — override anything that&apos;s wrong.</p>
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-sm">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">CSV column</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Sample</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Maps to</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.headers.map((header) => {
                    const samples = parsed.rows
                      .slice(0, 2)
                      .map((r) => r[header])
                      .filter(Boolean)
                      .join(", ");
                    return (
                      <tr key={header} className="border-t border-border">
                        <td className="px-3 py-2 font-medium text-primary">{header}</td>
                        <td className="max-w-[220px] truncate px-3 py-2 text-secondary" title={samples}>
                          {samples || "—"}
                        </td>
                        <td className="px-3 py-2">
                          <select
                            className="field-input"
                            value={mapping[header] ?? "skip"}
                            onChange={(e) => setColumnMapping(header, e.target.value as MappingTarget)}
                          >
                            <option value="skip">Don&apos;t import this column</option>
                            <option value="fullName">Full name</option>
                            <option value="email">Email</option>
                            <option value="roleName">Role</option>
                            <option value="departmentName">Department</option>
                            <option value="phone">Sign-in phone number (with country code)</option>
                            {tenantCustomFields.map((f) => (
                              <option key={f.fieldKey} value={`custom:${f.fieldKey}`}>
                                {f.label}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!mappingComplete && <p className="mt-3 text-xs text-muted">Full name and Role must be mapped, plus Email or Sign-in phone number.</p>}
          </div>
          <div className="mt-6 flex justify-end">
            <Button onClick={buildPreview} disabled={!mappingComplete}>
              Continue
            </Button>
          </div>
        </div>
      )}

      {step === "preview" && (
        <div className="flex min-h-[420px] flex-col">
          <div className="flex-1">
            <p className="mb-3 text-sm text-secondary">
              {validRows.length} of {mappedRows.length} row{mappedRows.length === 1 ? "" : "s"} will be imported
              {invalidRows.length > 0 ? `; ${invalidRows.length} have errors and will be skipped.` : "."}
            </p>
            {smsCount > 0 && (
              <p
                className={`mb-3 rounded-md border px-3 py-2 text-sm ${
                  smsAvailable === false ? "border-amber-200 bg-amber-50 text-amber-800" : "border-border bg-slate-50 text-secondary"
                }`}
              >
                {smsAvailable === false
                  ? `${smsCount} member${smsCount === 1 ? " has" : "s have"} a phone number, but no SMS provider is set up to text them. They'll still be created; you can resend the text later.`
                  : `${smsCount} text message${smsCount === 1 ? "" : "s"} will be sent when you import (one per member with a phone number). Each is billed by your SMS provider.`}
              </p>
            )}
            {importError && <p className="banner-error mb-3">{importError}</p>}
            <div className="max-h-[340px] overflow-y-auto rounded-lg border border-border">
              <div className="table-scroll">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-50">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Row</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Name</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Email / phone</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Role</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {mappedRows.map((r) => (
                    <tr key={r.rowNumber} className="border-t border-border">
                      <td className="px-3 py-2 text-secondary">{r.rowNumber}</td>
                      <td className="px-3 py-2 text-primary">{r.fullName || "—"}</td>
                      <td className="px-3 py-2 text-secondary">{r.email || r.phone || "—"}</td>
                      <td className="px-3 py-2 text-secondary">{r.roleName || "—"}</td>
                      <td className="px-3 py-2">
                        {r.errors.length === 0 ? (
                          <span className="flex items-center gap-1 text-emerald-600">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Valid
                          </span>
                        ) : (
                          <span className="flex items-center gap-1 text-red-600" title={r.errors.join("; ")}>
                            <XCircle className="h-3.5 w-3.5 shrink-0" /> {r.errors[0]}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </div>
          </div>
          <div className="mt-6 flex justify-end">
            <Button onClick={handleImport} disabled={validRows.length === 0}>
              Import {validRows.length} member{validRows.length === 1 ? "" : "s"}
            </Button>
          </div>
        </div>
      )}

      {step === "importing" && (
        <div className="flex min-h-[420px] flex-col items-center justify-center gap-3">
          <span className="btn-spinner text-sky-600" aria-hidden="true" />
          <p className="text-sm text-secondary">
            Importing members{importProgress ? ` — ${importProgress.processed} of ${importProgress.total} processed` : "…"}
          </p>
          <p className="text-xs text-muted">
            Feel free to close this — the import keeps running, and you&apos;ll see a summary on the team list once it&apos;s done.
          </p>
        </div>
      )}

      {step === "results" && (
        <div className="flex min-h-[420px] flex-col">
          <div className="flex-1">
            <p className="mb-3 text-sm text-secondary">
              {createdCount} member{createdCount === 1 ? "" : "s"} created
              {failedCount > 0 ? `, ${failedCount} failed.` : "."}
            </p>
            <div className="max-h-[340px] overflow-y-auto rounded-lg border border-border">
              <div className="table-scroll">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-50">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Row</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Name</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Email / phone</th>
                    <th className="px-3 py-2 text-left font-medium text-slate-600">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {displayRows.map((r) => (
                    <tr key={r.rowNumber} className="border-t border-border">
                      <td className="px-3 py-2 text-secondary">{r.rowNumber}</td>
                      <td className="px-3 py-2 text-primary">{r.fullName || "—"}</td>
                      <td className="px-3 py-2 text-secondary">{r.email || "—"}</td>
                      <td className="px-3 py-2">
                        {r.status === "created" ? (
                          <span className="flex items-center gap-1 text-emerald-600">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Created
                          </span>
                        ) : (
                          <span className="flex items-center gap-1 text-red-600" title={r.message}>
                            <XCircle className="h-3.5 w-3.5 shrink-0" /> {r.message || "Failed"}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </div>
          </div>
          <div className="mt-6 flex justify-between">
            <Button variant="secondary" onClick={downloadErrorReport} disabled={failedCount === 0}>
              Download error report
            </Button>
            <Button onClick={handleClose}>Done</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
