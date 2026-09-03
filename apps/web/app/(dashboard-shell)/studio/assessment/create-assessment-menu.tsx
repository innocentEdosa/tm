"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { FileText, FileUp, ListChecks, Sparkles, UploadCloud, X } from "lucide-react";
import { Button, ContentTypeCard, Modal } from "@tm/ui";
import { useSubdomain } from "@/lib/subdomain-context";
import { tenantCourseEditorApi } from "@/lib/course-editor-adapter";
import { generateAssessmentFromDocument, generateAssessmentFromPrompt } from "@/lib/ai-assessment-generation";
import type { AssessmentQuestionType } from "@/lib/course-api-types";
import { AI_GENERATABLE_QUESTION_TYPES, QUESTION_TYPE_LABELS } from "@/lib/question-type-labels";

// Tiptap/ProseMirror is one of the heaviest deps in @tm/ui — code-split it, same rationale as
// `create-course-menu.tsx`'s own dynamic import of the same editor.
const RichTextEditor = dynamic(() => import("@tm/ui").then((mod) => mod.RichTextEditor), {
  ssr: false,
  loading: () => <div className="h-[160px] animate-pulse rounded-lg border border-border bg-slate-50" />,
});

type AssessmentMethod = "ai" | "manual" | "document";

// "Generate from document" only accepts PDF/DOCX — unlike the course generator's own document
// upload, there's no image/multimodal branch on the backend for assessment generation (see
// `ai_assessment_generation_document`'s own doc comment in `attachment-allowlist.ts`), so the
// dropzone is restricted up front rather than accepting a type the server would just reject.
const ASSESSMENT_DOCUMENT_ACCEPT = ".pdf,.docx";
const ASSESSMENT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

// Mirrors `generate_standalone_assessment`'s own question-set schema (`assessmentQuestionInput`,
// `.min(1).max(30)`) — kept as literal bounds here (not imported) since that schema lives in
// `apps/api`, not reachable from the web app; the backend route re-validates this same 1–30 range
// itself regardless of what the client sends.
const MIN_DOCUMENT_QUESTION_COUNT = 1;
const MAX_DOCUMENT_QUESTION_COUNT = 30;
const DEFAULT_DOCUMENT_QUESTION_COUNT = 10;

/** The rich-text prompt editor's `onChange` gives back HTML (a truly empty editor is still
 * `"<p></p>"`, not `""`) — mirrors `create-course-menu.tsx`'s own `hasVisibleText` exactly. */
function hasVisibleText(html: string): boolean {
  return html.replace(/<[^>]*>/g, "").trim().length > 0;
}

/**
 * The Assessment Builder's "Create new assessment" modal — three separate cards (Create with AI /
 * Create manually / Generate from document), deliberately NOT merged into one flow the way the course
 * modal's "Generate with AI" combines a prompt and an optional document upload: a standalone
 * assessment's two AI paths (describe it vs. hand over a source document) stay as distinct, single-
 * purpose second-step modals instead. "Create manually" is unchanged from before this modal existed
 * — it still routes straight to `/studio/assessment/new`.
 *
 * AI generation cards are gated behind the same `CourseEditorApi.supportsAiGeneration` flag
 * `create-course-menu.tsx` already uses for "Generate with AI" — this page is always tenant-scoped
 * (no platform equivalent of the Assessment Builder exists), so `tenantCourseEditorApi`'s own
 * always-`true` value is read directly here rather than standing up a `CourseEditorApiProvider` for a
 * single boolean.
 */
export default function CreateAssessmentMenu() {
  const router = useRouter();
  const subdomain = useSubdomain();
  const supportsAiGeneration = tenantCourseEditorApi(subdomain).supportsAiGeneration;

  const [methodModalOpen, setMethodModalOpen] = useState(false);

  // Deliberately never reset just by closing (via the X, backdrop click, or navigating back a step) —
  // only a successful generation clears these, same "don't lose an admin's half-written prompt"
  // reasoning as `create-course-menu.tsx`'s own AI-modal state.
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiGenerateError, setAiGenerateError] = useState<string | null>(null);

  const [documentModalOpen, setDocumentModalOpen] = useState(false);
  // "upload" (pick a file) → "configure" (question count + preferred types) — both steps live inside
  // the same `Modal`, swapped by this state, the same way the outer method-picker → per-method modal
  // transition works via separate `open` booleans. Deliberately not reset just by closing the modal
  // (same "don't lose progress" convention as every other field in this block) — only a successful
  // generation resets it back to "upload".
  const [documentStep, setDocumentStep] = useState<"upload" | "configure">("upload");
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentFileError, setDocumentFileError] = useState<string | null>(null);
  const [documentQuestionCount, setDocumentQuestionCount] = useState(DEFAULT_DOCUMENT_QUESTION_COUNT);
  // A bias, not an exclusive filter — see the "configure" step's own helper text. Empty means
  // "unchanged from today": the AI decides the mix on its own.
  const [documentPreferredTypes, setDocumentPreferredTypes] = useState<AssessmentQuestionType[]>([]);
  const [documentGenerating, setDocumentGenerating] = useState(false);
  const [documentGenerateError, setDocumentGenerateError] = useState<string | null>(null);

  // Guards the async generation handlers' own `setState` calls against firing after this component
  // has unmounted — the request itself is intentionally never aborted, same as
  // `create-course-menu.tsx`'s own `isMountedRef`.
  const isMountedRef = useRef(true);
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  function openMethodModal() {
    setMethodModalOpen(true);
  }

  // Takes the method directly (rather than reading a `selectedMethod` bit of state) since a card
  // click now advances immediately — there's no separate "Continue" click to read state at, and no
  // visible "selected but not yet continued" moment for that state to represent.
  function handleMethodContinue(method: AssessmentMethod) {
    setMethodModalOpen(false);
    if (method === "ai") {
      setAiModalOpen(true);
    } else if (method === "document") {
      setDocumentModalOpen(true);
    } else {
      router.push("/studio/assessment/new");
    }
  }

  async function handleGenerateFromPrompt() {
    if (aiGenerating) return; // guards against a duplicate submission from a double click
    if (!hasVisibleText(aiPrompt)) {
      setAiGenerateError("Describe the assessment you want before generating.");
      return;
    }

    setAiGenerateError(null);
    setAiGenerating(true);
    try {
      const { assessmentId } = await generateAssessmentFromPrompt({ subdomain, prompt: aiPrompt });
      if (!isMountedRef.current) return;
      setAiPrompt("");
      setAiModalOpen(false);
      router.push(`/studio/assessment/${assessmentId}`);
    } catch (err) {
      if (!isMountedRef.current) return;
      setAiGenerateError((err as Error).message);
    } finally {
      if (isMountedRef.current) setAiGenerating(false);
    }
  }

  function handleDocumentSelected(file: File | undefined) {
    if (!file) return;
    if (file.size > ASSESSMENT_DOCUMENT_MAX_BYTES) {
      setDocumentFileError("That file is too large — PDF or DOCX up to 10MB.");
      return;
    }
    setDocumentFileError(null);
    setDocumentFile(file);
  }

  // Clamps as the admin types, rather than allowing a transient out-of-range value to sit in the
  // field — an emptied field is tracked as `0` (invalid, blocks Generate) so backspacing all the way
  // to retype a number still works, since `0` renders as an empty string below.
  function handleDocumentQuestionCountChange(raw: string) {
    if (raw.trim() === "") {
      setDocumentQuestionCount(0);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    setDocumentQuestionCount(Math.min(MAX_DOCUMENT_QUESTION_COUNT, Math.max(MIN_DOCUMENT_QUESTION_COUNT, Math.round(parsed))));
  }

  function toggleDocumentPreferredType(type: AssessmentQuestionType) {
    setDocumentPreferredTypes((prev) => (prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]));
  }

  const documentQuestionCountValid = documentQuestionCount >= MIN_DOCUMENT_QUESTION_COUNT && documentQuestionCount <= MAX_DOCUMENT_QUESTION_COUNT;

  async function handleGenerateFromDocument() {
    if (documentGenerating || !documentFile || !documentQuestionCountValid) return;

    setDocumentGenerateError(null);
    setDocumentGenerating(true);
    try {
      const { assessmentId } = await generateAssessmentFromDocument({
        subdomain,
        documentFile,
        questionCount: documentQuestionCount,
        preferredQuestionTypes: documentPreferredTypes.length > 0 ? documentPreferredTypes : undefined,
      });
      if (!isMountedRef.current) return;
      setDocumentFile(null);
      setDocumentStep("upload");
      setDocumentQuestionCount(DEFAULT_DOCUMENT_QUESTION_COUNT);
      setDocumentPreferredTypes([]);
      setDocumentModalOpen(false);
      router.push(`/studio/assessment/${assessmentId}`);
    } catch (err) {
      if (!isMountedRef.current) return;
      setDocumentGenerateError((err as Error).message);
    } finally {
      if (isMountedRef.current) setDocumentGenerating(false);
    }
  }

  return (
    <>
      <Button onClick={openMethodModal}>
        <ListChecks className="h-4 w-4" />
        Add assessment
      </Button>

      <Modal open={methodModalOpen} onClose={() => setMethodModalOpen(false)} title="Create new assessment" size="lg">
        <div className="flex min-h-[420px] flex-col">
          <div className="grid flex-1 grid-cols-1 content-start gap-4 sm:grid-cols-2">
            {supportsAiGeneration && (
              <ContentTypeCard
                icon={<Sparkles className="h-4 w-4" />}
                iconBg="bg-fuchsia-600"
                title="Create with AI"
                description="Describe the assessment you want and let AI draft the questions"
                selected={false}
                onClick={() => handleMethodContinue("ai")}
              />
            )}
            <ContentTypeCard
              icon={<FileText className="h-4 w-4" />}
              iconBg="bg-emerald-600"
              title="Create manually"
              description="Build the assessment and add questions yourself"
              selected={false}
              onClick={() => handleMethodContinue("manual")}
            />
            {supportsAiGeneration && (
              <ContentTypeCard
                icon={<UploadCloud className="h-4 w-4" />}
                iconBg="bg-amber-600"
                title="Generate from document"
                description="Upload a PDF or DOCX and let AI turn it into questions"
                selected={false}
                onClick={() => handleMethodContinue("document")}
              />
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        onBack={() => {
          setAiModalOpen(false);
          setMethodModalOpen(true);
        }}
        title="Create with AI"
        titleIcon={
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fuchsia-100 text-fuchsia-700">
            <Sparkles className="h-4 w-4" />
          </span>
        }
        size="lg"
      >
        <div className="flex min-h-[420px] flex-col">
          <div className="flex flex-1 flex-col gap-4">
            <p className="text-sm text-secondary">
              Describe the assessment you want, and our AI will draft a set of questions for you to review before publishing.
            </p>

            {aiGenerateError && <p className="banner-error">{aiGenerateError}</p>}

            <div>
              <label className="field-label" htmlFor="ai-assessment-prompt">
                Describe your assessment
              </label>
              <RichTextEditor
                id="ai-assessment-prompt"
                defaultValue={aiPrompt}
                onChange={setAiPrompt}
                placeholder="Describe the topic, audience, and question types you want covered…"
                readOnly={aiGenerating}
              />
            </div>

            {aiGenerating ? (
              <div className="banner-info flex items-center gap-3">
                <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
                <p>
                  <span className="font-semibold">Generating your assessment</span> — this can take a little while. Feel
                  free to close this; we&apos;ll take you to it once it&apos;s ready.
                </p>
              </div>
            ) : (
              <p className="text-xs text-muted">We&apos;ll draft questions for you to review, edit, and publish — nothing goes live until you do.</p>
            )}
          </div>

          <div className="mt-6 flex justify-end">
            <Button onClick={handleGenerateFromPrompt} isLoading={aiGenerating} disabled={aiGenerating || !hasVisibleText(aiPrompt)}>
              Generate assessment
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={documentModalOpen}
        onClose={() => setDocumentModalOpen(false)}
        onBack={() => {
          if (documentStep === "configure") {
            // Back to Upload — the already-selected file (and any configure-step choices) stay put,
            // same "don't discard progress on a step-back" behavior as every other back-arrow here.
            setDocumentStep("upload");
          } else {
            setDocumentModalOpen(false);
            setMethodModalOpen(true);
          }
        }}
        title="Generate from document"
        titleIcon={
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-amber-700">
            <UploadCloud className="h-4 w-4" />
          </span>
        }
        size="lg"
      >
        {documentStep === "upload" ? (
          <div className="flex min-h-[420px] flex-col">
            <div className="flex flex-1 flex-col gap-4">
              <p className="text-sm text-secondary">
                Upload a PDF or DOCX document, and our AI will read it and draft a set of questions for you to review before publishing.
              </p>

              <div>
                <input
                  id="assessment-generation-document"
                  type="file"
                  accept={ASSESSMENT_DOCUMENT_ACCEPT}
                  className="hidden"
                  onChange={(e) => {
                    handleDocumentSelected(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                {documentFileError && <p className="field-error mb-1.5">{documentFileError}</p>}
                {documentFile ? (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-slate-50 px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <FileUp className="h-4 w-4 shrink-0 text-secondary" />
                      <span className="truncate text-sm text-primary">{documentFile.name}</span>
                    </div>
                    <button
                      type="button"
                      aria-label="Remove document"
                      onClick={() => {
                        setDocumentFile(null);
                        setDocumentFileError(null);
                      }}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <label
                    htmlFor="assessment-generation-document"
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDocumentSelected(e.dataTransfer.files?.[0]);
                    }}
                    className="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-dashed border-border bg-slate-50 px-4 py-3 text-left hover:bg-slate-100"
                  >
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-secondary">
                      <FileUp className="h-4 w-4" />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm text-secondary">
                        <span className="font-semibold underline">Click to upload</span> or drag and drop
                      </span>
                      <span className="block text-xs text-muted">PDF or DOCX up to 10MB</span>
                    </span>
                  </label>
                )}
              </div>
            </div>

            <div className="mt-6 flex justify-end">
              <Button onClick={() => setDocumentStep("configure")} disabled={!documentFile}>
                Continue
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-[420px] flex-col">
            <div className="flex flex-1 flex-col gap-4">
              <p className="text-sm text-secondary">
                Set a few preferences before our AI reads <span className="font-medium text-primary">{documentFile?.name}</span> and drafts questions for you
                to review before publishing.
              </p>

              {documentGenerateError && <p className="banner-error">{documentGenerateError}</p>}

              <div>
                <label className="field-label" htmlFor="assessment-generation-question-count">
                  Number of questions
                </label>
                <input
                  id="assessment-generation-question-count"
                  type="number"
                  min={MIN_DOCUMENT_QUESTION_COUNT}
                  max={MAX_DOCUMENT_QUESTION_COUNT}
                  value={documentQuestionCount === 0 ? "" : documentQuestionCount}
                  onChange={(e) => handleDocumentQuestionCountChange(e.target.value)}
                  disabled={documentGenerating}
                  className="field-input w-32"
                />
                <p className="mt-1 text-xs text-muted">
                  The AI will aim for this many questions based on what the document covers ({MIN_DOCUMENT_QUESTION_COUNT}–{MAX_DOCUMENT_QUESTION_COUNT}).
                </p>
              </div>

              <div>
                <span className="field-label">Preferred question types</span>
                <div className="mt-1 flex flex-wrap gap-2">
                  {AI_GENERATABLE_QUESTION_TYPES.map((type) => {
                    const selected = documentPreferredTypes.includes(type);
                    return (
                      <button
                        key={type}
                        type="button"
                        disabled={documentGenerating}
                        onClick={() => toggleDocumentPreferredType(type)}
                        className={`cursor-pointer rounded-full border px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          selected ? "border-cta bg-cta/10 text-cta" : "border-border text-secondary hover:bg-slate-50"
                        }`}
                      >
                        {QUESTION_TYPE_LABELS[type]}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1 text-xs text-muted">
                  Optional — selected types will make up most of the questions, but the AI may include others if the document calls for it.
                </p>
              </div>

              {documentGenerating ? (
                <div className="banner-info flex items-center gap-3">
                  <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
                  <p>
                    <span className="font-semibold">Generating your assessment</span> — this can take a little while. Feel
                    free to close this; we&apos;ll take you to it once it&apos;s ready.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-muted">We&apos;ll draft questions for you to review, edit, and publish — nothing goes live until you do.</p>
              )}
            </div>

            <div className="mt-6 flex justify-end">
              <Button onClick={handleGenerateFromDocument} isLoading={documentGenerating} disabled={documentGenerating || !documentQuestionCountValid}>
                Generate assessment
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
