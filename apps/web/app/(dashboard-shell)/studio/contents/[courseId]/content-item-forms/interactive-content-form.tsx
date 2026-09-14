"use client";

import { useId, useState } from "react";
import { Card, Input, RichTextEditor, Popover, PopoverMenuItem, RepeatableFieldList } from "@tm/ui";
import { ChevronDown, ChevronUp, ListChecks, MessageSquare, MousePointerClick, Move, Plus, Shuffle, Trash2, Vote, X } from "lucide-react";
import type { ContentItemTarget, ContentItem, InteractiveBlock } from "@/lib/course-api-types";
import { useAutoSaveContentItem } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, LessonResourcesSection, SectionHeading } from "./lesson-form-sections";

const BLOCK_TYPES = ["reveal", "matching", "drag_drop", "poll", "knowledge_check", "reflection"] as const;

const BLOCK_TYPE_META: Record<InteractiveBlock["type"], { label: string; icon: React.ReactNode }> = {
  reveal: { label: "Click to reveal", icon: <MousePointerClick className="h-4 w-4" /> },
  matching: { label: "Matching", icon: <Shuffle className="h-4 w-4" /> },
  drag_drop: { label: "Drag & drop", icon: <Move className="h-4 w-4" /> },
  poll: { label: "Poll", icon: <Vote className="h-4 w-4" /> },
  knowledge_check: { label: "Knowledge check", icon: <ListChecks className="h-4 w-4" /> },
  reflection: { label: "Reflection", icon: <MessageSquare className="h-4 w-4" /> },
};

function emptyBlock(type: InteractiveBlock["type"]): InteractiveBlock {
  switch (type) {
    case "reveal":
      return { type, prompt: "", content: "" };
    case "matching":
      return { type, instructions: "", pairs: [{ left: "", right: "" }, { left: "", right: "" }, { left: "", right: "" }] };
    case "drag_drop":
      return { type, instructions: "", items: [{ label: "", targetLabel: "" }, { label: "", targetLabel: "" }, { label: "", targetLabel: "" }] };
    case "poll":
      return { type, question: "", options: ["", ""] };
    case "knowledge_check":
      return { type, question: "", options: ["", ""], correctOptionIndex: 0 };
    case "reflection":
      return { type, prompt: "" };
  }
}

/** A two-column repeatable row list — `matching`'s `pairs` and `drag_drop`'s `items` are both "two
 * short strings per row," just under different field names, so this one component backs both
 * (`drag_drop`'s `{label, targetLabel}` mapped to `{left, right}` at the call site). `RepeatableFieldList`
 * doesn't fit here — it's a flat `string[]`, not paired rows. */
function PairList({
  pairs,
  leftLabel,
  rightLabel,
  onChange,
}: {
  pairs: { left: string; right: string }[];
  leftLabel: string;
  rightLabel: string;
  onChange: (pairs: { left: string; right: string }[]) => void;
}) {
  function update(index: number, field: "left" | "right", value: string) {
    onChange(pairs.map((p, i) => (i === index ? { ...p, [field]: value } : p)));
  }
  function remove(index: number) {
    onChange(pairs.filter((_, i) => i !== index));
  }
  function add() {
    onChange([...pairs, { left: "", right: "" }]);
  }

  return (
    <div className="flex flex-col gap-2">
      {pairs.map((p, index) => (
        <div key={index} className="flex items-center gap-2">
          <input className="field-input" placeholder={leftLabel} value={p.left} onChange={(e) => update(index, "left", e.target.value)} />
          <input className="field-input" placeholder={rightLabel} value={p.right} onChange={(e) => update(index, "right", e.target.value)} />
          {pairs.length > 3 && (
            <button type="button" aria-label="Remove row" className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100" onClick={() => remove(index)}>
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
      {pairs.length < 6 && (
        <button type="button" className="flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-cta hover:underline" onClick={add}>
          <Plus className="h-4 w-4" />
          Add row
        </button>
      )}
    </div>
  );
}

/** `knowledge_check`'s options list, with a radio marking which one is correct — mirrors
 * `MultipleChoiceBody`'s hand-rolled choice list in `quiz-question-editor.tsx`. */
function OptionsWithCorrectPicker({
  options,
  correctOptionIndex,
  onChange,
}: {
  options: string[];
  correctOptionIndex: number;
  onChange: (options: string[], correctOptionIndex: number) => void;
}) {
  const radioName = useId();

  function update(index: number, value: string) {
    onChange(options.map((o, i) => (i === index ? value : o)), correctOptionIndex);
  }
  function remove(index: number) {
    const next = options.filter((_, i) => i !== index);
    const nextCorrect = index === correctOptionIndex ? 0 : index < correctOptionIndex ? correctOptionIndex - 1 : correctOptionIndex;
    onChange(next, nextCorrect);
  }
  function add() {
    onChange([...options, ""], correctOptionIndex);
  }

  return (
    <div className="flex flex-col gap-2">
      {options.map((opt, index) => (
        <div key={index} className="flex items-center gap-2">
          <input
            type="radio"
            name={radioName}
            checked={index === correctOptionIndex}
            onChange={() => onChange(options, index)}
            aria-label={`Mark option ${index + 1} as correct`}
            className="h-4 w-4 shrink-0 accent-cta"
          />
          <input className="field-input" placeholder={`Option ${index + 1}`} value={opt} onChange={(e) => update(index, e.target.value)} />
          {options.length > 2 && (
            <button type="button" aria-label="Remove option" className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100" onClick={() => remove(index)}>
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
      {options.length < 5 && (
        <button type="button" className="flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-cta hover:underline" onClick={add}>
          <Plus className="h-4 w-4" />
          Add option
        </button>
      )}
    </div>
  );
}

function BlockBody({ block, onChange }: { block: InteractiveBlock; onChange: (block: InteractiveBlock) => void }) {
  switch (block.type) {
    case "reveal":
      return (
        <div className="flex flex-col gap-3">
          <Input label="Prompt" value={block.prompt} onChange={(e) => onChange({ ...block, prompt: e.target.value })} />
          <div>
            <label className="field-label">Revealed content</label>
            <textarea className="field-input" rows={3} value={block.content} onChange={(e) => onChange({ ...block, content: e.target.value })} />
          </div>
        </div>
      );
    case "matching":
      return (
        <div className="flex flex-col gap-3">
          <Input label="Instructions" value={block.instructions} onChange={(e) => onChange({ ...block, instructions: e.target.value })} />
          <label className="field-label mb-0!">Pairs*</label>
          <PairList pairs={block.pairs} leftLabel="Term" rightLabel="Match" onChange={(pairs) => onChange({ ...block, pairs })} />
        </div>
      );
    case "drag_drop":
      return (
        <div className="flex flex-col gap-3">
          <Input label="Instructions" value={block.instructions} onChange={(e) => onChange({ ...block, instructions: e.target.value })} />
          <label className="field-label mb-0!">Items*</label>
          <PairList
            pairs={block.items.map((i) => ({ left: i.label, right: i.targetLabel }))}
            leftLabel="Item"
            rightLabel="Target"
            onChange={(pairs) => onChange({ ...block, items: pairs.map((p) => ({ label: p.left, targetLabel: p.right })) })}
          />
        </div>
      );
    case "poll":
      return (
        <div className="flex flex-col gap-3">
          <Input label="Question" value={block.question} onChange={(e) => onChange({ ...block, question: e.target.value })} />
          <label className="field-label mb-0!">Options*</label>
          <RepeatableFieldList items={block.options} onChange={(options) => onChange({ ...block, options })} itemPlaceholder={(i) => `Option ${i + 1}`} addLabel="Add option" minItems={2} />
        </div>
      );
    case "knowledge_check":
      return (
        <div className="flex flex-col gap-3">
          <Input label="Question" value={block.question} onChange={(e) => onChange({ ...block, question: e.target.value })} />
          <label className="field-label mb-0!">Options* — select the correct one</label>
          <OptionsWithCorrectPicker
            options={block.options}
            correctOptionIndex={block.correctOptionIndex}
            onChange={(options, correctOptionIndex) => onChange({ ...block, options, correctOptionIndex })}
          />
          <div>
            <label className="field-label">
              Explanation <span className="text-muted font-normal">(optional)</span>
            </label>
            <textarea className="field-input" rows={2} value={block.explanation ?? ""} onChange={(e) => onChange({ ...block, explanation: e.target.value || undefined })} />
          </div>
        </div>
      );
    case "reflection":
      return (
        <div>
          <label className="field-label">Prompt</label>
          <textarea className="field-input" rows={3} value={block.prompt} onChange={(e) => onChange({ ...block, prompt: e.target.value })} />
        </div>
      );
  }
}

function BlockCard({
  block,
  index,
  total,
  onChange,
  onMoveUp,
  onMoveDown,
  onDelete,
}: {
  block: InteractiveBlock;
  index: number;
  total: number;
  onChange: (block: InteractiveBlock) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
}) {
  const meta = BLOCK_TYPE_META[block.type];
  return (
    <div className="rounded-xl border border-border bg-white p-4">
      <div className="mb-3 flex items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-primary">
          {meta.icon}
          {meta.label}
        </div>
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Move block up" disabled={index === 0} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30" onClick={onMoveUp}>
            <ChevronUp className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Move block down" disabled={index === total - 1} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30" onClick={onMoveDown}>
            <ChevronDown className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Delete block" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-red-50 hover:text-red-600" onClick={onDelete}>
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
      <BlockBody block={block} onChange={onChange} />
    </div>
  );
}

/**
 * The native `interactive` content-item form — click-to-reveal/matching/drag-and-drop/poll/
 * knowledge-check/reflection blocks, the same 6 shapes AI generation produces
 * (`interactive-block-schema.ts`). Autosaves as a draft (no submit/publish button, no lock state)
 * exactly like `article-form.tsx` — `payload.body` (prose) and `payload.blocks` are plain jsonb on
 * this `type: "interactive"` content item, rendered by the native learner-facing player
 * (`interactive-content-player.tsx`) rather than a SCORM package. Free to edit at any time, even
 * after a learner has opened the lesson — matching article/video's own lack of a lock state.
 */
export default function InteractiveContentForm({
  courseId,
  target,
  onClose,
  onCreated,
  editingItem,
}: {
  courseId: string;
  target: ContentItemTarget;
  onClose: () => void;
  onCreated?: (id: string) => void;
  editingItem?: ContentItem;
}) {
  const { savedItemId, scheduleSave } = useAutoSaveContentItem(courseId, target, onCreated, editingItem?.id);

  const [title, setTitle] = useState(editingItem?.title ?? "");
  const [description, setDescription] = useState(editingItem?.description ?? "");
  const [body, setBody] = useState(editingItem?.payload.body ?? "");
  const [blocks, setBlocks] = useState<InteractiveBlock[]>(editingItem?.payload.blocks ?? []);

  const [titleTouched, setTitleTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;

  function save(next: { title: string; description: string; body: string; blocks: InteractiveBlock[] }) {
    if (!next.title.trim()) return; // don't save while invalid — surfaced as titleError once touched
    scheduleSave({
      type: "interactive",
      title: next.title,
      description: next.description || undefined,
      payload: { body: next.body || undefined, blocks: next.blocks },
    });
  }

  function updateBlock(index: number, block: InteractiveBlock) {
    const next = blocks.map((b, i) => (i === index ? block : b));
    setBlocks(next);
    save({ title, description, body, blocks: next });
  }

  function moveBlock(index: number, direction: -1 | 1) {
    const swapWith = index + direction;
    if (swapWith < 0 || swapWith >= blocks.length) return;
    const next = [...blocks];
    [next[index], next[swapWith]] = [next[swapWith], next[index]];
    setBlocks(next);
    save({ title, description, body, blocks: next });
  }

  function deleteBlock(index: number) {
    const next = blocks.filter((_, i) => i !== index);
    setBlocks(next);
    save({ title, description, body, blocks: next });
  }

  function addBlock(type: InteractiveBlock["type"]) {
    const next = [...blocks, emptyBlock(type)];
    setBlocks(next);
    save({ title, description, body, blocks: next });
  }

  return (
    <Card className="relative">
      <FormCloseButton onClose={onClose} />

      <LessonDetailsSection
        title={title}
        onTitleChange={(value) => {
          setTitle(value);
          save({ title: value, description, body, blocks });
        }}
        onTitleBlur={() => setTitleTouched(true)}
        titleError={titleError}
        description={description}
        onDescriptionChange={(value) => {
          setDescription(value);
          save({ title, description: value, body, blocks });
        }}
      />

      <SectionHeading>Lesson Content</SectionHeading>
      <div>
        <label className="field-label" htmlFor="interactive-body">
          Body text
        </label>
        <RichTextEditor
          id="interactive-body"
          defaultValue={body}
          placeholder="Write the lesson's prose…"
          onChange={(html) => {
            setBody(html);
            save({ title, description, body: html, blocks });
          }}
        />
      </div>

      <SectionHeading>Interactive Blocks</SectionHeading>
      <div className="flex flex-col gap-3">
        {blocks.map((block, index) => (
          <BlockCard
            key={index}
            block={block}
            index={index}
            total={blocks.length}
            onChange={(next) => updateBlock(index, next)}
            onMoveUp={() => moveBlock(index, -1)}
            onMoveDown={() => moveBlock(index, 1)}
            onDelete={() => deleteBlock(index)}
          />
        ))}

        {blocks.length < 6 && (
          <Popover
            trigger={
              <span className="flex w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-2 text-sm font-medium text-primary hover:border-cta/40 hover:bg-cta/5">
                <Plus className="h-4 w-4" />
                Add a block
              </span>
            }
            align="start"
          >
            {(close) => (
              <>
                {BLOCK_TYPES.map((type) => (
                  <PopoverMenuItem
                    key={type}
                    icon={BLOCK_TYPE_META[type].icon}
                    title={BLOCK_TYPE_META[type].label}
                    onClick={() => {
                      close();
                      addBlock(type);
                    }}
                  />
                ))}
              </>
            )}
          </Popover>
        )}
      </div>

      <LessonResourcesSection contentItemId={savedItemId} />
    </Card>
  );
}
