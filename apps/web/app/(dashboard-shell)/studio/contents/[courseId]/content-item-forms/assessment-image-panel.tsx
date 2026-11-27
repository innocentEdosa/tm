"use client";

import { useState } from "react";
import Image from "next/image";
import { useQuery } from "@tanstack/react-query";
import { Image as ImageIcon, Plus } from "lucide-react";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import type { TenantFile } from "@/lib/course-api-types";
import { IMAGE_CONTENT_TYPES } from "@/lib/file-format";
import ExistingFilePicker from "../existing-file-picker";

/**
 * Standalone Assessments' own "Assessment image" uploader (Assessment Builder Details tab) — mirrors
 * `create-course-client.tsx`'s `MediaPanel` almost exactly: same dropzone/"Change image" hover
 * treatment, plus the same inline strip of recent tenant image files (reusing the exact same
 * `fetchTenantFiles`/`ExistingFilePicker` plumbing that panel's own drawer uses) for one-click reuse,
 * with a trailing "+" tile opening that same drawer for the full, searchable/paginated list. Upload
 * mechanism (immediate upload on selection, no separate save step) mirrors the course thumbnail's own
 * behavior exactly.
 */
export default function AssessmentImagePanel({
  imageUrl,
  uploading,
  error,
  disabled,
  disabledReason,
  onUpload,
  onReuse,
}: {
  imageUrl: string | null;
  uploading: boolean;
  error: string | null;
  /** True until the assessment has a real id to upload against (mirrors question media's own "save
   * the title first" gate) — shows `disabledReason` in place of the dropzone instead of a control that
   * would silently no-op. */
  disabled: boolean;
  disabledReason?: string;
  onUpload: (file: File | undefined) => void;
  onReuse: (file: TenantFile) => Promise<void>;
}) {
  const api = useCourseEditorApi();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [reusingId, setReusingId] = useState<string | null>(null);
  const [reuseError, setReuseError] = useState<string | null>(null);

  // Same query key `existing-file-picker.tsx`'s own drawer uses — this strip and that drawer always
  // agree, and opening the drawer never triggers a second fetch of data already in cache.
  const filesQuery = useQuery({
    queryKey: ["tenant-files", api.cacheScope],
    queryFn: () => api.fetchTenantFiles!(),
    enabled: !disabled && !!api.fetchTenantFiles,
  });
  const recentImages = (filesQuery.data ?? []).filter((f) => f.thumbnailUrl && f.contentType && IMAGE_CONTENT_TYPES.includes(f.contentType)).slice(0, 3);

  async function handleReuse(file: TenantFile) {
    setReuseError(null);
    setReusingId(file.id);
    try {
      await onReuse(file);
      setDrawerOpen(false);
    } catch (err) {
      setReuseError((err as Error).message);
    } finally {
      setReusingId(null);
    }
  }

  if (disabled) {
    return (
      <div>
        <p className="mb-3 text-sm font-semibold text-primary">Assessment image</p>
        <div className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-slate-50 px-6 py-10 text-center">
          <ImageIcon className="h-5 w-5 text-disabled" />
          <p className="text-xs text-muted">{disabledReason}</p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <p className="mb-3 text-sm font-semibold text-primary">Assessment image</p>
      {error && <p className="banner-error mb-2">{error}</p>}
      <input
        id="assessment-image-input"
        type="file"
        accept=".jpeg,.jpg,.png,.gif,.webp"
        className="hidden"
        disabled={uploading}
        onChange={(e) => {
          onUpload(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {imageUrl ? (
        <div className="group relative aspect-video w-full max-w-md overflow-hidden rounded-xl border border-border bg-slate-50">
          <Image src={imageUrl} alt="" fill sizes="320px" className="object-cover" />
          <label
            htmlFor="assessment-image-input"
            className={`absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-primary/0 text-center opacity-0 transition-opacity group-hover:bg-primary/50 group-hover:opacity-100 ${
              uploading ? "cursor-not-allowed" : "cursor-pointer"
            }`}
          >
            <span className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-primary shadow-card-sm">{uploading ? "Uploading…" : "Change image"}</span>
          </label>
        </div>
      ) : (
        <label
          htmlFor="assessment-image-input"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (!uploading) onUpload(e.dataTransfer.files?.[0]);
          }}
          className={`flex w-full max-w-md flex-col items-center justify-center gap-2.5 rounded-xl border border-border bg-slate-50 px-6 py-10 text-center transition-colors ${
            uploading ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:border-cta/40 hover:bg-cta/5"
          }`}
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-secondary shadow-card-sm">
            <ImageIcon className="h-4.5 w-4.5" />
          </span>
          <div>
            <p className="text-sm font-semibold text-primary">{uploading ? "Uploading…" : "Upload assessment image"}</p>
            {!uploading && <p className="mt-0.5 text-xs text-muted">Drag &amp; drop or click to browse</p>}
          </div>
          <p className="text-xs text-disabled">JPG, PNG, GIF or WebP · 5MB max</p>
        </label>
      )}

      {recentImages.length > 0 && (
        <div className="mt-4">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="mb-2 flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-secondary hover:text-primary hover:underline"
          >
            <ImageIcon className="h-3.5 w-3.5" />
            Or choose from existing files
          </button>
          <div className="flex flex-wrap gap-2">
            {recentImages.map((file) => (
              <button
                key={file.id}
                type="button"
                title={file.fileName}
                disabled={reusingId !== null}
                onClick={() => handleReuse(file)}
                className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Image src={file.thumbnailUrl!} alt={file.fileName} fill sizes="56px" className="object-cover" />
                {reusingId === file.id && (
                  <span className="absolute inset-0 flex items-center justify-center bg-white/70">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-cta border-t-transparent" />
                  </span>
                )}
              </button>
            ))}
            <button
              type="button"
              aria-label="Browse all existing files"
              title="Browse all existing files"
              onClick={() => setDrawerOpen(true)}
              className="flex h-14 w-14 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-dashed border-border text-secondary hover:border-cta/40 hover:bg-cta/5 hover:text-cta"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
      {recentImages.length === 0 && (
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="mt-3 flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-secondary hover:text-primary hover:underline"
        >
          <ImageIcon className="h-3.5 w-3.5" />
          Or choose from existing files
        </button>
      )}

      <ExistingFilePicker
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title="Choose an existing image"
        allowedContentTypes={IMAGE_CONTENT_TYPES}
        onUse={handleReuse}
        usingId={reusingId}
        error={reuseError}
        variant="grid"
      />
    </div>
  );
}
