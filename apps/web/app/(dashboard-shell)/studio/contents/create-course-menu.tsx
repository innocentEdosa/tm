"use client";

import { useStudioMode } from "@/lib/studio-mode";
import { useState } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { FileText, Layers, ListChecks, Plus, Route, Sparkles, UploadCloud } from "lucide-react";
import { Button, ContentTypeCard, Input, Modal } from "@tm/ui";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import { uploadFileToPresignedUrl } from "@/lib/course-editor-adapter";

type ContentType = "course" | "quiz_assignment" | "learning_path";
type CourseMethod = "ai" | "manual" | "scorm";

const CONTENT_TYPES: { id: ContentType; icon: ReactNode; iconBg: string; title: string; description: string }[] = [
  {
    id: "course",
    icon: <Layers className="h-4 w-4" />,
    iconBg: "bg-indigo-600",
    title: "Course",
    description: "Create and publish educational content for learners.",
  },
  {
    id: "quiz_assignment",
    icon: <ListChecks className="h-4 w-4" />,
    iconBg: "bg-blue-600",
    title: "Quiz/Assignment",
    description: "Create an assessment or assignment for learners to complete.",
  },
  {
    id: "learning_path",
    icon: <Route className="h-4 w-4" />,
    iconBg: "bg-violet-600",
    title: "Learning path",
    description: "Create a structured and sequenced journey for learners to follow.",
  },
];

const CONTENT_TYPE_LABEL: Record<ContentType, string> = {
  course: "Course",
  quiz_assignment: "Quiz/Assignment",
  learning_path: "Learning path",
};

/**
 * The "Add Content" flow — a "Create new content" type picker (Course / Quiz-Assignment / Learning
 * path) shown first. Course opens a second step with the actual creation methods (Generate with AI /
 * Create manually / Upload a SCORM package, unchanged from before this picker existed). Standalone
 * Assessments — Quiz/Assignment now routes straight into the real standalone-assessment editor
 * (`/studio/assessment/new`, `api.supportsStandaloneAssessment`) instead of the "coming
 * soon" note it used to show; Learning path still has no backend concept, so it's the only one left
 * routing to that note — same convention as every other unbuilt entry point in this feature (e.g.
 * `content-item-type-picker.tsx`'s own AI option). "Generate with AI" navigates to the full-page
 * questionnaire (`create/ai`), which creates a saved draft and continues from there — outline review,
 * lesson review, then course creation — rather than generating anything in a modal.
 */
export default function CreateCourseMenu({
  editorBasePath = "/studio/contents",
  manualCreateHref,
}: {
  editorBasePath?: string;
  /** When set, "Create manually" navigates here (the fullscreen create-course page) instead of
   * immediately creating an "Untitled course" draft and jumping straight into the tabbed editor.
   * Left unset for platform course-marketplace authoring, which keeps the old inline quick-create
   * behavior for now. */
  manualCreateHref?: string;
}) {
  const router = useRouter();
  const api = useCourseEditorApi();
  const { mode, paths } = useStudioMode();
  const [typeModalOpen, setTypeModalOpen] = useState(false);
  const [selectedType, setSelectedType] = useState<ContentType | null>(null);
  const [courseMethodModalOpen, setCourseMethodModalOpen] = useState(false);
  const [selectedCourseMethod, setSelectedCourseMethod] = useState<CourseMethod | null>(null);
  const [comingSoonType, setComingSoonType] = useState<ContentType | null>(null);
  const [scormModalOpen, setScormModalOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  function openTypeModal() {
    setSelectedType(null);
    setTypeModalOpen(true);
  }

  // Selecting a card advances immediately — no separate "Continue" click needed.
  function selectType(type: ContentType) {
    setSelectedType(type);
    setTypeModalOpen(false);
    if (type === "course") {
      setSelectedCourseMethod(null);
      setCourseMethodModalOpen(true);
    } else if (type === "quiz_assignment" && api.supportsStandaloneAssessment) {
      // Standalone Assessments — the only one of the three non-"course" types with a real backend
      // concept behind it now; routes straight into the standalone assessment editor (`QuizForm`,
      // reused unchanged) rather than the "coming soon" note the other two still show.
      router.push("/studio/assessment/new");
    } else {
      setComingSoonType(type);
    }
  }

  function selectCourseMethod(method: CourseMethod) {
    setSelectedCourseMethod(method);
    setCourseMethodModalOpen(false);
    if (method === "ai") {
      router.push(paths.createAi);
    } else if (method === "manual") {
      if (manualCreateHref ?? (mode === "platform" ? paths.create : undefined)) {
        router.push((manualCreateHref ?? paths.create));
      } else {
        handleCreateManually();
      }
    } else {
      setScormModalOpen(true);
    }
  }

  async function handleCreateManually() {
    setCreateError(null);
    setCreating(true);
    try {
      const course = await api.createDraftCourse({ title: "Untitled course" });
      router.push(mode === "platform" ? paths.edit(course.id) : `${editorBasePath}/${course.id}`);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <>
      {createError && <p className="banner-error mb-2">{createError}</p>}
      <Button disabled={creating} onClick={openTypeModal}>
        <Plus className="h-4 w-4" />
        Add Content
      </Button>

      <Modal open={typeModalOpen} onClose={() => setTypeModalOpen(false)} title="Create new content" size="lg">
        <div className="flex min-h-[420px] flex-col">
          <div className="grid flex-1 grid-cols-1 content-start gap-4 sm:grid-cols-2">
            {CONTENT_TYPES.map((type) => (
              <ContentTypeCard
                key={type.id}
                icon={type.icon}
                iconBg={type.iconBg}
                title={type.title}
                description={type.description}
                selected={selectedType === type.id}
                onClick={() => selectType(type.id)}
              />
            ))}
          </div>
        </div>
      </Modal>

      <Modal
        open={courseMethodModalOpen}
        onClose={() => setCourseMethodModalOpen(false)}
        onBack={() => {
          setCourseMethodModalOpen(false);
          setTypeModalOpen(true);
        }}
        title="Create a course"
        size="lg"
      >
        <div className="flex min-h-[420px] flex-col">
          <div className="grid flex-1 grid-cols-1 content-start gap-4 sm:grid-cols-2">
            {api.supportsAiGeneration && (
              <ContentTypeCard
                icon={<Sparkles className="h-4 w-4" />}
                iconBg="bg-fuchsia-600"
                title="Generate with AI"
                description="Create a course draft with the power of AI"
                selected={selectedCourseMethod === "ai"}
                onClick={() => selectCourseMethod("ai")}
              />
            )}
            <ContentTypeCard
              icon={<FileText className="h-4 w-4" />}
              iconBg="bg-emerald-600"
              title="Create manually"
              description="Set up course details, then build your curriculum"
              selected={selectedCourseMethod === "manual"}
              onClick={() => selectCourseMethod("manual")}
            />
            {api.supportsScormImport && (
              <ContentTypeCard
                icon={<UploadCloud className="h-4 w-4" />}
                iconBg="bg-amber-600"
                title="Upload a SCORM package"
                description="Import a SCORM package as your starting content"
                selected={selectedCourseMethod === "scorm"}
                onClick={() => selectCourseMethod("scorm")}
              />
            )}
          </div>
        </div>
      </Modal>

      <Modal open={comingSoonType !== null} onClose={() => setComingSoonType(null)} title="Coming soon">
        <p className="text-sm text-secondary">
          {comingSoonType && CONTENT_TYPE_LABEL[comingSoonType]} isn&apos;t available yet. For now, use &ldquo;Course&rdquo; to get started.
        </p>
        <div className="mt-4 flex justify-end">
          <Button variant="secondary" onClick={() => setComingSoonType(null)}>
            Got it
          </Button>
        </div>
      </Modal>

      {api.supportsScormImport && (
        <ScormQuickCreateModal
          open={scormModalOpen}
          onClose={() => setScormModalOpen(false)}
          onBack={() => {
            setScormModalOpen(false);
            setCourseMethodModalOpen(true);
          }}
          editorBasePath={editorBasePath}
        />
      )}
    </>
  );
}

function ScormQuickCreateModal({
  open,
  onClose,
  onBack,
  editorBasePath,
}: {
  open: boolean;
  onClose: () => void;
  onBack: () => void;
  editorBasePath: string;
}) {
  const router = useRouter();
  const { mode, paths } = useStudioMode();
  const api = useCourseEditorApi();
  const [title, setTitle] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setTitle("");
    setFileName(null);
    setProgress(null);
    setError(null);
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!title.trim()) {
      setError("Title is required");
      return;
    }
    setError(null);
    setFileName(file.name);
    setProgress(0);

    if (!api.getScormUploadUrl || !api.importScormPackage) return;
    try {
      const course = await api.createDraftCourse({ title });
      const mod = await api.createModule(course.id, { title: "Imported content", description: "" });
      // The anchor content item's own payload.url is never used once a real SCORM package is
      // imported onto it (the import only cares about payload.sourceType === "scorm") — this is a
      // throwaway placeholder to satisfy the generic content-item route's payload validation, which
      // (unlike the SCORM-specific import path) always requires a non-blank url.
      const anchor = await api.createContentItem(
        { moduleId: mod.id },
        { type: "external_import", title: file.name.replace(/\.zip$/i, ""), payload: { url: "pending", sourceType: "scorm" } },
      );

      const upload = await api.getScormUploadUrl(anchor.id, file.size);
      await uploadFileToPresignedUrl(upload.uploadUrl, file, "application/zip", setProgress);
      await api.importScormPackage(anchor.id, upload.storageKey);

      reset();
      onClose();
      router.push(mode === "platform" ? paths.edit(course.id) : `${editorBasePath}/${course.id}`);
    } catch (err) {
      setError((err as Error).message);
      setProgress(null);
    }
  }

  const uploading = progress !== null && progress < 100;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (uploading) return;
        reset();
        onClose();
      }}
      onBack={() => {
        if (uploading) return;
        reset();
        onBack();
      }}
      title="Upload a SCORM package"
    >
      <div className="flex flex-col gap-3">
        {error && <p className="banner-error">{error}</p>}
        <Input label="Course title" value={title} onChange={(e) => setTitle(e.target.value)} disabled={uploading} required />
        <Input type="file" accept=".zip" onChange={handleFileChange} disabled={!title.trim() || uploading} />
        {fileName && progress !== null && (
          <div>
            <p className="text-sm text-muted">{progress < 100 ? `Uploading ${fileName}…` : `Imported ${fileName}`}</p>
            <div className="h-2 w-full overflow-hidden rounded bg-neutral-soft">
              <div className="h-full bg-accent" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}
        <div className="flex justify-end">
          <Button
            variant="secondary"
            onClick={() => {
              if (uploading) return;
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}
