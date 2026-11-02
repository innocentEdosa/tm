import { tenantFetch } from "./tenant-api-client";
import { displayFieldValue } from "./field-value-format";

/**
 * Single-record export for a Training Request or a TNA participant's responses. The dataset is built
 * from the same endpoints the detail pages already read, so a caller can only export what they could
 * already open — no separate export permission or endpoint. One row per record (a TNA participant can
 * have several responses → one row each); columns are the record's details plus every form answer.
 */
export interface ExportDataset {
  title: string;
  subtitle?: string;
  fileBaseName: string;
  columns: string[];
  rows: string[][];
}

export type ExportFormat = "csv" | "xlsx" | "pdf";

interface FormFieldDefinition {
  fieldKey: string;
  label: string;
  fieldType: string;
  isSystem: boolean;
}

function formatDate(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

const STATUS_LABEL: Record<string, string> = { draft: "Draft", submitted: "Submitted", approved: "Approved" };
const APPROVAL_LABEL: Record<string, string> = { pending: "Pending", under_review: "Under review", approved: "Approved" };

export async function buildTrainingRequestExport(subdomain: string, trainingNeedId: string): Promise<ExportDataset> {
  const [entry, fieldDefs, values] = await Promise.all([
    tenantFetch<{
      data: {
        title: string;
        departmentName: string | null;
        priority: string;
        status: string;
        createdByName: string | null;
        submittedAt: string | null;
        approvedByName: string | null;
        approvedAt: string | null;
      };
    }>(`/training-needs/${trainingNeedId}`, { subdomain }),
    tenantFetch<{ data: FormFieldDefinition[] }>("/form-fields?formKey=training_needs_analysis", { subdomain }),
    tenantFetch<{ data: Record<string, unknown> }>(`/custom-field-values?formKey=training_needs_analysis&entityId=${trainingNeedId}`, {
      subdomain,
    }),
  ]);
  const e = entry.data;
  const customFields = fieldDefs.data.filter((f) => !f.isSystem);

  return {
    title: e.title,
    subtitle: "Training request",
    fileBaseName: `training-request-${e.title}`,
    columns: [
      "Title",
      "Department",
      "Priority",
      "Status",
      "Created by",
      "Submitted",
      "Approved by",
      "Approved on",
      ...customFields.map((f) => f.label),
    ],
    rows: [
      [
        e.title,
        e.departmentName ?? "",
        e.priority.charAt(0).toUpperCase() + e.priority.slice(1),
        STATUS_LABEL[e.status] ?? e.status,
        e.createdByName ?? "",
        formatDate(e.submittedAt),
        e.approvedByName ?? "",
        formatDate(e.approvedAt),
        ...customFields.map((f) => displayFieldValue(values.data[f.fieldKey])),
      ],
    ],
  };
}

export async function buildTnaAssignmentExport(subdomain: string, exerciseId: string, assignmentId: string): Promise<ExportDataset> {
  const [exercise, assignment, fieldDefs, objectives] = await Promise.all([
    tenantFetch<{ data: { title: string } }>(`/tna-exercises/${exerciseId}`, { subdomain }),
    tenantFetch<{
      data: {
        userName: string | null;
        userEmail: string | null;
        departmentName: string | null;
        responses: { id: string; status: string; submittedAt: string | null; approvalStatus: string; values: Record<string, unknown> }[];
      };
    }>(`/tna-exercises/${exerciseId}/assignments/${assignmentId}`, { subdomain }),
    tenantFetch<{ data: FormFieldDefinition[] }>("/form-fields?formKey=tna_response", { subdomain }),
    tenantFetch<{ data: { id: string; title: string }[] }>("/tna-assignments/business-objectives", { subdomain }),
  ]);
  const a = assignment.data;
  const objectiveTitleById = new Map(objectives.data.map((o) => [o.id, o.title]));
  const submitted = a.responses.filter((r) => r.status === "submitted");
  if (submitted.length === 0) throw new Error("This participant has no submitted responses to export.");

  return {
    title: a.userName ?? "TNA response",
    subtitle: `${exercise.data.title} — Training Needs Analysis`,
    fileBaseName: `tna-${exercise.data.title}-${a.userName ?? "response"}`,
    columns: [
      "Exercise",
      "Participant",
      "Email",
      "Department",
      "Response",
      "Submitted",
      "Approval status",
      ...fieldDefs.data.map((f) => f.label),
    ],
    rows: submitted.map((r, index) => [
      exercise.data.title,
      a.userName ?? "",
      a.userEmail ?? "",
      a.departmentName ?? "",
      `Response ${index + 1}`,
      formatDate(r.submittedAt),
      APPROVAL_LABEL[r.approvalStatus] ?? r.approvalStatus,
      ...fieldDefs.data.map((f) => {
        const raw = r.values[f.fieldKey];
        return f.fieldType === "entity_select" && typeof raw === "string" ? (objectiveTitleById.get(raw) ?? raw) : displayFieldValue(raw);
      }),
    ]),
  };
}

function toSafeFileName(base: string, extension: string): string {
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${slug || "export"}.${extension}`;
}

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function csvCell(value: string): string {
  // A leading =,+,-,@ makes Excel treat a cell as a formula — prefix it so free-text answers can't
  // run as one (CSV injection).
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function buildCsv(dataset: ExportDataset): Blob {
  const lines = [dataset.columns, ...dataset.rows].map((row) => row.map(csvCell).join(","));
  // BOM so Excel reads UTF-8 (accents, non-Latin names) correctly.
  return new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
}

async function buildXlsx(dataset: ExportDataset): Promise<Blob> {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const header = dataset.columns.map((value) => ({ value, fontWeight: "bold" as const }));
  const body = dataset.rows.map((row) => row.map((value) => ({ value, type: String })));
  return writeXlsxFile([header, ...body]).toBlob();
}

async function buildPdf(dataset: ExportDataset): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const margin = 48;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const textWidth = pageWidth - margin * 2;
  let y = margin;

  function ensureSpace(height: number) {
    if (y + height > pageHeight - margin) {
      doc.addPage();
      y = margin;
    }
  }

  doc.setFont("helvetica", "bold").setFontSize(18).setTextColor(20, 24, 40);
  for (const line of doc.splitTextToSize(dataset.title, textWidth) as string[]) {
    ensureSpace(24);
    doc.text(line, margin, y);
    y += 24;
  }
  if (dataset.subtitle) {
    doc.setFont("helvetica", "normal").setFontSize(11).setTextColor(100, 110, 130);
    ensureSpace(18);
    doc.text(dataset.subtitle, margin, y);
    y += 18;
  }
  y += 10;

  dataset.rows.forEach((row, rowIndex) => {
    if (dataset.rows.length > 1) {
      ensureSpace(30);
      doc.setFont("helvetica", "bold").setFontSize(13).setTextColor(20, 24, 40);
      doc.text(`Response ${rowIndex + 1}`, margin, y + 10);
      y += 28;
    }
    dataset.columns.forEach((label, columnIndex) => {
      const value = row[columnIndex];
      if (!value) return;
      const lines = doc.splitTextToSize(value, textWidth) as string[];
      ensureSpace(16 + lines.length * 14 + 8);
      doc.setFont("helvetica", "bold").setFontSize(8.5).setTextColor(100, 110, 130);
      doc.text(label.toUpperCase(), margin, y);
      y += 14;
      doc.setFont("helvetica", "normal").setFontSize(11).setTextColor(20, 24, 40);
      for (const line of lines) {
        doc.text(line, margin, y);
        y += 14;
      }
      y += 8;
    });
    y += 8;
  });

  return doc.output("blob");
}

export async function exportDataset(dataset: ExportDataset, format: ExportFormat): Promise<void> {
  const blob = format === "csv" ? buildCsv(dataset) : format === "xlsx" ? await buildXlsx(dataset) : await buildPdf(dataset);
  download(blob, toSafeFileName(dataset.fileBaseName, format));
}

/** Every submitted response of one TNA exercise as a single dataset — one row per response, in the
 * same column layout as the per-participant export. Read through the exercise-wide responses endpoint,
 * which applies the caller's read scope (a department-scoped viewer exports only their department). */
export async function buildTnaExerciseExport(subdomain: string, exerciseId: string): Promise<ExportDataset> {
  const [exercise, responses, fieldDefs, objectives] = await Promise.all([
    tenantFetch<{ data: { title: string } }>(`/tna-exercises/${exerciseId}`, { subdomain }),
    tenantFetch<{
      data: {
        responseId: string;
        participantName: string | null;
        participantEmail: string | null;
        departmentName: string | null;
        submittedAt: string | null;
        approvalStatus: string;
        values: Record<string, unknown>;
      }[];
      truncated: boolean;
    }>(`/tna-exercises/${exerciseId}/responses`, { subdomain }),
    tenantFetch<{ data: FormFieldDefinition[] }>("/form-fields?formKey=tna_response", { subdomain }),
    tenantFetch<{ data: { id: string; title: string }[] }>("/tna-assignments/business-objectives", { subdomain }),
  ]);
  if (responses.data.length === 0) throw new Error("There are no submitted responses to export yet.");
  const objectiveTitleById = new Map(objectives.data.map((o) => [o.id, o.title]));

  return {
    title: exercise.data.title,
    subtitle: `Training Needs Analysis — ${responses.data.length} response${responses.data.length === 1 ? "" : "s"}${responses.truncated ? " (first 5,000 only)" : ""}`,
    fileBaseName: `tna-${exercise.data.title}-all-responses`,
    columns: ["Exercise", "Participant", "Email", "Department", "Submitted", "Approval status", ...fieldDefs.data.map((f) => f.label)],
    rows: responses.data.map((r) => [
      exercise.data.title,
      r.participantName ?? "",
      r.participantEmail ?? "",
      r.departmentName ?? "",
      formatDate(r.submittedAt),
      APPROVAL_LABEL[r.approvalStatus] ?? r.approvalStatus,
      ...fieldDefs.data.map((f) => {
        const raw = r.values[f.fieldKey];
        return f.fieldType === "entity_select" && typeof raw === "string" ? (objectiveTitleById.get(raw) ?? raw) : displayFieldValue(raw);
      }),
    ]),
  };
}
