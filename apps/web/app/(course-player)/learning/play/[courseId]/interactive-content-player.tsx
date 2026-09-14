"use client";

import { useState } from "react";
import { CheckCircle2, Circle, Eye, MessageSquare, XCircle } from "lucide-react";
import { Badge } from "@tm/ui";
import type { InteractiveBlock } from "@/lib/course-api-types";

/** Matches `player-content.tsx`'s own floor for every non-video lesson type. */
const MIN_HEIGHT = "min-h-[60vh]";

function RevealBlock({ block }: { block: Extract<InteractiveBlock, { type: "reveal" }> }) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="rounded-xl border border-border bg-white p-5">
      <p className="mb-3 font-medium text-primary">{block.prompt}</p>
      {revealed ? (
        <p className="rounded-lg bg-cta/5 p-3 text-sm text-secondary">{block.content}</p>
      ) : (
        <button
          type="button"
          onClick={() => setRevealed(true)}
          className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-2 text-sm font-medium text-primary hover:border-cta/40 hover:bg-cta/5"
        >
          <Eye className="h-4 w-4" />
          Reveal answer
        </button>
      )}
    </div>
  );
}

function MatchingBlock({ block }: { block: Extract<InteractiveBlock, { type: "matching" }> }) {
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState(false);
  const rightOptions = block.pairs.map((p) => p.right);

  return (
    <div className="rounded-xl border border-border bg-white p-5">
      {block.instructions && <p className="mb-3 font-medium text-primary">{block.instructions}</p>}
      <div className="flex flex-col gap-2">
        {block.pairs.map((pair, index) => {
          const isCorrect = checked && answers[index] === pair.right;
          const isWrong = checked && answers[index] !== undefined && answers[index] !== pair.right;
          return (
            <div key={index} className="flex items-center gap-3">
              <span className="w-1/3 text-sm text-secondary">{pair.left}</span>
              <select
                className="field-input flex-1"
                value={answers[index] ?? ""}
                onChange={(e) => {
                  setAnswers((prev) => ({ ...prev, [index]: e.target.value }));
                  setChecked(false);
                }}
              >
                <option value="">Choose a match…</option>
                {rightOptions.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
              {checked && (isCorrect ? <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" /> : isWrong ? <XCircle className="h-4 w-4 shrink-0 text-red-500" /> : null)}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => setChecked(true)}
        disabled={Object.keys(answers).length < block.pairs.length}
        className="btn btn-secondary btn-sm mt-4 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Check answers
      </button>
    </div>
  );
}

function DragDropBlock({ block }: { block: Extract<InteractiveBlock, { type: "drag_drop" }> }) {
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState(false);
  const targets = Array.from(new Set(block.items.map((i) => i.targetLabel)));

  return (
    <div className="rounded-xl border border-border bg-white p-5">
      {block.instructions && <p className="mb-3 font-medium text-primary">{block.instructions}</p>}
      <div className="flex flex-col gap-2">
        {block.items.map((item, index) => {
          const isCorrect = checked && answers[index] === item.targetLabel;
          const isWrong = checked && answers[index] !== undefined && answers[index] !== item.targetLabel;
          return (
            <div key={index} className="flex items-center gap-3">
              <span className="w-1/3 text-sm text-secondary">{item.label}</span>
              <select
                className="field-input flex-1"
                value={answers[index] ?? ""}
                onChange={(e) => {
                  setAnswers((prev) => ({ ...prev, [index]: e.target.value }));
                  setChecked(false);
                }}
              >
                <option value="">Choose a category…</option>
                {targets.map((target) => (
                  <option key={target} value={target}>
                    {target}
                  </option>
                ))}
              </select>
              {checked && (isCorrect ? <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" /> : isWrong ? <XCircle className="h-4 w-4 shrink-0 text-red-500" /> : null)}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => setChecked(true)}
        disabled={Object.keys(answers).length < block.items.length}
        className="btn btn-secondary btn-sm mt-4 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Check answers
      </button>
    </div>
  );
}

/** Ungraded opinion poll — no correct answer, just confirms the learner's pick was registered. Never
 * persisted or aggregated anywhere (this feature's own scoping decision, `interactive-block-schema.ts`). */
function PollBlock({ block }: { block: Extract<InteractiveBlock, { type: "poll" }> }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <div className="rounded-xl border border-border bg-white p-5">
      <p className="mb-3 font-medium text-primary">{block.question}</p>
      <div className="flex flex-col gap-2">
        {block.options.map((option, index) => (
          <button
            key={index}
            type="button"
            onClick={() => setPicked(index)}
            className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm ${picked === index ? "border-cta bg-cta/5 text-primary" : "border-border text-secondary hover:bg-slate-50"}`}
          >
            {picked === index ? <CheckCircle2 className="h-4 w-4 shrink-0 text-cta" /> : <Circle className="h-4 w-4 shrink-0 text-slate-300" />}
            {option}
          </button>
        ))}
      </div>
      {picked !== null && <p className="mt-3 text-xs text-muted">Thanks for sharing your view.</p>}
    </div>
  );
}

/** Deliberately ungraded/local-only — `correctOptionIndex` only drives right/wrong feedback here,
 * never a scored/tracked progress write (this feature's own scoping decision). */
function KnowledgeCheckBlock({ block }: { block: Extract<InteractiveBlock, { type: "knowledge_check" }> }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <div className="rounded-xl border border-border bg-white p-5">
      <p className="mb-3 font-medium text-primary">{block.question}</p>
      <div className="flex flex-col gap-2">
        {block.options.map((option, index) => {
          const isCorrect = index === block.correctOptionIndex;
          const showState = picked !== null;
          return (
            <button
              key={index}
              type="button"
              onClick={() => setPicked(index)}
              disabled={picked !== null}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm disabled:cursor-default ${
                showState && isCorrect
                  ? "border-green-500 bg-green-50 text-green-800"
                  : showState && picked === index
                    ? "border-red-400 bg-red-50 text-red-700"
                    : "border-border text-secondary hover:bg-slate-50"
              }`}
            >
              {showState && isCorrect ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
              ) : showState && picked === index ? (
                <XCircle className="h-4 w-4 shrink-0 text-red-500" />
              ) : (
                <Circle className="h-4 w-4 shrink-0 text-slate-300" />
              )}
              {option}
            </button>
          );
        })}
      </div>
      {picked !== null && block.explanation && <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-secondary">{block.explanation}</p>}
    </div>
  );
}

/** Never submitted or persisted anywhere — a private space for the learner's own thinking (this
 * feature's own scoping decision, `interactive-block-schema.ts`). */
function ReflectionBlock({ block }: { block: Extract<InteractiveBlock, { type: "reflection" }> }) {
  const [text, setText] = useState("");
  return (
    <div className="rounded-xl border border-border bg-white p-5">
      <p className="mb-3 flex items-center gap-2 font-medium text-primary">
        <MessageSquare className="h-4 w-4 text-secondary" />
        {block.prompt}
      </p>
      <textarea
        className="field-input"
        rows={4}
        placeholder="Jot down your thoughts…"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

function InteractiveBlockView({ block }: { block: InteractiveBlock }) {
  switch (block.type) {
    case "reveal":
      return <RevealBlock block={block} />;
    case "matching":
      return <MatchingBlock block={block} />;
    case "drag_drop":
      return <DragDropBlock block={block} />;
    case "poll":
      return <PollBlock block={block} />;
    case "knowledge_check":
      return <KnowledgeCheckBlock block={block} />;
    case "reflection":
      return <ReflectionBlock block={block} />;
  }
}

/** Native learner-facing renderer for `type: "interactive"` content — replaces the earlier
 * self-authored-SCORM-package version. Completion is the generic "Mark as complete" toggle
 * (`course-player-client.tsx`'s `toggleComplete`, unchanged) since none of these 6 block types are
 * graded (`interactive-block-schema.ts`'s own scoping decision) — this component only renders the
 * body prose + blocks, no completion plumbing of its own. */
export default function InteractiveContentPlayer({ body, blocks }: { body?: string; blocks: InteractiveBlock[] }) {
  return (
    <div className={`${MIN_HEIGHT} max-h-[70vh] overflow-y-auto bg-slate-50 p-6`}>
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        {body && (
          <div className="rounded-xl border border-border bg-white p-5">
            <div className="rich-text-content" dangerouslySetInnerHTML={{ __html: body }} />
          </div>
        )}
        {blocks.length === 0 ? (
          <div className="flex items-center justify-center rounded-xl border border-dashed border-border bg-white p-8 text-center text-sm text-muted">
            No interactive content has been added to this lesson yet.
          </div>
        ) : (
          blocks.map((block, index) => <InteractiveBlockView key={index} block={block} />)
        )}
        {blocks.length > 0 && (
          <div className="flex justify-center">
            <Badge variant="success">
              <CheckCircle2 className="mr-1 h-3 w-3" />
              You&apos;ve reached the end of this lesson
            </Badge>
          </div>
        )}
      </div>
    </div>
  );
}
