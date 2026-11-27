"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { Plus, X } from "lucide-react";
import { Input } from "@tm/ui";
import { reuseDraftCover, uploadDraftCover, type CourseDraft } from "@/lib/ai-course-drafts";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import type { DeliveryMode, DurationUnit, TenantFile } from "@/lib/course-api-types";
import { IMAGE_CONTENT_TYPES } from "@/lib/file-format";
import CategoryCombobox from "@/app/(dashboard-shell)/studio/contents/category-combobox";
import CourseMediaPanel from "@/app/_shared/create-course/course-media-panel";
import { DELIVERY_MODE_LABEL, DURATION_UNIT_LABEL } from "@/app/_shared/create-course/course-field-options";
import type { OutlineEditor } from "./use-outline-editor";

// Tiptap/ProseMirror is heavy — code-split, same as the manual create page.
const RichTextEditor = dynamic(() => import("@tm/ui").then((mod) => mod.RichTextEditor), {
  ssr: false,
  loading: () => <div className="h-[160px] animate-pulse rounded-lg border border-border bg-slate-50" />,
});

const COVER_MAX_BYTES = 5 * 1024 * 1024;

/** Plain text from the AI becomes paragraphs for the rich-text editor; HTML (already edited) is kept. */
function toEditorHtml(text: string): string {
  if (!text.trim() || text.trimStart().startsWith("<")) return text;
  return text
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/**
 * Course Overview tab — laid out exactly like the manual create page's Overview step: the thumbnail on
 * the left, and on the right a "Course details" card (title, rich description) and a "Course
 * information" card (category, subcategory, delivery mode, estimated duration). `locked` disables the
 * outline fields (lessons are being written; the server refuses outline edits until that finishes).
 * The image is separate from the outline — it is saved to the draft on its own and becomes the
 * course's image when the course is created.
 */
export function OverviewSection({ editor, locked, draft, subdomain, onRefresh }: { editor: OutlineEditor; locked: boolean; draft: CourseDraft; subdomain: string; onRefresh: () => Promise<unknown> }) {
  const api = useCourseEditorApi();
  const { outline, patch } = editor;
  const [localPreview, setLocalPreview] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [durationText, setDurationText] = useState(() => String(outline.duration?.value ?? ""));

  async function handleImageFile(file: File | undefined) {
    if (!file) return;
    if (!IMAGE_CONTENT_TYPES.includes(file.type)) {
      setImageError("Use a JPG, PNG, GIF or WebP image.");
      return;
    }
    if (file.size > COVER_MAX_BYTES) {
      setImageError("That image is too large — 5MB max.");
      return;
    }
    setImageError(null);
    setLocalPreview(URL.createObjectURL(file));
    setUploading(true);
    try {
      await uploadDraftCover(subdomain, draft.id, file);
      await onRefresh();
    } catch (err) {
      setImageError((err as Error).message);
      setLocalPreview(null);
    } finally {
      setUploading(false);
    }
  }

  async function handleReuse(file: TenantFile) {
    await reuseDraftCover(subdomain, draft.id, file.id);
    setLocalPreview(null);
    await onRefresh();
  }

  return (
    <div className="grid grid-cols-1 gap-6 pb-28 lg:grid-cols-[300px_1fr] lg:items-start">
      <CourseMediaPanel imageUrl={localPreview ?? draft.coverUrl} uploading={uploading} error={imageError} onUpload={handleImageFile} onReuse={handleReuse} supportsFileManager={api.supportsFileManager} />

      <fieldset disabled={locked} className="m-0 min-w-0 border-0 p-0">
        <div className="rounded-lg border border-border bg-white p-6 sm:p-8">
          <div className="mb-6">
            <h2 className="text-lg font-semibold text-primary">Course details</h2>
            <p className="mt-1 text-sm text-muted">These details help learners understand what the course is about and how it will be delivered.</p>
          </div>

          <div className="flex flex-col gap-6">
            <div>
              <label className="field-label" htmlFor="create-course-title">
                Title <span className="text-red-600">*</span>
              </label>
              <Input id="create-course-title" placeholder="Write a title here" value={outline.title} onChange={(e) => patch({ title: e.target.value })} required />
            </div>

            <div>
              <label className="field-label" htmlFor="create-course-description">
                Full description
              </label>
              <p className="field-hint mt-0">Give learners a clear overview of what they&apos;ll learn, who the course is for, and what they should expect.</p>
              <RichTextEditor id="create-course-description" defaultValue={toEditorHtml(outline.description)} onChange={(html) => patch({ description: html })} placeholder="Write description here" readOnly={locked} />
            </div>
          </div>

          <div className="my-8 border-t border-border" aria-hidden="true" />

          <div className="mb-6">
            <h2 className="text-lg font-semibold text-primary">Course information</h2>
            <p className="mt-1 text-sm text-muted">Categorise your course and set how it will be delivered.</p>
          </div>

          <div className="flex flex-col gap-6">
            <div>
              <CategoryCombobox value={outline.category} onChange={(category) => patch({ category })} id="create-course-category" />
              <p className="field-hint">Choose the category that best describes this course.</p>
            </div>

            <div>
              <label className="field-label" htmlFor="create-course-subcategory">
                Subcategory
              </label>
              <input id="create-course-subcategory" className="field-input" placeholder="e.g. Workplace Safety" value={outline.subcategory} onChange={(e) => patch({ subcategory: e.target.value })} />
              <p className="field-hint">Choose a subcategory to help learners find this course.</p>
            </div>

            <div>
              <label className="field-label" htmlFor="create-course-delivery-mode">
                Delivery mode
              </label>
              <select id="create-course-delivery-mode" className="field-input" value={outline.deliveryMode} onChange={(e) => patch({ deliveryMode: e.target.value as DeliveryMode })}>
                {Object.entries(DELIVERY_MODE_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <p className="field-hint">How will learners complete this course?</p>
            </div>

            <div className="flex gap-2">
              <div className="flex-1">
                <label className="field-label" htmlFor="create-course-duration">
                  Estimate duration
                </label>
                <Input
                  id="create-course-duration"
                  type="number"
                  min={0}
                  step="any"
                  value={durationText}
                  onChange={(e) => {
                    // Typed text is kept locally; only a valid number is saved, so clearing the field to
                    // type a new value is never "corrected" back by an autosave half-way through.
                    setDurationText(e.target.value);
                    const value = Number(e.target.value);
                    if (e.target.value !== "" && value > 0) patch({ duration: { value, unit: outline.duration?.unit ?? "minutes" } });
                  }}
                  onBlur={() => {
                    if (!(Number(durationText) > 0)) setDurationText(String(outline.duration?.value ?? ""));
                  }}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="create-course-duration-unit">
                  Unit
                </label>
                <select
                  id="create-course-duration-unit"
                  className="field-input"
                  value={outline.duration?.unit ?? "minutes"}
                  onChange={(e) => patch({ duration: { value: Number(durationText) > 0 ? Number(durationText) : (outline.duration?.value ?? 1), unit: e.target.value as DurationUnit } })}
                >
                  {Object.entries(DURATION_UNIT_LABEL).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </div>
      </fieldset>
    </div>
  );
}

/** Course Objectives tab — what learners will be able to do, and any prerequisites. */
export function ObjectivesSection({ editor, locked }: { editor: OutlineEditor; locked: boolean }) {
  const { outline, patch } = editor;
  return (
    <div className="mx-auto max-w-3xl pb-28">
      <fieldset disabled={locked} className="m-0 min-w-0 border-0 p-0">
        <div className="flex flex-col gap-6 rounded-lg border border-border bg-white p-6 sm:p-8">
          <div>
            <h2 className="text-lg font-semibold text-primary">Course objectives</h2>
            <p className="mt-1 text-sm text-muted">What learners should be able to do after the course, and what they need beforehand.</p>
          </div>
          <StringList label="What learners will be able to do" values={outline.learningObjectives} onChange={(learningObjectives) => patch({ learningObjectives })} addLabel="Add objective" />
          <StringList label="Requirements" values={outline.requirements} onChange={(requirements) => patch({ requirements })} addLabel="Add requirement" />
        </div>
      </fieldset>
    </div>
  );
}

function StringList({ label, values, onChange, addLabel }: { label: string; values: string[]; onChange: (values: string[]) => void; addLabel: string }) {
  return (
    <div>
      <p className="field-label">{label}</p>
      <div className="flex flex-col gap-2">
        {values.map((value, index) => (
          <div key={index} className="flex items-center gap-2">
            <input aria-label={`${label} ${index + 1}`} className="field-input" value={value} onChange={(e) => onChange(values.map((v, i) => (i === index ? e.target.value : v)))} />
            <button type="button" aria-label={`Remove ${label} ${index + 1}`} className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 hover:text-red-600" onClick={() => onChange(values.filter((_, i) => i !== index))}>
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
        <button type="button" className="flex w-fit cursor-pointer items-center gap-1 text-sm font-medium text-cta hover:underline" onClick={() => onChange([...values, ""])}>
          <Plus className="h-3.5 w-3.5" />
          {addLabel}
        </button>
      </div>
    </div>
  );
}
