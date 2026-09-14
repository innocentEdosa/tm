"use client";

import { useState } from "react";
import { createDefaultAnswers, type AiCourseWizardAnswers } from "./ai-course-wizard-types";

/**
 * Lifted state for the AI course wizard — lives in the parent (`CreateCourseMenu`), not inside the
 * modal component, because `Modal` unmounts its children whenever `open` is false
 * (`packages/ui/src/modal.tsx:42`). An admin who spent several minutes stepping through the wizard
 * and then closes it (via the X, backdrop click, or navigating back) must find it exactly as they
 * left it when they reopen "Generate with AI" — same guarantee the old single-field prompt gave.
 * Only cleared on a successful generation (`reset()`), same as before.
 */
export function useAiCourseWizardState() {
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState<AiCourseWizardAnswers>(createDefaultAnswers());
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentError, setDocumentError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  function updateAnswers(patch: Partial<AiCourseWizardAnswers>) {
    setAnswers((prev) => ({ ...prev, ...patch }));
  }

  function reset() {
    setStepIndex(0);
    setAnswers(createDefaultAnswers());
    setDocumentFile(null);
    setDocumentError(null);
    setGenerateError(null);
  }

  return {
    stepIndex,
    setStepIndex,
    answers,
    updateAnswers,
    documentFile,
    setDocumentFile,
    documentError,
    setDocumentError,
    generating,
    setGenerating,
    generateError,
    setGenerateError,
    reset,
  };
}

export type AiCourseWizardState = ReturnType<typeof useAiCourseWizardState>;
