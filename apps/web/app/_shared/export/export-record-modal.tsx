"use client";

import { useState } from "react";
import { File as FileIcon, FileSpreadsheet, FileText } from "lucide-react";
import { Modal, ContentTypeCard } from "@tm/ui";
import { capitalizeFirst } from "@/lib/capitalize-first";
import { exportDataset, type ExportDataset, type ExportFormat } from "@/lib/record-export";

/**
 * "Export" row action for a Training Request or a TNA participant's responses: pick CSV, Excel or
 * PDF, and the file is built in the browser from the same data the detail page reads (`load`), so no
 * extra permission is involved. Open whenever `open` is true.
 */
export default function ExportRecordModal({
  open,
  title,
  load,
  onClose,
}: {
  open: boolean;
  title: string;
  load: () => Promise<ExportDataset>;
  onClose: () => void;
}) {
  const [busyFormat, setBusyFormat] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);

  function close() {
    if (busyFormat) return;
    setError(null);
    onClose();
  }

  async function handleExport(format: ExportFormat) {
    setError(null);
    setBusyFormat(format);
    try {
      await exportDataset(await load(), format);
      setError(null);
      setBusyFormat(null);
      onClose();
    } catch (err) {
      setError((err as Error).message || "Couldn't export. Try again.");
      setBusyFormat(null);
    }
  }

  const label = (format: ExportFormat, text: string) => (busyFormat === format ? "Preparing…" : text);

  return (
    <Modal open={open} onClose={close} title={`Export "${capitalizeFirst(title)}"`} size="lg">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-secondary">Choose a file format. The export includes the details and every answer.</p>
        {error && <div className="banner-error">{error}</div>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <ContentTypeCard
            icon={<FileText className="h-4 w-4" />}
            iconBg="bg-emerald-600"
            title={label("csv", "CSV")}
            description="Plain spreadsheet data"
            selected={false}
            onClick={() => handleExport("csv")}
          />
          <ContentTypeCard
            icon={<FileSpreadsheet className="h-4 w-4" />}
            iconBg="bg-green-700"
            title={label("xlsx", "Excel")}
            description="A formatted .xlsx workbook"
            selected={false}
            onClick={() => handleExport("xlsx")}
          />
          <ContentTypeCard
            icon={<FileIcon className="h-4 w-4" />}
            iconBg="bg-red-600"
            title={label("pdf", "PDF")}
            description="A readable report"
            selected={false}
            onClick={() => handleExport("pdf")}
          />
        </div>
      </div>
    </Modal>
  );
}
