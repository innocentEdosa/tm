"use client";

import { useState } from "react";
import { Badge, Card, Input, RichTextEditor } from "@tm/ui";
import { ChevronDown, ChevronUp, Flag, Plus, Trash2, X } from "lucide-react";
import type { ContentItemTarget, ContentItem, Scenario, ScenarioNode, ScenarioOption } from "@/lib/course-api-types";
import { useAutoSaveContentItem } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, LessonResourcesSection, SectionHeading } from "./lesson-form-sections";

const MAX_NODES = 7;
const MAX_OPTIONS = 3;
const MIN_OPTIONS = 2;
const PREVIEW_LENGTH = 60;

/** `crypto.randomUUID()` throws (not merely `undefined`) in an insecure context — any origin that
 * isn't HTTPS or literally `localhost`, which includes this app's own `*.lvh.me` local-dev tenant
 * subdomains over plain HTTP — see `quiz-form.tsx`'s `localQuestionId()` for the same pattern. These
 * ids are only ever local editor keys (never shown to the admin, never validated server-side), so a
 * low-stakes `Math.random` fallback is all this needs. */
function localId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through to the non-crypto fallback below
    }
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function emptyOption(): ScenarioOption {
  return { id: localId(), label: "", consequence: "", outcomeTier: "acceptable" };
}

function emptyNode(): ScenarioNode {
  return { id: localId(), situation: "", options: [emptyOption(), emptyOption()] };
}

function nodePreview(node: ScenarioNode): string {
  const text = node.situation.trim();
  if (!text) return "Untitled step";
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text;
}

/** One option within a step — mirrors `interactive-content-form.tsx`'s per-block-field cards, plus
 * the one thing a scenario option needs that no interactive block does: a "Leads to" link into
 * another step (or "End the scenario here", which omits `nextNodeId` entirely). `otherNodes`
 * deliberately excludes the option's own parent node — a step's own option can't lead back to
 * itself, sidestepping a trivial self-loop the backend schema itself doesn't forbid but which would
 * never be an intentional choice here. */
function OptionEditor({
  option,
  otherNodes,
  onChange,
  onRemove,
  canRemove,
}: {
  option: ScenarioOption;
  otherNodes: ScenarioNode[];
  onChange: (option: ScenarioOption) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <select className="field-input w-auto" value={option.outcomeTier} onChange={(e) => onChange({ ...option, outcomeTier: e.target.value as ScenarioOption["outcomeTier"] })}>
          <option value="best">Best choice</option>
          <option value="acceptable">Acceptable choice</option>
          <option value="poor">Poor choice</option>
        </select>
        {canRemove && (
          <button type="button" aria-label="Remove choice" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100" onClick={onRemove}>
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
      <Input label="Choice text" value={option.label} onChange={(e) => onChange({ ...option, label: e.target.value })} />
      <div className="mt-2">
        <label className="field-label">Consequence</label>
        <textarea className="field-input" rows={2} value={option.consequence} onChange={(e) => onChange({ ...option, consequence: e.target.value })} />
      </div>
      <div className="mt-2">
        <label className="field-label">Leads to</label>
        <select className="field-input" value={option.nextNodeId ?? ""} onChange={(e) => onChange({ ...option, nextNodeId: e.target.value || undefined })}>
          <option value="">End the scenario here</option>
          {otherNodes.map((n) => (
            <option key={n.id} value={n.id}>
              {nodePreview(n)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

function NodeCard({
  node,
  index,
  total,
  allNodes,
  isStart,
  onChange,
  onMoveUp,
  onMoveDown,
  onDelete,
  onSetStart,
}: {
  node: ScenarioNode;
  index: number;
  total: number;
  allNodes: ScenarioNode[];
  isStart: boolean;
  onChange: (node: ScenarioNode) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
  onSetStart: () => void;
}) {
  const otherNodes = allNodes.filter((n) => n.id !== node.id);

  function updateOption(optIndex: number, option: ScenarioOption) {
    onChange({ ...node, options: node.options.map((o, i) => (i === optIndex ? option : o)) });
  }
  function removeOption(optIndex: number) {
    onChange({ ...node, options: node.options.filter((_, i) => i !== optIndex) });
  }
  function addOption() {
    onChange({ ...node, options: [...node.options, emptyOption()] });
  }

  return (
    <div className="rounded-xl border border-border bg-white p-4">
      <div className="mb-3 flex items-center justify-between gap-3 border-b border-border pb-3">
        {isStart ? (
          <Badge variant="success">
            <Flag className="mr-1 h-3 w-3" />
            Starting step
          </Badge>
        ) : (
          <button type="button" className="cursor-pointer text-xs font-medium text-cta hover:underline" onClick={onSetStart}>
            Set as starting step
          </button>
        )}
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Move step up" disabled={index === 0} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30" onClick={onMoveUp}>
            <ChevronUp className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Move step down" disabled={index === total - 1} className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30" onClick={onMoveDown}>
            <ChevronDown className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Delete step" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-red-50 hover:text-red-600" onClick={onDelete}>
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="mb-3">
        <label className="field-label">Situation</label>
        <textarea className="field-input" rows={3} value={node.situation} onChange={(e) => onChange({ ...node, situation: e.target.value })} placeholder="What's happening at this step?" />
      </div>

      <label className="field-label mb-0!">Choices* — exactly one should be the best choice</label>
      <div className="mt-2 flex flex-col gap-3">
        {node.options.map((option, i) => (
          <OptionEditor key={option.id} option={option} otherNodes={otherNodes} onChange={(o) => updateOption(i, o)} onRemove={() => removeOption(i)} canRemove={node.options.length > MIN_OPTIONS} />
        ))}
      </div>
      {node.options.length < MAX_OPTIONS && (
        <button type="button" className="mt-2 flex w-fit cursor-pointer items-center gap-1.5 text-xs font-medium text-cta hover:underline" onClick={addOption}>
          <Plus className="h-4 w-4" />
          Add choice
        </button>
      )}
    </div>
  );
}

/**
 * The native `scenario` content-item form — a real branching decision tree, the same shape AI
 * generation produces (`scenario-schema.ts`). Autosaves as a draft (no submit/publish button, no lock
 * state) exactly like `article-form.tsx` — `payload.body` (intro prose) and `payload.scenario` are
 * plain jsonb on this `type: "scenario"` content item, rendered and graded by the native
 * learner-facing player (`scenario-content-player.tsx`) rather than a SCORM package. Free to edit at
 * any time, even after a learner has opened the lesson — matching article/video's own lack of a lock
 * state.
 *
 * Every node/option gets a client-generated `crypto.randomUUID()` id — never shown to the admin.
 * Nodes are identified in the UI by a live-truncated preview of their own `situation` text; deleting a
 * node clears any option elsewhere that pointed at it (`nextNodeId` reset to "end the scenario here"),
 * so a dangling reference is never reachable through this editor.
 */
export default function ScenarioContentForm({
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
  const [nodes, setNodes] = useState<ScenarioNode[]>(editingItem?.payload.scenario?.nodes ?? []);
  const [startNodeId, setStartNodeId] = useState(editingItem?.payload.scenario?.startNodeId ?? "");
  const [passingScorePercent, setPassingScorePercent] = useState<number | undefined>(editingItem?.payload.scenario?.passingScorePercent);

  const [titleTouched, setTitleTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;

  function save(next: { title: string; description: string; body: string; nodes: ScenarioNode[]; startNodeId: string; passingScorePercent: number | undefined }) {
    if (!next.title.trim()) return; // don't save while invalid — surfaced as titleError once touched
    const scenario: Scenario | undefined = next.nodes.length > 0 ? { startNodeId: next.startNodeId, nodes: next.nodes, passingScorePercent: next.passingScorePercent } : undefined;
    scheduleSave({
      type: "scenario",
      title: next.title,
      description: next.description || undefined,
      payload: { body: next.body || undefined, scenario },
    });
  }

  function updateNode(index: number, node: ScenarioNode) {
    const next = nodes.map((n, i) => (i === index ? node : n));
    setNodes(next);
    save({ title, description, body, nodes: next, startNodeId, passingScorePercent });
  }

  function moveNode(index: number, direction: -1 | 1) {
    const swapWith = index + direction;
    if (swapWith < 0 || swapWith >= nodes.length) return;
    const next = [...nodes];
    [next[index], next[swapWith]] = [next[swapWith], next[index]];
    setNodes(next);
    save({ title, description, body, nodes: next, startNodeId, passingScorePercent });
  }

  function deleteNode(index: number) {
    const removed = nodes[index];
    const next = nodes.filter((_, i) => i !== index).map((n) => ({ ...n, options: n.options.map((o) => (o.nextNodeId === removed.id ? { ...o, nextNodeId: undefined } : o)) }));
    const nextStart = startNodeId === removed.id ? (next[0]?.id ?? "") : startNodeId;
    setNodes(next);
    setStartNodeId(nextStart);
    save({ title, description, body, nodes: next, startNodeId: nextStart, passingScorePercent });
  }

  function addNode() {
    const node = emptyNode();
    const next = [...nodes, node];
    const nextStart = startNodeId || node.id;
    setNodes(next);
    setStartNodeId(nextStart);
    save({ title, description, body, nodes: next, startNodeId: nextStart, passingScorePercent });
  }

  function setStartNode(id: string) {
    setStartNodeId(id);
    save({ title, description, body, nodes, startNodeId: id, passingScorePercent });
  }

  return (
    <Card className="relative">
      <FormCloseButton onClose={onClose} />

      <LessonDetailsSection
        title={title}
        onTitleChange={(value) => {
          setTitle(value);
          save({ title: value, description, body, nodes, startNodeId, passingScorePercent });
        }}
        onTitleBlur={() => setTitleTouched(true)}
        titleError={titleError}
        description={description}
        onDescriptionChange={(value) => {
          setDescription(value);
          save({ title, description: value, body, nodes, startNodeId, passingScorePercent });
        }}
      />

      <SectionHeading>Lesson Content</SectionHeading>
      <div>
        <label className="field-label" htmlFor="scenario-body">
          Introduction
        </label>
        <RichTextEditor
          id="scenario-body"
          defaultValue={body}
          placeholder="Set the scene before the scenario begins…"
          onChange={(html) => {
            setBody(html);
            save({ title, description, body: html, nodes, startNodeId, passingScorePercent });
          }}
        />
      </div>

      <SectionHeading>Scenario Steps</SectionHeading>
      <div className="flex flex-col gap-3">
        {nodes.map((node, index) => (
          <NodeCard
            key={node.id}
            node={node}
            index={index}
            total={nodes.length}
            allNodes={nodes}
            isStart={node.id === startNodeId}
            onChange={(next) => updateNode(index, next)}
            onMoveUp={() => moveNode(index, -1)}
            onMoveDown={() => moveNode(index, 1)}
            onDelete={() => deleteNode(index)}
            onSetStart={() => setStartNode(node.id)}
          />
        ))}

        {nodes.length < MAX_NODES && (
          <button type="button" className="flex w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-2 text-sm font-medium text-primary hover:border-cta/40 hover:bg-cta/5" onClick={addNode}>
            <Plus className="h-4 w-4" />
            Add a step
          </button>
        )}
      </div>

      <SectionHeading>Passing Score</SectionHeading>
      <Input
        label="Minimum percent to pass (optional, defaults to 70%)"
        type="number"
        min={0}
        max={100}
        value={passingScorePercent ?? ""}
        onChange={(e) => {
          const value = e.target.value === "" ? undefined : Number(e.target.value);
          setPassingScorePercent(value);
          save({ title, description, body, nodes, startNodeId, passingScorePercent: value });
        }}
      />

      <LessonResourcesSection contentItemId={savedItemId} />
    </Card>
  );
}
