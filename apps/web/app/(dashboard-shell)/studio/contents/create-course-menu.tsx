"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { FileText, Layers, ListChecks, Plus, Route, Sparkles, UploadCloud } from "lucide-react";
import { Button, ContentTypeCard, Input, Modal } from "@tm/ui";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import { uploadFileToPresignedUrl } from "@/lib/course-editor-adapter";
import { useOptionalSubdomain } from "@/lib/subdomain-context";
import { generateCourseFromAi } from "@/lib/ai-course-generation";
import { fetchVideoGenerationConfigured } from "@/lib/ai-video-generation";
import { AiCourseWizardModal } from "./ai-course-wizard-modal";
import { useAiCourseWizardState } from "./ai-course-wizard-state";
import { buildPromptFromAnswers } from "./ai-course-wizard-prompt";
import { canGenerate } from "./ai-course-wizard-types";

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
 * `content-item-type-picker.tsx`'s own AI option). "Generate with AI" opens straight into the
 * `AiCourseWizardModal` (`ai-course-wizard-modal.tsx`) — a 3-step guided questionnaire (Essentials /
 * Experience Design / Advanced Controls) plus an optional supporting-document upload. Its answers are
 * flattened into a plain-text prompt (`buildPromptFromAnswers`) for the existing prompt-only backend
 * until a follow-up task teaches it to accept the structured answers directly.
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
  // Optional, not `useSubdomain()` — this component is also rendered on the platform
  // course-marketplace page, which has no `SubdomainProvider` at all (no tenant subdomain concept
  // there). Only ever actually read when `api.supportsAiGeneration` is true, which is tenant-only.
  const subdomain = useOptionalSubdomain();
  const [typeModalOpen, setTypeModalOpen] = useState(false);
  const [selectedType, setSelectedType] = useState<ContentType | null>(null);
  const [courseMethodModalOpen, setCourseMethodModalOpen] = useState(false);
  const [selectedCourseMethod, setSelectedCourseMethod] = useState<CourseMethod | null>(null);
  const [comingSoonType, setComingSoonType] = useState<ContentType | null>(null);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  // Deliberately lives in the parent, not inside `AiCourseWizardModal` — `Modal` unmounts its
  // children whenever `open` is false, so anything that must survive "admin closes the wizard mid-fill
  // or mid-generation" has to live one level up. See `ai-course-wizard-state.ts` for the full rationale.
  const aiWizard = useAiCourseWizardState();
  const [scormModalOpen, setScormModalOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // AI Video-Lesson Generation — whether "Video-based course" should be offered as a real option in
  // the wizard, per this feature's own "hide, don't silently substitute" requirement (unlike
  // AI_PROVIDER_API_KEY for text generation, which is never checked client-side and just fails at
  // submit time instead). Defaults to hidden until the check resolves, not shown-then-yanked.
  const [videoConfigured, setVideoConfigured] = useState(false);

  useEffect(() => {
    if (!subdomain || !api.supportsAiGeneration) return;
    let cancelled = false;
    fetchVideoGenerationConfigured(subdomain)
      .then((configured) => {
        if (!cancelled) setVideoConfigured(configured);
      })
      .catch(() => {
        if (!cancelled) setVideoConfigured(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subdomain, api.supportsAiGeneration]);

  // Guards the async generation handler's own `setState` calls against firing after this component
  // has unmounted (e.g. the admin navigates fully away from the courses list mid-generation) — the
  // request itself is intentionally never aborted (this feature's own choice: a generation already
  // in flight finishes and still creates the draft course even if its own UI is gone by then).
  const isMountedRef = useRef(true);
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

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
      setAiModalOpen(true);
    } else if (method === "manual") {
      if (manualCreateHref) {
        router.push(manualCreateHref);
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
      router.push(`${editorBasePath}/${course.id}`);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function handleGenerateCourse() {
    if (aiWizard.generating) return; // guards against a duplicate submission from a double click
    if (!canGenerate(aiWizard.answers)) {
      aiWizard.setGenerateError("Fill in the required Essentials and Experience Design fields before generating.");
      return;
    }
    if (!subdomain) return; // unreachable — the entry point is hidden whenever supportsAiGeneration is false

    aiWizard.setGenerateError(null);
    aiWizard.setGenerating(true);
    try {
      const prompt = buildPromptFromAnswers(aiWizard.answers);
      const videoMode = videoConfigured && aiWizard.answers.format === "Video-based course";
      const interactiveMode = aiWizard.answers.format === "Interactive course";
      const scenarioMode = aiWizard.answers.format === "Scenario-based course";
      const { courseId } = await generateCourseFromAi({ subdomain, prompt, documentFile: aiWizard.documentFile, videoMode, interactiveMode, scenarioMode });
      if (!isMountedRef.current) return;
      aiWizard.reset();
      setAiModalOpen(false);
      router.push(`${editorBasePath}/${courseId}/edit`);
    } catch (err) {
      if (!isMountedRef.current) return;
      aiWizard.setGenerateError((err as Error).message);
    } finally {
      if (isMountedRef.current) aiWizard.setGenerating(false);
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

      <AiCourseWizardModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        onBack={() => {
          setAiModalOpen(false);
          setCourseMethodModalOpen(true);
        }}
        wizard={aiWizard}
        onGenerate={handleGenerateCourse}
        videoConfigured={videoConfigured}
      />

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
      router.push(`${editorBasePath}/${course.id}`);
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
