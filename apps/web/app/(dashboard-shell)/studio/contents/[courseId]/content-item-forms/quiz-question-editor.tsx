"use client";

import { memo, useId, useRef, useState } from "react";
import { Button, Input, Popover, PopoverMenuItem } from "@tm/ui";
import { Copy, Image as ImageIcon, Mic, MoreVertical, Plus, Trash2, Video, X } from "lucide-react";
import type { AssessmentQuestion, AssessmentQuestionType } from "@/lib/course-api-types";
import { FILL_IN_BLANK_TOKEN } from "@/lib/course-api-types";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import { useOptionalSubdomain } from "@/lib/subdomain-context";
import { uploadFileToPresignedUrl } from "@/lib/course-editor-adapter";
import AttachmentMedia from "@/app/_shared/attachment-media";
import { QUESTION_TYPE_LABELS } from "@/lib/question-type-labels";

export { QUESTION_TYPE_LABELS };

export function emptyQuestion(type: AssessmentQuestionType = "multiple_choice"): AssessmentQuestion {
  switch (type) {
    case "true_false":
      return { type, text: "", correctAnswer: "", points: 1, required: true };
    case "fill_in_blank":
      return { type, text: "", choices: [], correctAnswers: [], correctAnswer: "", points: 1, required: true };
    default:
      return { type, text: "", choices: ["", ""], correctAnswer: "", points: 1, required: true };
  }
}

/** Converts a question from one type to another, keeping what still makes sense (text, points,
 * required) and resetting the answer-key shape to that type's own empty defaults — mirrors
 * `emptyQuestion` above rather than trying to guess a mapping between incompatible answer shapes. */
function convertQuestionType(question: AssessmentQuestion, type: AssessmentQuestionType): AssessmentQuestion {
  const base = { id: question.id, text: question.text, points: question.points, required: question.required, explanation: question.explanation };
  return { ...emptyQuestion(type), ...base };
}

/**
 * Uploads a file as a `content_items` attachment (image/video/audio question media, or a per-choice
 * image) via the same generic presigned-upload-then-confirm flow `LessonResourcesSection` already
 * uses — only ever callable once the quiz itself has been autosaved (a real `contentItemId` exists).
 */
function useAttachmentUpload(contentItemId: string | null) {
  const api = useCourseEditorApi();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(file: File): Promise<string> {
    if (!contentItemId) throw new Error("Save this quiz's title first — media can be attached once it's saved.");
    setUploading(true);
    setError(null);
    try {
      const attachment = await api.createAttachmentUploadUrl(contentItemId, { fileName: file.name, contentType: file.type, sizeBytes: file.size });
      await uploadFileToPresignedUrl(attachment.uploadUrl, file, file.type);
      await api.confirmAttachment(contentItemId, attachment.id);
      return attachment.id;
    } catch (err) {
      setError((err as Error).message);
      throw err;
    } finally {
      setUploading(false);
    }
  }

  return { upload, uploading, error };
}

function MediaPickerButton({
  icon,
  accept,
  label,
  disabled,
  onFile,
}: {
  icon: React.ReactNode;
  accept: string;
  label: string;
  disabled: boolean;
  onFile: (file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border text-secondary hover:border-cta/40 hover:bg-cta/5 hover:text-cta disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-border disabled:hover:bg-transparent disabled:hover:text-secondary"
      >
        {icon}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = "";
        }}
      />
    </>
  );
}

/** The question's own image/video/audio — shown next to the question text (screenshot: the icon row
 * on the text box, and the image preview beside it once one's attached). */
function QuestionMediaSection({
  question,
  contentItemId,
  subdomain,
  onChange,
}: {
  question: AssessmentQuestion;
  contentItemId: string | null;
  subdomain: string | null;
  onChange: (patch: Partial<AssessmentQuestion>) => void;
}) {
  const { upload, uploading, error } = useAttachmentUpload(contentItemId);

  async function handleFile(field: "imageAttachmentId" | "videoAttachmentId" | "audioAttachmentId", file: File) {
    const id = await upload(file).catch(() => null);
    if (id) onChange({ [field]: id });
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <MediaPickerButton icon={<ImageIcon className="h-4 w-4" />} accept="image/*" label="Add an image" disabled={uploading} onFile={(f) => handleFile("imageAttachmentId", f)} />
        <MediaPickerButton icon={<Video className="h-4 w-4" />} accept="video/*" label="Add a video" disabled={uploading} onFile={(f) => handleFile("videoAttachmentId", f)} />
        <MediaPickerButton icon={<Mic className="h-4 w-4" />} accept="audio/*" label="Add audio" disabled={uploading} onFile={(f) => handleFile("audioAttachmentId", f)} />
        {uploading && <span className="text-sm text-muted">Uploading…</span>}
      </div>
      {error && <p className="banner-error">{error}</p>}
      {subdomain && (
        <div className="flex flex-wrap gap-3">
          {question.imageAttachmentId && (
            <div className="relative">
              <AttachmentMedia attachmentId={question.imageAttachmentId} subdomain={subdomain} kind="image" alt="Question" className="h-24 w-40 rounded-lg object-cover" />
              <button type="button" aria-label="Remove image" onClick={() => onChange({ imageAttachmentId: undefined })} className="absolute top-1 right-1 flex h-6 w-6 items-center justify-center rounded-full bg-white text-secondary shadow-card-sm hover:text-red-600">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {question.videoAttachmentId && (
            <div className="relative">
              <AttachmentMedia attachmentId={question.videoAttachmentId} subdomain={subdomain} kind="video" className="h-24 w-40 rounded-lg" />
              <button type="button" aria-label="Remove video" onClick={() => onChange({ videoAttachmentId: undefined })} className="absolute top-1 right-1 flex h-6 w-6 items-center justify-center rounded-full bg-white text-secondary shadow-card-sm hover:text-red-600">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {question.audioAttachmentId && (
            <div className="flex items-center gap-2">
              <AttachmentMedia attachmentId={question.audioAttachmentId} subdomain={subdomain} kind="audio" className="h-9" />
              <button type="button" aria-label="Remove audio" onClick={() => onChange({ audioAttachmentId: undefined })} className="flex h-8 w-8 items-center justify-center rounded-lg text-secondary hover:bg-red-50 hover:text-red-600">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ChoiceImageSlot({ attachmentId, contentItemId, subdomain, onUploaded, onRemove }: { attachmentId: string | null; contentItemId: string | null; subdomain: string | null; onUploaded: (id: string) => void; onRemove: () => void }) {
  const { upload, uploading } = useAttachmentUpload(contentItemId);
  const inputRef = useRef<HTMLInputElement>(null);

  if (attachmentId && subdomain) {
    return (
      <div className="relative shrink-0">
        <AttachmentMedia attachmentId={attachmentId} subdomain={subdomain} kind="image" alt="" className="h-12 w-12 rounded-lg object-cover" />
        <button type="button" aria-label="Remove choice image" onClick={onRemove} className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-white text-secondary shadow-card-sm hover:text-red-600">
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        aria-label="Add choice image"
        disabled={uploading}
        onClick={() => inputRef.current?.click()}
        className="flex h-12 w-12 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-dashed border-border text-disabled hover:border-cta/40 hover:bg-cta/5 hover:text-cta disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ImageIcon className="h-4 w-4" />
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          const id = await upload(file).catch(() => null);
          if (id) onUploaded(id);
        }}
      />
    </>
  );
}

function MultipleChoiceBody({
  question,
  contentItemId,
  subdomain,
  onChange,
}: {
  question: AssessmentQuestion;
  contentItemId: string | null;
  subdomain: string | null;
  onChange: (patch: Partial<AssessmentQuestion>) => void;
}) {
  const choices = question.choices ?? [];
  const answerWithImage = !!question.choiceImageAttachmentIds;
  const correctSet = new Set(question.allowMultipleAnswers ? (question.correctAnswers ?? []) : [question.correctAnswer].filter(Boolean));

  function updateChoice(index: number, value: string) {
    const previous = choices[index];
    const nextChoices = choices.map((c, i) => (i === index ? value : c));
    if (question.allowMultipleAnswers) {
      const nextCorrect = (question.correctAnswers ?? []).map((a) => (a === previous ? value : a));
      onChange({ choices: nextChoices, correctAnswers: nextCorrect, correctAnswer: nextCorrect[0] ?? "" });
    } else {
      onChange({ choices: nextChoices, correctAnswer: question.correctAnswer === previous ? value : question.correctAnswer });
    }
  }

  function toggleCorrect(choice: string) {
    if (question.allowMultipleAnswers) {
      const current = question.correctAnswers ?? [];
      const next = current.includes(choice) ? current.filter((c) => c !== choice) : [...current, choice];
      onChange({ correctAnswers: next, correctAnswer: next[0] ?? "" });
    } else {
      onChange({ correctAnswer: choice });
    }
  }

  function addChoice() {
    onChange({ choices: [...choices, ""], choiceImageAttachmentIds: answerWithImage ? [...(question.choiceImageAttachmentIds ?? []), null] : undefined });
  }

  function removeChoice(index: number) {
    const removed = choices[index];
    const nextChoices = choices.filter((_, i) => i !== index);
    const nextImages = question.choiceImageAttachmentIds?.filter((_, i) => i !== index);
    if (question.allowMultipleAnswers) {
      onChange({ choices: nextChoices, choiceImageAttachmentIds: nextImages, correctAnswers: (question.correctAnswers ?? []).filter((a) => a !== removed) });
    } else {
      onChange({ choices: nextChoices, choiceImageAttachmentIds: nextImages, correctAnswer: question.correctAnswer === removed ? "" : question.correctAnswer });
    }
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="field-label mb-0">Choices*</label>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-secondary">
          <span>Multiple answer</span>
          <InlineToggle
            checked={!!question.allowMultipleAnswers}
            onChange={(checked) =>
              onChange(
                checked
                  ? { allowMultipleAnswers: true, correctAnswers: question.correctAnswer ? [question.correctAnswer] : [] }
                  : { allowMultipleAnswers: false, correctAnswer: (question.correctAnswers ?? [])[0] ?? question.correctAnswer ?? "" },
              )
            }
          />
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-secondary">
          <span>Answer with image</span>
          <InlineToggle checked={answerWithImage} onChange={(checked) => onChange({ choiceImageAttachmentIds: checked ? choices.map(() => null) : undefined })} />
        </label>
      </div>
      <p className="field-hint mt-0">{question.allowMultipleAnswers ? "Check every choice that's correct." : "Select the radio button next to the correct answer."}</p>

      <div className="flex flex-col gap-2">
        {choices.map((choice, index) => {
          const isCorrect = !!choice && correctSet.has(choice);
          return (
            <div key={index} className="flex items-center gap-2">
              <input
                type={question.allowMultipleAnswers ? "checkbox" : "radio"}
                name={`correct-choice-${question.id ?? "new"}`}
                checked={isCorrect}
                onChange={() => toggleCorrect(choice)}
                className="h-4 w-4 shrink-0 accent-cta"
                aria-label={`Mark choice ${index + 1} as correct`}
              />
              {answerWithImage && (
                <ChoiceImageSlot
                  attachmentId={question.choiceImageAttachmentIds?.[index] ?? null}
                  contentItemId={contentItemId}
                  subdomain={subdomain}
                  onUploaded={(id) => onChange({ choiceImageAttachmentIds: (question.choiceImageAttachmentIds ?? choices.map(() => null)).map((v, i) => (i === index ? id : v)) })}
                  onRemove={() => onChange({ choiceImageAttachmentIds: (question.choiceImageAttachmentIds ?? choices.map(() => null)).map((v, i) => (i === index ? null : v)) })}
                />
              )}
              <input
                type="text"
                className="field-input"
                data-correct={isCorrect || undefined}
                value={choice}
                onChange={(e) => updateChoice(index, e.target.value)}
                placeholder={`Choice ${index + 1}`}
              />
              <button
                type="button"
                aria-label="Remove choice"
                disabled={choices.length <= 2}
                onClick={() => removeChoice(index)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
      <button type="button" onClick={addChoice} className="mt-2 flex w-fit cursor-pointer items-center gap-1 text-sm font-medium text-cta hover:text-cta-hover hover:underline">
        <Plus className="h-4 w-4" />
        Add answers
      </button>
    </div>
  );
}

/** Splits a plain sentence into alternating word/whitespace tokens so each word can be toggled as a
 * blank independently while whitespace is preserved exactly when rejoining. */
function tokenizeWords(text: string): string[] {
  return text.split(/(\s+)/).filter((t) => t.length > 0);
}

type BlankToken = { text: string; isBlank: boolean };

/** Rebuilds the editor's token list from a saved question (`text` containing `FILL_IN_BLANK_TOKEN`s,
 * `correctAnswers` holding the word for each one in order) — the inverse of `tokensToQuestionFields`
 * below, so re-opening an already-authored fill-in-blank question shows its blanks highlighted
 * rather than as raw `___` placeholders. */
function tokensFromQuestion(question: AssessmentQuestion): BlankToken[] {
  const segments = question.text.split(FILL_IN_BLANK_TOKEN);
  const correctAnswers = question.correctAnswers ?? [];
  const tokens: BlankToken[] = [];
  segments.forEach((segment, i) => {
    for (const t of tokenizeWords(segment)) tokens.push({ text: t, isBlank: false });
    if (i < segments.length - 1) {
      if (tokens.length > 0 && !/\s/.test(tokens[tokens.length - 1].text)) tokens.push({ text: " ", isBlank: false });
      tokens.push({ text: correctAnswers[i] ?? "", isBlank: true });
      tokens.push({ text: " ", isBlank: false });
    }
  });
  return tokens;
}

function tokensToQuestionFields(tokens: BlankToken[], distractors: string[]): { text: string; correctAnswers: string[]; choices: string[]; correctAnswer: string } {
  const text = tokens.map((t) => (t.isBlank ? FILL_IN_BLANK_TOKEN : t.text)).join("");
  const correctAnswers = tokens.filter((t) => t.isBlank && t.text.trim()).map((t) => t.text);
  const choices = [...new Set([...correctAnswers, ...distractors.filter((d) => d.trim())])];
  // `correctAnswer` (the legacy single-value field, still always required server-side for every
  // question type) is never itself used for `fill_in_blank` grading — `correctAnswers` is — but it
  // still needs a non-blank value to pass validation, so it's derived here purely for that purpose.
  return { text, correctAnswers, choices, correctAnswer: correctAnswers.join(", ") };
}

function FillInBlankBody({ question, onChange }: { question: AssessmentQuestion; onChange: (patch: Partial<AssessmentQuestion>) => void }) {
  // Unique per mounted instance (React 19's `useId`) — with multiple `QuestionEditorPanel`s mounted
  // simultaneously (standalone Assessment Builder's scrollable Questions tab), a static id here would
  // collide across every fill-in-blank question on the page, unlike every sibling field in this panel
  // (`question-text-${index}` etc.), which is already suffixed to stay unique.
  const sentenceFieldId = useId();
  const initialTokens = tokensFromQuestion(question);
  // Reconstructs the plain-text sentence (blanks filled back in with their own answer word) so
  // re-opening/remounting an already-authored question shows the full sentence rather than an empty
  // box — the tokens below (not this string) are what actually drive blanks/answers either way.
  const [sentence, setSentence] = useState(() => initialTokens.map((t) => t.text).join(""));
  const [tokens, setTokens] = useState<BlankToken[]>(() => initialTokens);
  const distractors = (question.choices ?? []).filter((c) => !(question.correctAnswers ?? []).includes(c));
  const [newDistractor, setNewDistractor] = useState("");

  function applySentence(value: string) {
    setSentence(value);
    const nextTokens = tokenizeWords(value).map((t) => ({ text: t, isBlank: false }));
    setTokens(nextTokens);
    onChange(tokensToQuestionFields(nextTokens, distractors));
  }

  function toggleBlank(index: number) {
    if (!tokens[index].text.trim()) return;
    const next = tokens.map((t, i) => (i === index ? { ...t, isBlank: !t.isBlank } : t));
    setTokens(next);
    onChange(tokensToQuestionFields(next, distractors));
  }

  function addDistractor() {
    const value = newDistractor.trim();
    if (!value) return;
    onChange(tokensToQuestionFields(tokens, [...distractors, value]));
    setNewDistractor("");
  }

  function removeDistractor(value: string) {
    onChange(tokensToQuestionFields(tokens, distractors.filter((d) => d !== value)));
  }

  const blankNumbers = new Map<number, number>();
  let n = 0;
  tokens.forEach((t, i) => {
    if (t.isBlank) blankNumbers.set(i, ++n);
  });

  return (
    <div className="flex flex-col gap-4">
      <div>
        <label className="field-label" htmlFor={sentenceFieldId}>
          Sentence
        </label>
        <textarea
          id={sentenceFieldId}
          className="field-input"
          rows={2}
          value={sentence}
          onChange={(e) => applySentence(e.target.value)}
          placeholder="Type the full sentence, then click the words below to mark them as blanks."
        />
        <p className="field-hint">Editing the sentence above resets any blanks you&apos;ve marked.</p>
      </div>

      {tokens.some((t) => t.text.trim()) && (
        <div>
          <label className="field-label">Click a word to mark it as a blank</label>
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 rounded-lg border border-border bg-slate-50 p-3">
            {tokens.map((t, i) =>
              /\s/.test(t.text) ? (
                <span key={i}>&nbsp;</span>
              ) : (
                <button
                  key={i}
                  type="button"
                  onClick={() => toggleBlank(i)}
                  className={`relative rounded-md px-1.5 py-0.5 text-sm transition-colors ${t.isBlank ? "bg-cta/10 font-medium text-cta ring-1 ring-cta/40" : "text-primary hover:bg-slate-200"}`}
                >
                  {t.isBlank && <span className="absolute -top-2 -left-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-cta text-[10px] font-semibold text-white">{blankNumbers.get(i)}</span>}
                  {t.text}
                </button>
              ),
            )}
          </div>
        </div>
      )}

      <div>
        <label className="field-label">
          Answer options <span className="text-muted font-normal">— the word bank a learner picks from (shuffled)</span>
        </label>
        <div className="flex flex-wrap gap-2">
          {(question.correctAnswers ?? []).map((a, i) => (
            <span key={`correct-${i}`} className="flex items-center gap-1.5 rounded-full bg-cta/10 px-3 py-1 text-sm font-medium text-cta ring-1 ring-cta/30">
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-cta text-[10px] font-semibold text-white">{i + 1}</span>
              {a}
            </span>
          ))}
          {distractors.map((d) => (
            <span key={d} className="flex items-center gap-1.5 rounded-full border border-border bg-white px-3 py-1 text-sm text-secondary">
              {d}
              <button type="button" aria-label={`Remove ${d}`} onClick={() => removeDistractor(d)} className="cursor-pointer text-disabled hover:text-red-600">
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-2">
          <input
            type="text"
            className="field-input"
            value={newDistractor}
            onChange={(e) => setNewDistractor(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addDistractor();
              }
            }}
            placeholder="Add an incorrect answer option"
          />
          <Button type="button" variant="outline" size="sm" onClick={addDistractor}>
            <Plus className="h-4 w-4" />
            Add
          </Button>
        </div>
      </div>
    </div>
  );
}

function InlineToggle({ checked, onChange, disabled }: { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} data-checked={checked} className="toggle-track" onClick={() => onChange(!checked)}>
      <span className="toggle-thumb" data-checked={checked} />
    </button>
  );
}

/**
 * Add/edit one quiz question — an always-expanded inline panel (not a Drawer): the assessment
 * builder shows every question's editor directly in the main column, matching a full-page builder
 * rather than a side-panel form. `onChange` fires on every edit (the parent, `QuizForm`, owns the
 * actual array + debounced autosave); this component only shapes one question and lets the server's
 * own `validateAssessmentQuestions` be the final word on correctness.
 */
/**
 * `onChange`/`onDelete`/`onDuplicate` all take the question's own `id` as their first argument
 * (matching `QuizForm`'s `updateQuestion`/`deleteQuestion`/`duplicateQuestion` exactly) rather than
 * being pre-bound no-argument callbacks — lets a caller pass one of those functions straight through
 * unwrapped, keeping the prop referentially stable across renders instead of a fresh closure per
 * question on every render. That stability is what lets `React.memo` below actually skip
 * re-rendering a question's panel when a *different* question changes — the standalone Assessment
 * Builder's Questions tab mounts every question's panel at once (see quiz-form.tsx), so this is the
 * difference between one panel re-rendering per keystroke and every mounted panel re-rendering per
 * keystroke.
 */
function QuestionEditorPanel({
  question,
  index,
  contentItemId,
  onChange,
  onDelete,
  onDuplicate,
}: {
  question: AssessmentQuestion;
  index: number;
  contentItemId: string | null;
  onChange: (id: string, question: AssessmentQuestion) => void;
  onDelete: (id: string) => void;
  onDuplicate: (id: string) => void;
}) {
  const subdomain = useOptionalSubdomain();

  function patch(fields: Partial<AssessmentQuestion>) {
    onChange(question.id!, { ...question, ...fields });
  }

  return (
    <div className="rounded-xl border border-border bg-white p-5">
      <div className="mb-4 flex items-center justify-between gap-3 border-b border-border pb-4">
        <select
          className="field-input w-auto"
          value={question.type}
          onChange={(e) => onChange(question.id!, convertQuestionType(question, e.target.value as AssessmentQuestionType))}
        >
          {(Object.keys(QUESTION_TYPE_LABELS) as AssessmentQuestionType[]).map((type) => (
            <option key={type} value={type}>
              {QUESTION_TYPE_LABELS[type]}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm text-secondary">
            <span>Required</span>
            <InlineToggle checked={question.required !== false} onChange={(checked) => patch({ required: checked })} />
          </label>
          <Popover
            align="end"
            width={180}
            trigger={
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-border text-secondary hover:bg-slate-50">
                <MoreVertical className="h-4 w-4" />
              </span>
            }
          >
            {(close) => (
              <>
                <PopoverMenuItem icon={<Copy className="h-4 w-4" />} title="Duplicate" onClick={() => { onDuplicate(question.id!); close(); }} />
                <PopoverMenuItem icon={<Trash2 className="h-4 w-4" />} title="Delete" onClick={() => { onDelete(question.id!); close(); }} />
              </>
            )}
          </Popover>
        </div>
      </div>

      <div className="mb-4">
        <label className="field-label" htmlFor={`question-text-${index}`}>
          Question {index + 1}*
        </label>
        {question.type === "fill_in_blank" ? (
          <FillInBlankBody question={question} onChange={patch} />
        ) : (
          <>
            <textarea id={`question-text-${index}`} className="field-input" rows={3} value={question.text} onChange={(e) => patch({ text: e.target.value })} placeholder="What do you want to ask?" />
            <div className="mt-2">
              <QuestionMediaSection question={question} contentItemId={contentItemId} subdomain={subdomain} onChange={patch} />
            </div>
          </>
        )}
      </div>

      {question.type === "true_false" && (
        <div className="mb-4">
          <label className="field-label">Correct answer</label>
          <div className="flex gap-2">
            {(["true", "false"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => patch({ correctAnswer: value })}
                className={`flex-1 rounded-lg border px-3 py-2.5 text-sm font-medium capitalize transition-colors ${
                  question.correctAnswer === value ? "border-cta bg-cta/5 text-cta" : "border-border text-secondary hover:bg-slate-50"
                }`}
              >
                {value}
              </button>
            ))}
          </div>
        </div>
      )}

      {(question.type === "multiple_choice" || question.type === "scenario") && (
        <div className="mb-4">
          <MultipleChoiceBody question={question} contentItemId={contentItemId} subdomain={subdomain} onChange={patch} />
        </div>
      )}

      <div className="mb-4 grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-3">
        <div>
          <label className="field-label" htmlFor={`randomize-${index}`}>
            Randomize order
          </label>
          <select id={`randomize-${index}`} className="field-input" value={question.randomizeChoices ? "random" : "fixed"} onChange={(e) => patch({ randomizeChoices: e.target.value === "random" })}>
            <option value="fixed">Fixed order</option>
            <option value="random">Randomize per learner</option>
          </select>
        </div>
        <Input
          label="Estimation time (mins)"
          type="number"
          min={1}
          step={1}
          value={question.estimatedMinutes ?? ""}
          onChange={(e) => patch({ estimatedMinutes: e.target.value === "" ? undefined : Number(e.target.value) })}
        />
        <Input label="Points" type="number" min={1} step={1} value={question.points ?? 1} onChange={(e) => patch({ points: Number(e.target.value) || 1 })} />
      </div>

      <div>
        <label className="field-label" htmlFor={`question-explanation-${index}`}>
          Explanation <span className="text-muted font-normal">(optional)</span>
        </label>
        <textarea
          id={`question-explanation-${index}`}
          className="field-input"
          rows={2}
          value={question.explanation ?? ""}
          onChange={(e) => patch({ explanation: e.target.value || undefined })}
          placeholder="Shown to learners after they submit, alongside the correct answer."
        />
      </div>
    </div>
  );
}

export default memo(QuestionEditorPanel);
