"use client";

import { useState } from "react";
import { FileUp, Sparkles, X } from "lucide-react";
import { Button, Input, Modal } from "@tm/ui";
import { PillMultiSelect, PillSingleSelect, WizardStepperHeader, type WizardStep } from "./ai-course-wizard-fields";
import {
  AI_CREATIVITY_OPTIONS,
  ASSESSMENT_OPTIONS,
  ATTEMPTS_PRESETS,
  CERTIFICATION_OPTIONS,
  DENSITY_OPTIONS,
  DURATION_OPTIONS,
  type EssentialsFieldErrors,
  type ExperienceDesignFieldErrors,
  FEEDBACK_OPTIONS,
  FORMAT_OPTIONS,
  getEssentialsErrors,
  getExperienceDesignErrors,
  QUESTION_COUNT_PRESETS,
  QUESTION_TYPE_OPTIONS,
  TONE_OPTIONS,
} from "./ai-course-wizard-types";
import type { AiCourseWizardState } from "./ai-course-wizard-state";

const AI_DOCUMENT_ACCEPT = ".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp";
const AI_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

const STEPS: WizardStep[] = [
  { key: "essentials", title: "Essentials" },
  { key: "experience", title: "Experience Design" },
  { key: "advanced", title: "Advanced Controls" },
];

export function AiCourseWizardModal({
  open,
  onClose,
  onBack,
  wizard,
  onGenerate,
  videoConfigured,
}: {
  open: boolean;
  onClose: () => void;
  /** Returns to the "Create a course" method picker — only reachable from step 0; later steps go
   * back a step instead (see `handleHeaderBack`). */
  onBack: () => void;
  wizard: AiCourseWizardState;
  onGenerate: () => void | Promise<void>;
  /** Whether a video provider is configured server-side — gates "Video-based course" out of the
   * format pills entirely when false, per this feature's own "hide, don't silently substitute"
   * requirement (`create-course-menu.tsx`'s own `fetchVideoGenerationConfigured` check). */
  videoConfigured: boolean;
}) {
  // Per-field, not a single top-of-step banner — keyed by field name across both steps ("topic",
  // "duration", "format", etc.), so each field renders its own message right below it.
  const [fieldErrors, setFieldErrors] = useState<EssentialsFieldErrors & ExperienceDesignFieldErrors>({});
  const { stepIndex, setStepIndex, answers, updateAnswers, documentFile, setDocumentFile, documentError, setDocumentError, generating, generateError } =
    wizard;

  function clearFieldError(key: keyof (EssentialsFieldErrors & ExperienceDesignFieldErrors)) {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function handleHeaderBack() {
    if (stepIndex > 0) {
      setFieldErrors({});
      setStepIndex(stepIndex - 1);
    } else {
      onBack();
    }
  }

  function handleNext() {
    if (stepIndex === 0) {
      const errors = getEssentialsErrors(answers);
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        return;
      }
    }
    if (stepIndex === 1) {
      const errors = getExperienceDesignErrors(answers);
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        return;
      }
    }
    setFieldErrors({});
    setStepIndex(Math.min(stepIndex + 1, STEPS.length - 1));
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

  const isLastStep = stepIndex === STEPS.length - 1;

  return (
    <Modal
      open={open}
      onClose={onClose}
      onBack={handleHeaderBack}
      title="AI-Assisted Generation"
      titleIcon={
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-emerald-700">
          <Sparkles className="h-4 w-4" />
        </span>
      }
      size="lg"
      scrollableBody
      subHeader={<WizardStepperHeader steps={STEPS} currentIndex={stepIndex} />}
    >
      <div className="flex flex-col gap-5">
        {generateError && <p className="banner-error">{generateError}</p>}

        <div className="flex-1 flex flex-col gap-7">
          {stepIndex === 0 && (
            <StepEssentials
              answers={answers}
              updateAnswers={updateAnswers}
              errors={fieldErrors}
              clearFieldError={clearFieldError}
              documentFile={documentFile}
              documentError={documentError}
              generating={generating}
              onDocumentSelected={handleDocumentSelected}
              onRemoveDocument={() => {
                setDocumentFile(null);
                setDocumentError(null);
              }}
            />
          )}
          {stepIndex === 1 && (
            <StepExperienceDesign answers={answers} updateAnswers={updateAnswers} errors={fieldErrors} clearFieldError={clearFieldError} videoConfigured={videoConfigured} />
          )}
          {stepIndex === 2 && <StepAdvancedControls answers={answers} updateAnswers={updateAnswers} />}
        </div>

        {generating && (
          <div className="banner-info flex items-center gap-3">
            <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
            <p>
              <span className="font-semibold">Generating your course</span> — this can take a little while. Feel free to close this; we&apos;ll take you to
              it once it&apos;s ready.
            </p>
          </div>
        )}

        <div className="mt-1 flex items-center justify-between gap-3">
          {stepIndex > 0 ? (
            <Button type="button" variant="secondary" onClick={handleHeaderBack} disabled={generating}>
              Back
            </Button>
          ) : (
            <span />
          )}
          {isLastStep ? (
            <Button type="button" onClick={onGenerate} isLoading={generating} disabled={generating}>
              Generate course
            </Button>
          ) : (
            <Button type="button" onClick={handleNext} disabled={generating}>
              Next
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

interface StepProps {
  answers: AiCourseWizardState["answers"];
  updateAnswers: AiCourseWizardState["updateAnswers"];
}

function StepEssentials({
  answers,
  updateAnswers,
  errors,
  clearFieldError,
  documentFile,
  documentError,
  generating,
  onDocumentSelected,
  onRemoveDocument,
}: StepProps & {
  errors: EssentialsFieldErrors;
  clearFieldError: (key: keyof EssentialsFieldErrors) => void;
  documentFile: File | null;
  documentError: string | null;
  generating: boolean;
  onDocumentSelected: (file: File | undefined) => void;
  onRemoveDocument: () => void;
}) {
  return (
    <>
      <div>
        <label className="field-label" htmlFor="ai-wizard-topic">
          What is the course about?
        </label>
        <textarea
          id="ai-wizard-topic"
          className="field-input"
          rows={2}
          value={answers.topic}
          onChange={(e) => {
            updateAnswers({ topic: e.target.value });
            clearFieldError("topic");
          }}
          placeholder="e.g. Handling customer complaints in a retail setting"
          disabled={generating}
        />
        {errors.topic && <p className="field-error">{errors.topic}</p>}
      </div>

      <div>
        <label className="field-label" htmlFor="ai-wizard-audience">
          Who is it for?
        </label>
        <p className="field-hint">Specify job role/title, experience level, job grade/level, etc.</p>
        <textarea
          id="ai-wizard-audience"
          className="field-input"
          rows={2}
          value={answers.audience}
          onChange={(e) => {
            updateAnswers({ audience: e.target.value });
            clearFieldError("audience");
          }}
          placeholder="e.g. Newly hired retail associates, no prior experience"
          disabled={generating}
        />
        {errors.audience && <p className="field-error">{errors.audience}</p>}
      </div>

      <div>
        <label className="field-label" htmlFor="ai-wizard-objectives">
          What should learners be able to do after the course?
        </label>
        <p className="field-hint">Use key verbs to describe the objectives: Remember, Understand, Apply, Analyze, Evaluate, Create.</p>
        <textarea
          id="ai-wizard-objectives"
          className="field-input"
          rows={2}
          value={answers.objectives}
          onChange={(e) => {
            updateAnswers({ objectives: e.target.value });
            clearFieldError("objectives");
          }}
          placeholder="e.g. Apply the de-escalation framework to a live complaint call"
          disabled={generating}
        />
        {errors.objectives && <p className="field-error">{errors.objectives}</p>}
      </div>

      <PillSingleSelect
        label="How long should it be?"
        options={DURATION_OPTIONS}
        value={answers.duration}
        onChange={(duration) => {
          updateAnswers({ duration: duration as typeof answers.duration });
          clearFieldError("duration");
        }}
        error={errors.duration}
      />

      <div>
        <label className="field-label" htmlFor="ai-course-document">
          Source material
        </label>
        <p className="field-hint">
          Upload a document for the AI to draw from — a syllabus, policy, slide deck export, or reference material. PDF, DOCX, or images up to 10MB.
        </p>
        <input
          id="ai-course-document"
          type="file"
          accept={AI_DOCUMENT_ACCEPT}
          className="hidden"
          disabled={generating}
          onChange={(e) => {
            onDocumentSelected(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {documentError && <p className="field-error mb-1.5">{documentError}</p>}
        {documentFile ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-slate-50 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <FileUp className="h-4 w-4 shrink-0 text-secondary" />
              <span className="truncate text-sm text-primary">{documentFile.name}</span>
            </div>
            <button
              type="button"
              aria-label="Remove document"
              disabled={generating}
              onClick={onRemoveDocument}
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <label
            htmlFor="ai-course-document"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (!generating) onDocumentSelected(e.dataTransfer.files?.[0]);
            }}
            className={`flex w-full items-center gap-3 rounded-lg border border-dashed border-border bg-slate-50 px-4 py-3 text-left ${
              generating ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-slate-100"
            }`}
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-secondary">
              <FileUp className="h-4 w-4" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-secondary">
                <span className="font-semibold underline">Click to upload</span> or drag and drop
              </span>
              <span className="block text-xs text-muted">PDF, DOCX, or images up to 10MB</span>
            </span>
          </label>
        )}
      </div>
    </>
  );
}

function StepExperienceDesign({
  answers,
  updateAnswers,
  errors,
  clearFieldError,
  videoConfigured,
}: StepProps & { errors: ExperienceDesignFieldErrors; clearFieldError: (key: keyof ExperienceDesignFieldErrors) => void; videoConfigured: boolean }) {
  const includesAssessment = answers.assessments !== "No";
  // "Video-based course" only appears once a video provider is actually configured — every other
  // format still only ever drafts written lesson content (this feature's own "hide, don't silently
  // substitute" requirement). If it was selected in an earlier session and later became
  // unavailable, keep showing it selected rather than silently clearing the admin's own choice —
  // `canGenerate`/the generate handler still only ever treats it as video mode when currently
  // configured (`create-course-menu.tsx`).
  const formatOptions = videoConfigured || answers.format === "Video-based course" ? FORMAT_OPTIONS : FORMAT_OPTIONS.filter((option) => option !== "Video-based course");

  return (
    <>
      <PillSingleSelect
        label="What should be the course format?"
        options={formatOptions}
        value={answers.format}
        onChange={(format) => {
          updateAnswers({ format: format as typeof answers.format });
          clearFieldError("format");
        }}
        error={errors.format}
      />

      <PillSingleSelect
        label="Include assessments?"
        hint="The assessment should be connected to the learning objectives."
        options={ASSESSMENT_OPTIONS}
        value={answers.assessments}
        onChange={(assessments) => updateAnswers({ assessments: assessments as typeof answers.assessments })}
      />

      {includesAssessment && (
        <div className="flex flex-col gap-6 rounded-lg border border-border bg-slate-50/60 p-4">
          <PillMultiSelect label="Question types" options={QUESTION_TYPE_OPTIONS} selected={answers.questionTypes} onChange={(questionTypes) => updateAnswers({ questionTypes })} />

          <PillSingleSelect
            label="Number of questions"
            options={QUESTION_COUNT_PRESETS}
            value={answers.questionCountPreset}
            onChange={(questionCountPreset) => updateAnswers({ questionCountPreset: questionCountPreset as typeof answers.questionCountPreset })}
          />
          {answers.questionCountPreset === "Custom" && (
            <Input
              type="number"
              min={1}
              label="Custom number of questions"
              value={answers.questionCountCustom}
              onChange={(e) => updateAnswers({ questionCountCustom: e.target.value })}
            />
          )}

          <Input
            type="number"
            min={0}
            max={100}
            label="Passing score"
            suffixIcon={<span className="text-sm text-muted">%</span>}
            value={answers.passingScore}
            onChange={(e) => updateAnswers({ passingScore: e.target.value })}
          />

          <PillSingleSelect
            label="Attempts allowed"
            options={ATTEMPTS_PRESETS}
            value={answers.attemptsPreset}
            onChange={(attemptsPreset) => updateAnswers({ attemptsPreset: attemptsPreset as typeof answers.attemptsPreset })}
          />
          {answers.attemptsPreset === "Custom" && (
            <Input type="number" min={1} label="Custom number of attempts" value={answers.attemptsCustom} onChange={(e) => updateAnswers({ attemptsCustom: e.target.value })} />
          )}

          <PillSingleSelect label="Feedback" options={FEEDBACK_OPTIONS} value={answers.feedback} onChange={(feedback) => updateAnswers({ feedback: feedback as typeof answers.feedback })} />
        </div>
      )}

      <PillSingleSelect
        label="Certification"
        options={CERTIFICATION_OPTIONS}
        value={answers.certification}
        onChange={(certification) => updateAnswers({ certification: certification as typeof answers.certification })}
      />
    </>
  );
}

function StepAdvancedControls({ answers, updateAnswers }: StepProps) {
  return (
    <>
      <PillMultiSelect label="AI creativity" options={AI_CREATIVITY_OPTIONS} selected={answers.aiCreativity} onChange={(aiCreativity) => updateAnswers({ aiCreativity })} />

      <div>
        <label className="field-label" htmlFor="ai-wizard-additional-instructions">
          Additional instructions
        </label>
        <p className="field-hint">Anything else the AI should know or follow that isn&apos;t covered above.</p>
        <textarea
          id="ai-wizard-additional-instructions"
          className="field-input"
          rows={2}
          value={answers.additionalInstructions}
          onChange={(e) => updateAnswers({ additionalInstructions: e.target.value })}
          placeholder="e.g. Avoid jargon; keep examples specific to retail settings"
        />
      </div>

      <PillSingleSelect
        label="Overall tone for video courses"
        options={TONE_OPTIONS}
        value={answers.tone}
        onChange={(tone) => updateAnswers({ tone: tone as typeof answers.tone })}
      />

      <PillSingleSelect
        label="Content density"
        options={DENSITY_OPTIONS}
        value={answers.contentDensity}
        onChange={(contentDensity) => updateAnswers({ contentDensity: contentDensity as typeof answers.contentDensity })}
      />
    </>
  );
}
