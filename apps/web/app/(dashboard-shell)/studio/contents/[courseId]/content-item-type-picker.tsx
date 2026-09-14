"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { ClipboardList, FileText, GitBranch, Headphones, Link2, ListChecks, Puzzle, Sparkles, Video } from "lucide-react";
import { Button, Modal, Popover, PopoverMenuItem } from "@tm/ui";
import type { ContentItemType } from "@/lib/course-api-types";

/** Shared with `curriculum-tab.tsx` — a lesson row shows this icon instead of spelling out its type.
 * Deliberately colorless (inherits `currentColor`) — `PopoverMenuItem` wraps it in its own neutral
 * gray circle, while `curriculum-tab.tsx`'s outline rows wrap it in a per-type colored badge via
 * `TYPE_BADGE_COLOR` below instead, so the same icon reads correctly in both contexts. */
export const TYPE_ICON: Record<ContentItemType, ReactNode> = {
  video: <Video className="h-4 w-4" />,
  article: <FileText className="h-4 w-4" />,
  live_class: <Headphones className="h-4 w-4" />,
  test: <ListChecks className="h-4 w-4" />,
  assignment: <ClipboardList className="h-4 w-4" />,
  external_import: <Link2 className="h-4 w-4" />,
  interactive: <Puzzle className="h-4 w-4" />,
  scenario: <GitBranch className="h-4 w-4" />,
};

/** Per-type badge background/icon color — `curriculum-tab.tsx`'s outline rows only (the module/
 * content-item type picker's own menu keeps `PopoverMenuItem`'s plain neutral icon circle). */
export const TYPE_BADGE_COLOR: Record<ContentItemType, { bg: string; icon: string }> = {
  video: { bg: "bg-blue-50", icon: "text-blue-600" },
  article: { bg: "bg-violet-50", icon: "text-violet-600" },
  live_class: { bg: "bg-emerald-50", icon: "text-emerald-600" },
  test: { bg: "bg-indigo-50", icon: "text-indigo-600" },
  assignment: { bg: "bg-amber-50", icon: "text-amber-600" },
  external_import: { bg: "bg-emerald-50", icon: "text-emerald-600" },
  interactive: { bg: "bg-purple-50", icon: "text-purple-600" },
  scenario: { bg: "bg-teal-50", icon: "text-teal-600" },
};

/** Shared with the course player's curriculum sidebar. */
export const TYPE_LABEL: Record<ContentItemType, string> = {
  video: "Video",
  article: "Article",
  live_class: "Live class",
  test: "Test",
  assignment: "Assignment",
  external_import: "External import",
  interactive: "Interactive",
  scenario: "Scenario",
};

/** The content-item types offered in the "Add Content" picker. Not the full `content_items.type`
 * CHECK (spec 024's data-model.md) — `assignment` and `external_import` are deliberately left off
 * this list (an admin can no longer start one from here), but both remain real, valid types
 * elsewhere (`TYPE_ICON`/`TYPE_LABEL` above still cover them, since an already-existing lesson of
 * either type still needs to render correctly in the curriculum list/edit form). `interactive`/
 * `scenario` are appended conditionally (`supportsInteractiveAuthoring`/`supportsScenarioAuthoring`
 * — `false` for platform-course authoring), not listed here directly. */
const TYPES: ContentItemType[] = ["video", "article", "live_class", "test"];

/**
 * The icon+label rows shared by every "add a lesson" entry point — the module-header "+ Add
 * Content" trigger AND the top-level "Add Content > Lesson" menu — so both show the exact same
 * popover regardless of where they're opened from. "Generate with AI" is a non-functional "coming
 * soon" entry (spec 028 FR-002/FR-017 — no real AI-driven content generation in this spec), same
 * treatment as `create-course-menu.tsx`'s own AI entry.
 */
export function ContentItemTypeMenuItems({
  close,
  onPick,
  onAiPick,
  supportsInteractiveAuthoring = false,
  supportsScenarioAuthoring = false,
}: {
  close: () => void;
  onPick: (type: ContentItemType) => void;
  onAiPick: () => void;
  supportsInteractiveAuthoring?: boolean;
  supportsScenarioAuthoring?: boolean;
}) {
  const types = [
    ...TYPES,
    ...(supportsInteractiveAuthoring ? (["interactive"] as const) : []),
    ...(supportsScenarioAuthoring ? (["scenario"] as const) : []),
  ];
  return (
    <>
      <PopoverMenuItem
        hero
        icon={<Sparkles className="h-4 w-4" />}
        title="Generate with AI"
        subtitle="Draft this lesson's content with AI"
        onClick={() => {
          close();
          onAiPick();
        }}
      />
      {types.map((type) => (
        <PopoverMenuItem
          key={type}
          icon={TYPE_ICON[type]}
          iconClassName={`${TYPE_BADGE_COLOR[type].bg} ${TYPE_BADGE_COLOR[type].icon}`}
          title={TYPE_LABEL[type]}
          onClick={() => {
            close();
            onPick(type);
          }}
        />
      ))}
    </>
  );
}

export function AiContentComingSoonModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="Coming soon">
      <p className="text-sm text-secondary">
        AI-assisted content generation isn&apos;t available yet. For now, pick a content type above to add it manually.
      </p>
      <div className="mt-4 flex justify-end">
        <Button variant="secondary" onClick={onClose}>
          Got it
        </Button>
      </div>
    </Modal>
  );
}

/**
 * The "Add content" picker anchored to the module-header "+ Add Content" trigger (the top-level
 * "Add Content > Lesson" flow reuses `ContentItemTypeMenuItems` directly inside its own popover
 * instead — see `curriculum-tab.tsx` — since it isn't anchored to a per-module button).
 */
export default function ContentItemTypePicker({
  trigger,
  open,
  onOpenChange,
  onPick,
  supportsInteractiveAuthoring,
  supportsScenarioAuthoring,
}: {
  trigger: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (type: ContentItemType) => void;
  supportsInteractiveAuthoring?: boolean;
  supportsScenarioAuthoring?: boolean;
}) {
  const [aiModalOpen, setAiModalOpen] = useState(false);

  return (
    <>
      <Popover trigger={trigger} open={open} onOpenChange={onOpenChange} width={260} align="start">
        {(close) => (
          <ContentItemTypeMenuItems
            close={close}
            onPick={onPick}
            onAiPick={() => setAiModalOpen(true)}
            supportsInteractiveAuthoring={supportsInteractiveAuthoring}
            supportsScenarioAuthoring={supportsScenarioAuthoring}
          />
        )}
      </Popover>

      <AiContentComingSoonModal open={aiModalOpen} onClose={() => setAiModalOpen(false)} />
    </>
  );
}
