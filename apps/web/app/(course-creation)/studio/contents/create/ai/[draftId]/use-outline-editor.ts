"use client";

import { useEffect, useRef, useState } from "react";
import { saveOutline, type CourseDraft, type OutlineEdit } from "@/lib/ai-course-drafts";

export type SaveState = "idle" | "saving" | "saved" | "error";

export function toEdit(draft: CourseDraft): OutlineEdit {
  const outline = draft.outline!;
  return structuredClone({
    title: outline.title,
    description: outline.description,
    category: outline.category,
    subcategory: outline.subcategory,
    deliveryMode: outline.deliveryMode,
    duration: outline.duration,
    learningObjectives: outline.learningObjectives,
    requirements: outline.requirements,
    modules: outline.modules,
  });
}

/** What actually gets saved: blank objective/requirement rows are an in-progress "Add" the user hasn't
 * typed into yet, not data — they stay on screen but are never sent (or counted as an unsaved change). */
function payloadOf(outline: OutlineEdit): OutlineEdit {
  const nonBlank = (items: string[]) => items.filter((item) => item.trim() !== "");
  return { ...outline, learningObjectives: nonBlank(outline.learningObjectives), requirements: nonBlank(outline.requirements) };
}

/**
 * The one editable copy of the draft's outline, shared by the Course Overview, Course Objectives and
 * Curriculum tabs (they are views of the same document, so an edit on one tab is never lost by
 * switching to another). Edits autosave to the draft (debounced), and anything still inside the
 * debounce window is flushed when the editor unmounts.
 */
export function useOutlineEditor(subdomain: string, draft: CourseDraft, onSaved?: () => void) {
  const [outline, setOutline] = useState<OutlineEdit>(() => toEdit(draft));
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const lastSaved = useRef(JSON.stringify(payloadOf(outline)));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(outline);
  latest.current = outline;

  async function persist(): Promise<boolean> {
    const sent = payloadOf(latest.current);
    const snapshot = JSON.stringify(sent);
    if (snapshot === lastSaved.current) return true;
    setSaveState("saving");
    try {
      const saved = await saveOutline(subdomain, draft.id, sent);
      lastSaved.current = snapshot;
      // Adopt the keys the server assigned to anything newly added — modules and lessons only, and only
      // if the user hasn't changed anything since, so what they are typing (including a blank row they
      // just added) is never overwritten.
      if (JSON.stringify(payloadOf(latest.current)) === snapshot && saved.outline) {
        const serverModules = toEdit(saved).modules;
        setOutline((prev) => ({ ...prev, modules: serverModules }));
        lastSaved.current = JSON.stringify(payloadOf({ ...latest.current, modules: serverModules }));
      }
      setSaveError(null);
      setSaveState("saved");
      onSaved?.();
      return true;
    } catch (err) {
      setSaveError((err as Error).message);
      setSaveState("error");
      return false;
    }
  }

  useEffect(() => {
    if (JSON.stringify(payloadOf(outline)) === lastSaved.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void persist(), 1200);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outline]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      if (JSON.stringify(payloadOf(latest.current)) !== lastSaved.current) void saveOutline(subdomain, draft.id, payloadOf(latest.current)).catch(() => undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  function patch(update: Partial<OutlineEdit>) {
    setOutline((prev) => ({ ...prev, ...update }));
  }
  function patchModule(mi: number, update: Partial<OutlineEdit["modules"][number]>) {
    setOutline((prev) => ({ ...prev, modules: prev.modules.map((m, i) => (i === mi ? { ...m, ...update } : m)) }));
  }
  function patchLesson(mi: number, li: number, update: Partial<OutlineEdit["modules"][number]["lessons"][number]>) {
    setOutline((prev) => ({
      ...prev,
      modules: prev.modules.map((m, i) => (i === mi ? { ...m, lessons: m.lessons.map((l, j) => (j === li ? { ...l, ...update } : l)) } : m)),
    }));
  }

  return { outline, patch, patchModule, patchLesson, persist, saveState, saveError };
}

export type OutlineEditor = ReturnType<typeof useOutlineEditor>;
