"use client";

import { useStudioMode } from "@/lib/studio-mode";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Trash2 } from "lucide-react";
import { Button } from "@tm/ui";
import { createDraft, deleteDraft, fetchDraftStatus, listDrafts, type DraftListItem } from "@/lib/ai-course-drafts";
import { buildAiWizardAnswers, fetchCourseSourceContext, type CourseSource } from "@/lib/course-source-context";
import { WizardStepperHeader, type WizardStep } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-fields";
import { StepAdvancedControls, StepEssentials, StepExperienceDesign, AI_DOCUMENT_MAX_BYTES } from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-steps";
import {
  buildBriefFromAnswers,
  canGenerate,
  createDefaultAnswers,
  getEssentialsErrors,
  getExperienceDesignErrors,
  type AiCourseWizardAnswers,
  type EssentialsFieldErrors,
  type ExperienceDesignFieldErrors,
} from "@/app/(dashboard-shell)/studio/contents/ai-course-wizard-types";

const STEPS: WizardStep[] = [
  { key: "essentials", title: "Essentials" },
  { key: "experience", title: "Experience design" },
  { key: "advanced", title: "Advanced controls" },
];

const DRAFT_STATUS_LABEL: Record<string, string> = {
  outline_generating: "Writing outline…",
  outline_ready: "Outline ready to review",
  content_generating: "Writing lessons…",
  content_ready: "Lessons ready to review",
  creating: "Creating…",
  failed: "Needs attention",
};

export default function AiQuestionnaireClient({ subdomain, source }: { subdomain: string; source: CourseSource | null }) {
  const router = useRouter();
  const { paths } = useStudioMode();
  const queryClient = useQueryClient();
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState<AiCourseWizardAnswers>(createDefaultAnswers());
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentError, setDocumentError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<EssentialsFieldErrors & ExperienceDesignFieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceLoading, setSourceLoading] = useState(Boolean(source));

  const status = useQuery({ queryKey: ["ai-course-drafts", "status", subdomain], queryFn: () => fetchDraftStatus(subdomain), staleTime: 60_000 });
  const drafts = useQuery({ queryKey: ["ai-course-drafts", "list", subdomain], queryFn: () => listDrafts(subdomain) });
  const videoConfigured = status.data?.videoConfigured ?? false;

  // Pre-fill from an approved Training Request / TNA response, once.
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    fetchCourseSourceContext(subdomain, source)
      .then((ctx) => !cancelled && setAnswers((prev) => ({ ...prev, ...buildAiWizardAnswers(ctx) })))
      .catch((err: Error) => !cancelled && setError(`Couldn't load the source details: ${err.message}`))
      .finally(() => !cancelled && setSourceLoading(false));
    return () => {
      cancelled = true;
    };
  }, [source, subdomain]);

  function updateAnswers(patch: Partial<AiCourseWizardAnswers>) {
    setAnswers((prev) => ({ ...prev, ...patch }));
  }
  function clearFieldError(key: keyof (EssentialsFieldErrors & ExperienceDesignFieldErrors)) {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }
  function handleDocumentSelected(file: File | undefined) {
    if (!file) return;
    if (file.size > AI_DOCUMENT_MAX_BYTES) {
      setDocumentError("That file is too large — PDF, DOCX, or images up to 10MB.");
      return;
    }
    setDocumentError(null);
    setDocumentFile(file);
  }

  function next() {
    const errors = stepIndex === 0 ? getEssentialsErrors(answers) : stepIndex === 1 ? getExperienceDesignErrors(answers) : {};
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setStepIndex((i) => Math.min(i + 1, STEPS.length - 1));
  }

  async function submit() {
    if (submitting) return;
    if (!canGenerate(answers)) {
      setError("Fill in the required Essentials and Experience design fields first.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const { id } = await createDraft(subdomain, buildBriefFromAnswers(answers), documentFile);
      await queryClient.invalidateQueries({ queryKey: ["ai-course-drafts"] });
      router.push(paths.aiDraft(id));
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  async function discard(draft: DraftListItem) {
    await deleteDraft(subdomain, draft.id).catch(() => undefined);
    await queryClient.invalidateQueries({ queryKey: ["ai-course-drafts", "list", subdomain] });
  }

  const isLast = stepIndex === STEPS.length - 1;
  const openDrafts = drafts.data ?? [];

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      <div className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="grid grid-cols-1 items-start lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)]">
          <div className="flex items-center py-4 pl-6">
            <button
              type="button"
              onClick={() => (stepIndex > 0 ? setStepIndex(stepIndex - 1) : router.push(paths.list))}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary"
            >
              <ChevronLeft className="h-4 w-4" />
              {stepIndex > 0 ? "Back" : "Courses"}
            </button>
          </div>
          <div className="min-w-0 px-8 py-4">
            <h1 className="truncate text-xl font-bold text-primary">Generate course with AI</h1>
            <p className="truncate text-sm text-muted">Answer a few questions. You&apos;ll review and edit the outline before any lessons are written.</p>
          </div>
          <div />
        </div>
      </div>

      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-8 pt-8 pb-12">
        {openDrafts.length > 0 && stepIndex === 0 && (
          <section className="rounded-lg border border-border bg-white p-5">
            <p className="mb-3 text-sm font-semibold text-primary">Continue where you left off</p>
            <ul className="flex flex-col divide-y divide-border">
              {openDrafts.map((draft) => (
                <li key={draft.id} className="flex items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-primary">{draft.title}</p>
                    <p className="text-xs text-muted">
                      {DRAFT_STATUS_LABEL[draft.status] ?? draft.status} · Updated {new Date(draft.updatedAt).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button size="sm" variant="secondary" onClick={() => router.push(paths.aiDraft(draft.id))}>
                      Continue
                    </Button>
                    <button type="button" aria-label={`Discard ${draft.title}`} onClick={() => discard(draft)} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 hover:text-red-600">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="flex flex-col gap-6 rounded-lg border border-border bg-white p-6">
          <WizardStepperHeader steps={STEPS} currentIndex={stepIndex} />
          {error && <p className="banner-error">{error}</p>}
          {sourceLoading ? (
            <p className="text-sm text-muted">Loading details from the request…</p>
          ) : (
            <div className="flex flex-col gap-7">
              {stepIndex === 0 && (
                <StepEssentials
                  answers={answers}
                  updateAnswers={updateAnswers}
                  errors={fieldErrors}
                  clearFieldError={clearFieldError}
                  documentFile={documentFile}
                  documentError={documentError}
                  generating={submitting}
                  onDocumentSelected={handleDocumentSelected}
                  onRemoveDocument={() => {
                    setDocumentFile(null);
                    setDocumentError(null);
                  }}
                />
              )}
              {stepIndex === 1 && <StepExperienceDesign answers={answers} updateAnswers={updateAnswers} errors={fieldErrors} clearFieldError={clearFieldError} videoConfigured={videoConfigured} />}
              {stepIndex === 2 && <StepAdvancedControls answers={answers} updateAnswers={updateAnswers} />}
            </div>
          )}

          <div className="flex items-center justify-between gap-3">
            <Button type="button" variant="secondary" onClick={() => router.push(paths.list)} disabled={submitting}>
              Cancel
            </Button>
            {isLast ? (
              <Button type="button" onClick={submit} isLoading={submitting} disabled={submitting || sourceLoading}>
                Create outline
              </Button>
            ) : (
              <Button type="button" onClick={next} disabled={submitting || sourceLoading}>
                Next
              </Button>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
