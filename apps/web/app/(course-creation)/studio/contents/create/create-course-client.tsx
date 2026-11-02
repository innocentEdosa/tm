"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, ChevronLeft, Eye, Image as ImageIcon, Plus } from "lucide-react";
import { Badge, Button, Input, RepeatableFieldList } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { CourseEditorApiProvider, useCourseEditorApi } from "@/lib/course-editor-context";
import { tenantCourseEditorApi } from "@/lib/course-editor-adapter";
import type { CourseStatus, DeliveryMode, DurationUnit, TenantFile } from "@/lib/course-api-types";
import { IMAGE_CONTENT_TYPES } from "@/lib/file-format";
import { fetchCourseSourceContext, buildCourseDescriptionHtml, type CourseSource } from "@/lib/course-source-context";
import CategoryCombobox from "@/app/(dashboard-shell)/studio/contents/category-combobox";
import SettingsTab from "@/app/(dashboard-shell)/studio/contents/[courseId]/settings-tab";
import ExistingFilePicker from "@/app/(dashboard-shell)/studio/contents/[courseId]/existing-file-picker";

// Tiptap/ProseMirror is one of the heaviest deps in @tm/ui — code-split it, same rationale as
// course-details-panel.tsx's own dynamic import.
const RichTextEditor = dynamic(() => import("@tm/ui").then((mod) => mod.RichTextEditor), {
  ssr: false,
  loading: () => <div className="h-[160px] animate-pulse rounded-lg border border-border bg-slate-50" />,
});

// Drag-and-drop (@dnd-kit/*) is only needed once the Curriculum step is reached — code-split it out
// of this page's initial bundle, same rationale as course-editor-client.tsx's own dynamic import of
// the exact same component.
const CurriculumShell = dynamic(() => import("@/app/(dashboard-shell)/studio/contents/[courseId]/curriculum-shell"), {
  ssr: false,
  loading: () => <div className="h-8 w-8 animate-spin rounded-full border-4 border-solid border-slate-300 border-t-transparent" />,
});

const DELIVERY_MODE_LABEL: Record<DeliveryMode, string> = {
  in_person: "In person",
  virtual: "Virtual",
  self_paced: "Self-paced",
  blended: "Blended",
};

const DURATION_UNIT_LABEL: Record<DurationUnit, string> = {
  minutes: "Minutes",
  hours: "Hours",
  days: "Days",
};

const STATUS_BADGE_VARIANT: Record<CourseStatus, "success" | "warning" | "neutral"> = {
  active: "success",
  draft: "warning",
  archived: "neutral",
};
const STATUS_LABEL: Record<CourseStatus, string> = { active: "Published", draft: "Draft", archived: "Archived" };

// Purely a starting suggestion for a blank course — neither list is required, and every row
// (including these initial ones) can be removed. Mirrors course-objectives-panel.tsx's own seeding.
const INITIAL_OBJECTIVE_SLOTS = 3;
function seedObjectives(values: string[]): string[] {
  return values.length >= INITIAL_OBJECTIVE_SLOTS ? values : [...values, ...Array(INITIAL_OBJECTIVE_SLOTS - values.length).fill("")];
}
function seedRequirements(values: string[]): string[] {
  return values.length > 0 ? values : [""];
}

/** Mirrors the sections a course already goes through in the existing tabbed editor
 * (`course-editor-client.tsx`'s Information/Curriculum/Settings top tabs, with Information's own
 * "Course Details"/"Course Objectives" sub-tabs split out) — every step here reuses that same
 * editor's own components (`CurriculumShell`, `SettingsTab`) once the draft course exists, so this
 * wizard is a genuinely complete creation flow, not a preview of one. Performance (learners/reviews)
 * lives at its own route (`[courseId]/performance`, reached from the course list) — it's a
 * monitoring view of a course that already exists, not a step in setting one up. */
const STEPS: { id: string; label: string }[] = [
  { id: "overview", label: "Course Overview" },
  { id: "objectives", label: "Course Objectives" },
  { id: "curriculum", label: "Curriculum" },
  { id: "settings", label: "Settings" },
];

type AutoSaveStatus = "idle" | "saving" | "saved";

// Deliberately much longer than the 600ms lesson-form autosave (use-autosave-content-item.tsx) —
// this wizard has no per-field submit button and no urgency to persist a half-typed title/description
// instantly, so a longer pause avoids a PATCH on nearly every keystroke pause while still saving well
// before the admin would ever lose meaningful work (Continue also flushes this immediately, so
// clicking through the wizard is never blocked by it).
const AUTOSAVE_DELAY_MS = 5_000;

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-white p-5">
      <p className="mb-4 text-sm font-semibold text-primary">{title}</p>
      {children}
    </div>
  );
}

/**
 * The "Course thumbnail" uploader — the course image uploads immediately on selection (creating the
 * draft course first if one doesn't exist yet), same "no separate save step" behavior as the old
 * tabbed editor's `course-image-field.tsx`, rather than staging a file locally until some later
 * explicit save. Upload mechanism, drag/drop handling, and validation are unchanged from before — only
 * presentation changed: an inline strip of recent tenant image files (reusing the exact same
 * `fetchTenantFiles`/`onReuse` plumbing `ExistingFilePicker`'s own drawer already uses) now sits below
 * the dropzone for a one-click reuse, with a trailing "+" tile opening that same drawer for the full,
 * searchable/paginated list — no second upload system, no new fetch.
 */
function MediaPanel({
  imageUrl,
  uploading,
  error,
  onUpload,
  onReuse,
  supportsFileManager,
}: {
  imageUrl: string | null;
  uploading: boolean;
  error: string | null;
  onUpload: (file: File | undefined) => void;
  onReuse: (file: TenantFile) => Promise<void>;
  supportsFileManager: boolean;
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
    enabled: supportsFileManager,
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

  return (
    <div>
      <p className="mb-3 text-sm font-semibold text-primary">Course thumbnail</p>
      {error && <p className="banner-error mb-2">{error}</p>}
      <input
        id="create-course-media-input"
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
        <div className="group relative aspect-video w-full overflow-hidden rounded-xl border border-border bg-slate-50">
          <Image src={imageUrl} alt="" fill sizes="320px" className="object-cover" />
          <label
            htmlFor="create-course-media-input"
            className={`absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-primary/0 text-center opacity-0 transition-opacity group-hover:bg-primary/50 group-hover:opacity-100 ${
              uploading ? "cursor-not-allowed" : "cursor-pointer"
            }`}
          >
            <span className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-primary shadow-card-sm">{uploading ? "Uploading…" : "Change image"}</span>
          </label>
        </div>
      ) : (
        <label
          htmlFor="create-course-media-input"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (!uploading) onUpload(e.dataTransfer.files?.[0]);
          }}
          className={`flex w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-border bg-slate-50 px-6 py-10 text-center transition-colors ${
            uploading ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:border-cta/40 hover:bg-cta/5"
          }`}
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-secondary shadow-card-sm">
            <ImageIcon className="h-4.5 w-4.5" />
          </span>
          <div>
            <p className="text-sm font-semibold text-primary">{uploading ? "Uploading…" : "Upload course image"}</p>
            {!uploading && <p className="mt-0.5 text-xs text-muted">Drag &amp; drop or click to browse</p>}
          </div>
          <p className="text-xs text-disabled">JPG, PNG, GIF or WebP · 5MB max</p>
        </label>
      )}

      {supportsFileManager && recentImages.length > 0 && (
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
      {supportsFileManager && recentImages.length === 0 && (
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
      />
    </div>
  );
}

function CreateCourseInner({ existingCourseId, source }: { existingCourseId?: string; source?: CourseSource }) {
  const router = useRouter();
  const subdomain = useSubdomain();
  const queryClient = useQueryClient();
  const api = useCourseEditorApi();

  const [currentStep, setCurrentStep] = useState(0);
  // Set immediately when editing an existing course; otherwise set the first time any autosave (or
  // the image upload) actually creates the draft — Curriculum and Settings (both reused from the
  // existing tabbed editor) need a real id to fetch/mutate against.
  const [courseId, setCourseId] = useState<string | null>(existingCourseId ?? null);
  // Debounced autosave callbacks close over whatever `courseId` was at the time they were scheduled,
  // which lags a render behind a just-created draft — this ref is always current, so a save that
  // creates the draft and a later one that updates it never race on a stale `null`.
  const courseIdRef = useRef<string | null>(existingCourseId ?? null);
  function setCourseIdEverywhere(id: string) {
    courseIdRef.current = id;
    setCourseId(id);
  }

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [categoryName, setCategoryName] = useState("");
  const [subcategory, setSubcategory] = useState("");
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>("self_paced");
  const [durationValue, setDurationValue] = useState("1");
  const [durationUnit, setDurationUnit] = useState<DurationUnit>("hours");

  const [imageUploading, setImageUploading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [localImagePreview, setLocalImagePreview] = useState<string | null>(null);

  // "Course Objectives" step — Learning Objectives and Requirements/resources, same two lists as
  // course-objectives-panel.tsx's own "Course Objectives" tab (the only "resources" concept that
  // exists for a course today — lesson-level file/link attachments are a separate, per-lesson thing,
  // only reachable once a lesson exists in the Curriculum step).
  const [objectives, setObjectives] = useState<string[]>(Array(INITIAL_OBJECTIVE_SLOTS).fill(""));
  const [requirements, setRequirements] = useState<string[]>([""]);

  const [submitting, setSubmitting] = useState(false);
  const [autosaveStatus, setAutosaveStatus] = useState<AutoSaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const overviewSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const objectivesSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The single source of truth for the header (title, status) once a real course exists — also
  // seeds every field below when opening this wizard on an *existing* course (editing), so "on edit"
  // lands on the same fullscreen flow pre-filled with real data instead of a blank one.
  const courseQuery = useQuery({
    queryKey: ["course", courseId, api.cacheScope],
    queryFn: () => api.fetchCourse(courseId!),
    enabled: !!courseId,
  });
  const course = courseQuery.data;

  const lastStep = STEPS.length - 1;

  // "Create course" from an approved Training Request / TNA response: pre-fill the new course's title and
  // description from it. The description editor is uncontrolled (`defaultValue`), so bumping
  // `prefillVersion` remounts it with the fetched text. Nothing is saved until the admin picks a
  // category, same as any other new course.
  const [prefillVersion, setPrefillVersion] = useState(0);
  const [prefillError, setPrefillError] = useState<string | null>(null);
  useEffect(() => {
    if (!source || existingCourseId) return;
    let cancelled = false;
    fetchCourseSourceContext(subdomain, source)
      .then((ctx) => {
        if (cancelled) return;
        setTitle(ctx.title);
        setDescription(buildCourseDescriptionHtml(ctx));
        setPrefillVersion((v) => v + 1);
      })
      .catch((err: Error) => {
        if (!cancelled) setPrefillError(`Couldn't load the source to pre-fill this course: ${err.message}`);
      });
    return () => {
      cancelled = true;
    };
  // `source` is a fresh object each render; its identity fields are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(source), existingCourseId, subdomain]);

  useEffect(() => {
    if (!course) return;
    setTitle(course.title);
    setDescription(course.description ?? "");
    setCategoryName(course.category?.name ?? "");
    setSubcategory(course.subcategory ?? "");
    setDeliveryMode(course.deliveryMode);
    setDurationValue(String(course.duration.value));
    setDurationUnit(course.duration.unit);
    setObjectives(seedObjectives(course.learningObjectives));
    setRequirements(seedRequirements(course.requirements));
    // Only re-sync when the course id itself first resolves — not after every later refetch, which
    // would otherwise clobber whatever the admin is mid-typing. Matches course-details-panel.tsx's
    // own rationale for the identical guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [course?.id]);

  /**
   * Debounced create-then-update autosave for "Course Overview" — mirrors
   * `content-item-forms/use-autosave-content-item.tsx`'s own create-then-update pattern (create the
   * draft on the first save that satisfies validation, PATCH from then on), just with a much longer
   * `AUTOSAVE_DELAY_MS` pause since there's no per-field submit button here. Silently skips while
   * title/category aren't filled in yet, exactly like that hook does for its own required fields — no
   * validation error shown on every keystroke.
   */
  function scheduleOverviewSave(next: {
    title: string;
    description: string;
    categoryName: string;
    subcategory: string;
    deliveryMode: DeliveryMode;
    durationValue: string;
    durationUnit: DurationUnit;
  }) {
    if (!next.title.trim() || !next.categoryName.trim()) return;
    if (overviewSaveTimeoutRef.current) clearTimeout(overviewSaveTimeoutRef.current);
    setAutosaveStatus("saving");
    overviewSaveTimeoutRef.current = setTimeout(async () => {
      try {
        let id = courseIdRef.current;
        if (!id) {
          const created = await api.createDraftCourse({ title: next.title.trim() });
          id = created.id;
          setCourseIdEverywhere(id);
        }
        await api.updateCourseDetails(id, {
          title: next.title.trim(),
          description: next.description,
          category: next.categoryName,
          ...(api.supportsSubcategory ? { subcategory: next.subcategory } : {}),
          deliveryMode: next.deliveryMode,
          duration: { value: Number(next.durationValue) || 0, unit: next.durationUnit },
        });
        queryClient.invalidateQueries({ queryKey: ["course", id, api.cacheScope] });
        setAutosaveStatus("saved");
      } catch (err) {
        setError((err as Error).message);
        setAutosaveStatus("idle");
      }
    }, AUTOSAVE_DELAY_MS);
  }

  /** Same debounced pattern for "Course Objectives" — only meaningful once a course already exists
   * (created by the Overview step's own autosave above, or already real when editing), so this
   * silently no-ops until then rather than trying to create a title-less draft from here too. */
  function scheduleObjectivesSave(nextObjectives: string[], nextRequirements: string[]) {
    if (!courseIdRef.current) return;
    if (objectivesSaveTimeoutRef.current) clearTimeout(objectivesSaveTimeoutRef.current);
    setAutosaveStatus("saving");
    objectivesSaveTimeoutRef.current = setTimeout(async () => {
      try {
        await api.updateObjectives(courseIdRef.current!, { learningObjectives: nextObjectives, requirements: nextRequirements });
        setAutosaveStatus("saved");
      } catch (err) {
        setError((err as Error).message);
        setAutosaveStatus("idle");
      }
    }, AUTOSAVE_DELAY_MS);
  }

  // Shared by both the plain-upload and "choose from existing files" paths below — either one may
  // be the very first thing an admin does on a brand-new course, before any draft exists yet.
  async function ensureCourseId(): Promise<string> {
    let id = courseIdRef.current;
    if (!id) {
      const created = await api.createDraftCourse({ title: title.trim() || "Untitled course" });
      id = created.id;
      setCourseIdEverywhere(id);
    }
    return id;
  }

  async function handleImageFile(file: File | undefined) {
    if (!file || !api.uploadCourseImage) return;
    setImageError(null);
    setLocalImagePreview(URL.createObjectURL(file));
    setImageUploading(true);
    try {
      const id = await ensureCourseId();
      await api.uploadCourseImage(id, file);
      await queryClient.invalidateQueries({ queryKey: ["course", id, api.cacheScope] });
    } catch (err) {
      setImageError((err as Error).message);
    } finally {
      setImageUploading(false);
    }
  }

  async function handleReuseImage(file: TenantFile) {
    if (!api.reuseCourseImage) return;
    const id = await ensureCourseId();
    await api.reuseCourseImage(id, file.id);
    setLocalImagePreview(null);
    await queryClient.invalidateQueries({ queryKey: ["course", id, api.cacheScope] });
  }

  const canContinueOverview = title.trim().length > 0 && categoryName.trim().length > 0;
  const canContinue = !submitting && (currentStep === 0 ? canContinueOverview : true);
  const canPublish = !!courseId && !submitting;

  /**
   * Flushes whatever debounced autosave applies to the CURRENT step and awaits it directly, so
   * `handleContinue` can't lose the last few keystrokes to the `AUTOSAVE_DELAY_MS` wait before
   * advancing. Steps 2+ (Curriculum/Settings) have no debounce of their own to flush here — their
   * own reused components save immediately on every change via their own mutations.
   */
  async function saveCurrentStep() {
    if (currentStep === 0) {
      if (overviewSaveTimeoutRef.current) clearTimeout(overviewSaveTimeoutRef.current);
      let id = courseIdRef.current;
      if (!id) {
        const created = await api.createDraftCourse({ title: title.trim() });
        id = created.id;
        setCourseIdEverywhere(id);
      }
      await api.updateCourseDetails(id, {
        title: title.trim(),
        description,
        category: categoryName,
        ...(api.supportsSubcategory ? { subcategory } : {}),
        deliveryMode,
        duration: { value: Number(durationValue) || 0, unit: durationUnit },
      });
      await queryClient.invalidateQueries({ queryKey: ["course", id, api.cacheScope] });
      setAutosaveStatus("saved");
    } else if (currentStep === 1 && courseIdRef.current) {
      if (objectivesSaveTimeoutRef.current) clearTimeout(objectivesSaveTimeoutRef.current);
      await api.updateObjectives(courseIdRef.current, { learningObjectives: objectives, requirements });
      setAutosaveStatus("saved");
    }
  }

  // Every step already autosaves itself as the admin edits it (Overview/Objectives via the
  // schedule*Save functions above; Curriculum/Settings via their own reused components' own
  // mutations) — Continue mainly just advances, via the same flush `saveCurrentStep()` performs, so
  // the draft is guaranteed to exist before Curriculum/Settings unlock.
  async function handleContinue() {
    if (!canContinue) return;
    setSubmitting(true);
    setError(null);
    try {
      await saveCurrentStep();
      setCurrentStep((step) => step + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }


  // The last step: publishes the course (draft → active) and returns to the course list — publishing
  // is the natural end of this flow, so there's no reason to land back inside an editor (old or new)
  // afterward.
  async function handlePublish() {
    if (!courseId) return;
    setSubmitting(true);
    setError(null);
    try {
      await tenantFetch(`/courses/${courseId}`, { method: "PATCH", subdomain, body: { status: "active" } });
      router.push("/studio/contents");
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  // Editing an existing course reuses this exact same wizard (`[courseId]/edit/page.tsx`) — the
  // header must read "Edit course" there, never the generic "Create course" copy, even though the
  // course's own title (now form-only, never mirrored into the header per this redesign) is unknown
  // until `course` itself loads.
  const isEditing = !!existingCourseId;

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      <div className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        {/* Three-column grid, not `mx-auto max-w-6xl` — the outer two columns are equal flexible
            gutters (mirroring the footer's own edge-to-edge treatment: "Courses" pinned to the true
            left edge, Draft/Preview pinned to the true right edge), while the middle column is capped
            at the exact same 72rem (`max-w-6xl`) main uses below, so "Create course" and the step row's
            own `px-8` land on the identical x as "Course thumbnail" regardless of viewport width —
            `mx-auto` centering a fixed-width block inside "Courses ... Create course" siblings can't
            guarantee that the way two equal flexible gutters can. */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)] items-start">
          <div className="flex items-center py-4 pl-6">
            <button
              type="button"
              onClick={() => router.push("/studio/contents")}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary"
            >
              <ChevronLeft className="h-4 w-4" />
              Courses
            </button>
          </div>

          <div className="min-w-0 px-8">
            <div className="min-w-0 py-4">
              <h1 className="truncate text-xl font-bold text-primary">{isEditing ? "Edit course" : "Create course"}</h1>
              <p className="truncate text-sm text-muted">
                {isEditing ? "Update the basic information for your course." : "Set up the basic information for your course."}
              </p>
            </div>
            <div className="overflow-x-auto">
              <div className="flex min-w-max items-center">
                {STEPS.map((step, index) => {
                  // Curriculum/Settings reuse the real editor components, which need a courseId to
                  // fetch against — those two stay disabled until "Course Overview" has created the draft.
                  const locked = index >= 2 && !courseId;
                  const completed = index < currentStep;
                  const active = index === currentStep;
                  return (
                    <div key={step.id} className="flex items-center last:flex-none">
                      {/* `-mb-px border-b-2` is the classic tab-underline trick — the active step's own
                          bottom border lands exactly on top of this header's own `border-b` (set on the
                          outermost sticky div above), rather than floating as a separate bar above it. */}
                      <button
                        type="button"
                        aria-label={`Go to ${step.label}`}
                        aria-current={active}
                        disabled={locked}
                        onClick={() => setCurrentStep(index)}
                        title={locked ? "Finish Course Overview first" : step.label}
                        className={`-mb-px flex shrink-0 cursor-pointer items-center gap-2 border-b-2 pb-3 transition-opacity disabled:cursor-not-allowed disabled:opacity-60 ${
                          active ? "border-cta" : "border-transparent"
                        }`}
                      >
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                            completed || active ? "bg-cta text-white" : "border border-border bg-white text-muted"
                          }`}
                        >
                          {completed ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : index + 1}
                        </span>
                        <span className={`text-sm font-medium whitespace-nowrap ${active ? "text-primary" : completed ? "text-secondary" : "text-muted"}`}>
                          {step.label}
                        </span>
                      </button>
                      {index < STEPS.length - 1 && (
                        <span className={`mx-3 mb-3 h-px w-8 shrink-0 self-center sm:w-16 ${completed ? "bg-cta" : "bg-border"}`} aria-hidden="true" />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 py-4 pr-6">
            {course && <Badge variant={STATUS_BADGE_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>}
            {course && courseId && (
              <button
                type="button"
                onClick={() => router.push(`/studio/contents/${courseId}/preview`)}
                className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
              >
                <Eye className="h-4 w-4" />
                Preview
              </button>
            )}
          </div>
        </div>
      </div>

      <main className="mx-auto w-full max-w-6xl flex-1 px-8 pt-8 pb-28">
        {error && <p className="banner-error mb-6">{error}</p>}
        {prefillError && <p className="banner-error mb-6">{prefillError}</p>}

        {currentStep === 0 && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[300px_1fr] lg:items-start">
            {api.supportsCourseImage && (
              <MediaPanel
                imageUrl={localImagePreview ?? course?.courseImageUrl ?? null}
                uploading={imageUploading}
                error={imageError}
                onUpload={handleImageFile}
                onReuse={handleReuseImage}
                supportsFileManager={api.supportsFileManager}
              />
            )}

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
                  <Input
                    id="create-course-title"
                    placeholder="Write a title here"
                    value={title}
                    onChange={(e) => {
                      const value = e.target.value;
                      setTitle(value);
                      scheduleOverviewSave({ title: value, description, categoryName, subcategory, deliveryMode, durationValue, durationUnit });
                    }}
                    required
                  />
                </div>

                <div>
                  <label className="field-label" htmlFor="create-course-description">
                    Full description
                  </label>
                  <p className="field-hint mt-0">Give learners a clear overview of what they&apos;ll learn, who the course is for, and what they should expect.</p>
                  <RichTextEditor
                    key={`${courseId ?? "new"}-${prefillVersion}`}
                    id="create-course-description"
                    defaultValue={description}
                    onChange={(html) => {
                      setDescription(html);
                      scheduleOverviewSave({ title, description: html, categoryName, subcategory, deliveryMode, durationValue, durationUnit });
                    }}
                    placeholder="Write description here"
                  />
                </div>
              </div>

              <div className="my-8 border-t border-border" aria-hidden="true" />

              <div className="mb-6">
                <h2 className="text-lg font-semibold text-primary">Course information</h2>
                <p className="mt-1 text-sm text-muted">Categorise your course and set how it will be delivered.</p>
              </div>

              <div className="flex flex-col gap-6">
                {api.supportsCategoryList ? (
                  <div>
                    <CategoryCombobox
                      value={categoryName}
                      onChange={(value) => {
                        setCategoryName(value);
                        scheduleOverviewSave({ title, description, categoryName: value, subcategory, deliveryMode, durationValue, durationUnit });
                      }}
                      id="create-course-category"
                    />
                    <p className="field-hint">Choose the category that best describes this course.</p>
                  </div>
                ) : (
                  <div>
                    <label className="field-label" htmlFor="create-course-category">
                      Category <span className="text-red-600">*</span>
                    </label>
                    <input
                      id="create-course-category"
                      className="field-input"
                      placeholder="e.g. Compliance, Leadership, Technical"
                      value={categoryName}
                      onChange={(e) => {
                        const value = e.target.value;
                        setCategoryName(value);
                        scheduleOverviewSave({ title, description, categoryName: value, subcategory, deliveryMode, durationValue, durationUnit });
                      }}
                      required
                    />
                    <p className="field-hint">Choose the category that best describes this course.</p>
                  </div>
                )}

                {api.supportsSubcategory && (
                  <div>
                    <label className="field-label" htmlFor="create-course-subcategory">
                      Subcategory
                    </label>
                    <input
                      id="create-course-subcategory"
                      className="field-input"
                      placeholder="e.g. Workplace Safety"
                      value={subcategory}
                      onChange={(e) => {
                        const value = e.target.value;
                        setSubcategory(value);
                        scheduleOverviewSave({ title, description, categoryName, subcategory: value, deliveryMode, durationValue, durationUnit });
                      }}
                    />
                    <p className="field-hint">Choose a subcategory to help learners find this course.</p>
                  </div>
                )}

                <div>
                  <label className="field-label" htmlFor="create-course-delivery-mode">
                    Delivery mode
                  </label>
                  <select
                    id="create-course-delivery-mode"
                    className="field-input"
                    value={deliveryMode}
                    onChange={(e) => {
                      const value = e.target.value as DeliveryMode;
                      setDeliveryMode(value);
                      scheduleOverviewSave({ title, description, categoryName, subcategory, deliveryMode: value, durationValue, durationUnit });
                    }}
                  >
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
                      value={durationValue}
                      onChange={(e) => {
                        const value = e.target.value;
                        setDurationValue(value);
                        scheduleOverviewSave({ title, description, categoryName, subcategory, deliveryMode, durationValue: value, durationUnit });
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
                      value={durationUnit}
                      onChange={(e) => {
                        const value = e.target.value as DurationUnit;
                        setDurationUnit(value);
                        scheduleOverviewSave({ title, description, categoryName, subcategory, deliveryMode, durationValue, durationUnit: value });
                      }}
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
          </div>
        )}

        {currentStep === 1 && (
          <div className="mx-auto flex max-w-3xl flex-col gap-8">
            <Panel title="Learning Objectives">
              <p className="mb-4 text-sm text-muted">
                Add the learning objectives or outcomes that learners can anticipate achieving upon finishing the course.
              </p>
              <RepeatableFieldList
                items={objectives}
                onChange={(next) => {
                  setObjectives(next);
                  scheduleObjectivesSave(next, requirements);
                }}
                itemPlaceholder={(i) => `Objective ${i + 1}`}
                addLabel="Add Objective"
              />
            </Panel>

            <Panel title="Requirements & Resources">
              <p className="mb-4 text-sm text-muted">
                List the necessary prerequisites, tools, or resources learners need before taking your course.
              </p>
              <RepeatableFieldList
                items={requirements}
                onChange={(next) => {
                  setRequirements(next);
                  scheduleObjectivesSave(objectives, next);
                }}
                itemPlaceholder={(i) => `Requirement/resource ${i + 1}`}
                addLabel="Add Requirement"
              />
            </Panel>
          </div>
        )}

        {currentStep === 2 && courseId && <CurriculumShell courseId={courseId} readOnly={false} />}

        {currentStep === 3 && courseId && <SettingsTab courseId={courseId} readOnly={false} />}
      </main>

      {/* A full-width bar fixed to the viewport bottom — stays visible while scrolling regardless of
          how tall the current step's content is (unlike the old `sticky` floating card, which only
          ever reached the bottom on short steps). `main`'s own `pb-28` above keeps the last field of
          every step clear of this bar's height. Only steps 0/1 have a debounced autosave worth an
          explicit "Save" affordance (see `saveCurrentStep`'s own doc comment) — Curriculum/Settings
          already save every change instantly via their own reused components. */}
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-white">
        <div className="flex w-full items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-2 text-sm text-secondary">
            {autosaveStatus === "saving" ? (
              <>
                <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />
                <span>Saving…</span>
              </>
            ) : (
              courseId && (
                <>
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-green-600 text-white">
                    <Check className="h-2.5 w-2.5" strokeWidth={3} />
                  </span>
                  <span>Saved to draft</span>
                </>
              )
            )}
          </div>
          <div className="flex items-center gap-3">
            {currentStep > 0 && (
              <button
                type="button"
                onClick={() => setCurrentStep((step) => step - 1)}
                disabled={submitting}
                className="flex cursor-pointer items-center gap-1 px-2 text-sm font-medium text-secondary hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ChevronLeft className="h-4 w-4" />
                Back
              </button>
            )}
            {currentStep === lastStep ? (
              <Button size="sm" onClick={handlePublish} disabled={!canPublish} isLoading={submitting}>
                Publish Course
              </Button>
            ) : (
              <Button size="sm" onClick={handleContinue} disabled={!canContinue} isLoading={submitting}>
                Continue
                <ArrowRight className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </div>

    </div>
  );
}

/**
 * Fullscreen course editor — used both to create a brand-new course (`courseId` omitted) and, "on
 * edit", to reopen an existing one (`courseId` passed by `[courseId]/edit/page.tsx`) in the exact
 * same step-based flow instead of the old tabbed editor. The old tabbed editor
 * (`(dashboard-shell)/studio/contents/[courseId]/*`) is intentionally left in place, unchanged.
 */
export default function CreateCourseClient({ subdomain, courseId, source }: { subdomain: string; courseId?: string; source?: CourseSource }) {
  const api = tenantCourseEditorApi(subdomain);
  return (
    <SubdomainProvider subdomain={subdomain}>
      <CourseEditorApiProvider api={api}>
        <CreateCourseInner existingCourseId={courseId} source={source} />
      </CourseEditorApiProvider>
    </SubdomainProvider>
  );
}
