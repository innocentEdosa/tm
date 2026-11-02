"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, Sparkles } from "lucide-react";
import { Modal, ContentTypeCard } from "@tm/ui";
import { capitalizeFirst } from "@/lib/capitalize-first";
import { fetchVideoGenerationConfigured } from "@/lib/ai-video-generation";
import { generateCourseFromAi } from "@/lib/ai-course-generation";
import { fetchCourseSourceContext, buildAiWizardAnswers, courseSourceToQuery, type CourseSource } from "@/lib/course-source-context";
import { AiCourseWizardModal } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-modal";
import { useAiCourseWizardState } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-state";
import { buildPromptFromAnswers } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-prompt";
import { canGenerate } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-types";

/**
 * "Create course" from an approved Training Request or TNA response: a method picker (create manually
 * / generate with AI), then either the create-course page or the AI wizard — both pre-filled from
 * `source` (see `lib/course-source-context.ts`). Open whenever `source` is non-null; `onClose` fires
 * when the admin dismisses it or leaves for the editor.
 *
 * The wizard's state lives here, not inside the modal, because `Modal` unmounts its children when
 * closed — same reasoning as `CreateCourseMenu` (see ai-course-wizard-state.ts).
 */
export default function CreateCourseFromSource({
  subdomain,
  source,
  sourceTitle,
  onClose,
}: {
  subdomain: string;
  source: CourseSource | null;
  sourceTitle: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const aiWizard = useAiCourseWizardState();
  const [aiOpen, setAiOpen] = useState(false);
  const [loadingAi, setLoadingAi] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [videoConfigured, setVideoConfigured] = useState(false);

  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    fetchVideoGenerationConfigured(subdomain)
      .then((configured) => !cancelled && setVideoConfigured(configured))
      .catch(() => !cancelled && setVideoConfigured(false));
    return () => {
      cancelled = true;
    };
  }, [source, subdomain]);

  function close() {
    setAiOpen(false);
    setError(null);
    onClose();
  }

  function chooseManual() {
    if (!source) return;
    router.push(`/studio/contents/create?${courseSourceToQuery(source)}`);
    close();
  }

  async function chooseAi() {
    if (!source) return;
    setError(null);
    setLoadingAi(true);
    try {
      const ctx = await fetchCourseSourceContext(subdomain, source);
      aiWizard.reset();
      aiWizard.updateAnswers(buildAiWizardAnswers(ctx));
      setAiOpen(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingAi(false);
    }
  }

  async function handleGenerate() {
    if (aiWizard.generating) return;
    if (!canGenerate(aiWizard.answers)) {
      aiWizard.setGenerateError("Fill in the required Essentials and Experience Design fields before generating.");
      return;
    }
    aiWizard.setGenerateError(null);
    aiWizard.setGenerating(true);
    try {
      const format = aiWizard.answers.format;
      const { courseId } = await generateCourseFromAi({
        subdomain,
        prompt: buildPromptFromAnswers(aiWizard.answers),
        documentFile: aiWizard.documentFile,
        videoMode: videoConfigured && format === "Video-based course",
        interactiveMode: format === "Interactive course",
        scenarioMode: format === "Scenario-based course",
      });
      aiWizard.reset();
      close();
      router.push(`/studio/contents/${courseId}/edit`);
    } catch (err) {
      aiWizard.setGenerateError((err as Error).message);
    } finally {
      aiWizard.setGenerating(false);
    }
  }

  return (
    <>
      <Modal open={!!source && !aiOpen} onClose={close} title={`Create a course from "${capitalizeFirst(sourceTitle)}"`} size="lg">
        <div className="flex flex-col gap-4">
          <p className="text-sm text-secondary">Either way, the course starts with the details from this item already filled in.</p>
          {error && <div className="banner-error">{error}</div>}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <ContentTypeCard
              icon={<FileText className="h-4 w-4" />}
              iconBg="bg-emerald-600"
              title="Create manually"
              description="Set up course details, then build your curriculum"
              selected={false}
              onClick={chooseManual}
            />
            <ContentTypeCard
              icon={<Sparkles className="h-4 w-4" />}
              iconBg="bg-fuchsia-600"
              title={loadingAi ? "Loading…" : "Generate with AI"}
              description="Create a course draft with the power of AI"
              selected={false}
              onClick={chooseAi}
            />
          </div>
        </div>
      </Modal>

      <AiCourseWizardModal
        open={!!source && aiOpen}
        onClose={close}
        onBack={() => setAiOpen(false)}
        wizard={aiWizard}
        onGenerate={handleGenerate}
        videoConfigured={videoConfigured}
      />
    </>
  );
}
