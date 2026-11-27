"use client";

import { useEffect, useState } from "react";
import { DndContext, PointerSensor, closestCorners, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Archive, ChevronRight as ChevronRightIcon, ChevronUp, ChevronsDownUp, ChevronsUpDown, Folder, GripVertical, MoreHorizontal, Plus, RefreshCw } from "lucide-react";
import { Badge, Button, Card, Input, Modal, Popover, PopoverMenuItem } from "@tm/ui";
import { generateContent, regenerateOutline, type CourseDraft, type CourseKind, type OutlineEdit } from "@/lib/ai-course-drafts";
import type { ContentItemType } from "@/lib/course-api-types";
import { TYPE_BADGE_COLOR, TYPE_ICON } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-type-picker";
import { FormCloseButton, LessonDetailsSection } from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/lesson-form-sections";
import type { OutlineEditor } from "./use-outline-editor";

type EditModule = OutlineEdit["modules"][number];
type EditLesson = EditModule["lessons"][number];
/** Modules are created and edited in a modal, like the manual outline's module modal. Lessons are not:
 * they open as an inline form where the row is (see `LessonForm`). */
type ModuleModal = { moduleKey: string | null };
/** The lesson form currently open — an existing lesson being edited, or a new one being added. */
type LessonFormState = { moduleKey: string; lessonKey: string; isNew: boolean };

/** The lesson's icon and label follow what it will become in the finished course. */
const CONTENT_TYPE_FOR_KIND: Record<CourseKind, ContentItemType> = { article: "article", video: "video", interactive: "interactive", scenario: "scenario" };
const KIND_LABEL: Record<CourseKind, string> = { article: "Lesson", video: "Video", interactive: "Interactive", scenario: "Scenario" };

/** An id for a module or lesson the user just added — only ever a stable key for drag and drop and React
 * (the server keeps it as the item's key if unique, otherwise assigns its own), never anything
 * security-sensitive. `crypto.randomUUID()` throws or is missing outside a secure context (any origin
 * that isn't HTTPS or `localhost` — which includes the `*.lvh.me` local-dev subdomains over plain
 * HTTP), so the same guarded fallback the quiz form uses applies here. */
function newKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through to the non-crypto fallback below
    }
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function typeFor(lesson: EditLesson, kind: CourseKind): { icon: ContentItemType; label: string } {
  return lesson.kind === "assessment" ? { icon: "test", label: "Quiz" } : { icon: CONTENT_TYPE_FOR_KIND[kind], label: KIND_LABEL[kind] };
}

/**
 * Curriculum tab, before the lessons are written (and when the structure is reopened from the lesson
 * review). Looks and behaves like the manual create page's "Course Outline": a card of tinted module
 * cards holding draggable lesson rows, with "Add Content", collapse-all and per-item menus. The
 * differences are what the AI flow needs: nothing here exists as a course yet, so every change edits
 * the draft's outline (autosaved), and the footer is where the outline is approved for writing.
 */
export function CurriculumEditor({
  subdomain,
  draft,
  editor,
  onRefresh,
  onStartWriting,
  onBack,
}: {
  subdomain: string;
  draft: CourseDraft;
  editor: OutlineEditor;
  onRefresh: () => Promise<unknown>;
  onStartWriting: () => Promise<unknown>;
  /** Set when reopened from the lesson review — the structure can still be edited, but not regenerated. */
  onBack: (() => void) | null;
}) {
  const { outline, patch, persist, saveState, saveError } = editor;
  const kind = draft.kind;
  const modules = outline.modules;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<ModuleModal | null>(null);
  const [lessonForm, setLessonForm] = useState<LessonFormState | null>(null);
  /** A lesson being added that has no title yet. It only joins the outline once it has one, so an empty
   * title never reaches the autosave (which would reject it and block every other edit). */
  const [pending, setPending] = useState<EditLesson | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showRegenerate, setShowRegenerate] = useState(false);
  const [note, setNote] = useState("");
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  // Every module and lesson needs a stable id for drag and drop and React keys. Anything the editor
  // adds is given one up front; this only covers an outline that somehow arrived without them.
  useEffect(() => {
    if (modules.some((m) => !m.key || m.lessons.some((l) => !l.key))) {
      patch({ modules: modules.map((m) => ({ ...m, key: m.key ?? newKey(), lessons: m.lessons.map((l) => ({ ...l, key: l.key ?? newKey() })) })) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasWrittenLessons = Object.keys(draft.lessons).length > 0;
  const lessonCount = modules.reduce((sum, m) => sum + m.lessons.length, 0);
  const quizCount = modules.reduce((sum, m) => sum + m.lessons.filter((l) => l.kind === "assessment").length, 0);
  const allCollapsed = modules.length > 0 && modules.every((m) => collapsed.has(m.key!));

  function setModules(next: EditModule[]) {
    patch({ modules: next });
  }
  function updateModule(moduleKey: string, update: Partial<EditModule>) {
    setModules(modules.map((m) => (m.key === moduleKey ? { ...m, ...update } : m)));
  }
  function updateLesson(moduleKey: string, lessonKey: string, update: Partial<EditLesson>) {
    setModules(modules.map((m) => (m.key === moduleKey ? { ...m, lessons: m.lessons.map((l) => (l.key === lessonKey ? { ...l, ...update } : l)) } : m)));
  }
  function deleteLesson(moduleKey: string, lessonKey: string) {
    setModules(modules.map((m) => (m.key === moduleKey ? { ...m, lessons: m.lessons.filter((l) => l.key !== lessonKey) } : m)));
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (activeId === overId) return;
    setActionError(null);

    const moduleOfLesson = (lessonKey: string) => modules.find((m) => m.lessons.some((l) => l.key === lessonKey));
    const isModule = (id: string) => modules.some((m) => m.key === id);

    // A module dragged over a lesson lands at that lesson's module.
    if (isModule(activeId)) {
      const targetKey = isModule(overId) ? overId : moduleOfLesson(overId)?.key;
      if (!targetKey) return;
      const from = modules.findIndex((m) => m.key === activeId);
      const to = modules.findIndex((m) => m.key === targetKey);
      if (from !== -1 && to !== -1) setModules(arrayMove(modules, from, to));
      return;
    }

    const source = moduleOfLesson(activeId);
    if (!source) return;
    // Dropped on a module's own card: goes to the end of that module. On a lesson: takes its place.
    const target = isModule(overId) ? modules.find((m) => m.key === overId) : moduleOfLesson(overId);
    if (!target) return;

    if (source.key === target.key) {
      const from = source.lessons.findIndex((l) => l.key === activeId);
      const to = source.lessons.findIndex((l) => l.key === overId);
      if (to !== -1) updateModule(source.key!, { lessons: arrayMove(source.lessons, from, to) });
      return;
    }
    if (source.lessons.length <= 1) {
      setActionError("A module needs at least one lesson — add another to it before moving this one.");
      return;
    }
    const moving = source.lessons.find((l) => l.key === activeId)!;
    const insertAt = isModule(overId) ? target.lessons.length : target.lessons.findIndex((l) => l.key === overId);
    const nextTarget = [...target.lessons];
    nextTarget.splice(insertAt === -1 ? nextTarget.length : insertAt, 0, moving);
    setModules(
      modules.map((m) => {
        if (m.key === source.key) return { ...m, lessons: m.lessons.filter((l) => l.key !== activeId) };
        if (m.key === target.key) return { ...m, lessons: nextTarget };
        return m;
      }),
    );
  }

  function submitModal(values: { title: string; description: string; firstLessonTitle?: string }) {
    if (!modal) return;
    if (modal.moduleKey) {
      updateModule(modal.moduleKey, { title: values.title, description: values.description });
    } else {
      setModules([...modules, { key: newKey(), title: values.title, description: values.description, lessons: [{ key: newKey(), title: values.firstLessonTitle ?? "", description: "", kind: "content" }] }]);
    }
    setModal(null);
  }

  function openAddLesson(moduleKey: string, lessonKind: EditLesson["kind"]) {
    const moduleTitle = modules.find((m) => m.key === moduleKey)?.title ?? "";
    const lesson: EditLesson = { key: newKey(), title: lessonKind === "assessment" ? `Knowledge check: ${moduleTitle}` : "", description: "", kind: lessonKind };
    // A quiz comes with a sensible title, so it can join the outline straight away; a lesson waits for one.
    if (lesson.title.trim()) {
      updateModule(moduleKey, { lessons: [...(modules.find((m) => m.key === moduleKey)?.lessons ?? []), lesson] });
      setPending(null);
    } else {
      setPending(lesson);
    }
    setLessonForm({ moduleKey, lessonKey: lesson.key!, isNew: true });
  }

  function changeLesson(moduleKey: string, lessonKey: string, values: { title: string; description: string }) {
    const inOutline = modules.find((m) => m.key === moduleKey)?.lessons.some((l) => l.key === lessonKey);
    if (inOutline) {
      updateLesson(moduleKey, lessonKey, values);
    } else if (pending) {
      const next = { ...pending, ...values };
      if (next.title.trim()) {
        updateModule(moduleKey, { lessons: [...(modules.find((m) => m.key === moduleKey)?.lessons ?? []), next] });
        setPending(null);
      } else {
        setPending(next);
      }
    }
  }

  function closeLessonForm() {
    setPending(null);
    setLessonForm(null);
  }

  async function startWriting() {
    setActionError(null);
    setBusy(true);
    try {
      if (!(await persist())) return;
      try {
        await generateContent(subdomain, draft.id);
      } catch (err) {
        // Nothing new to write (only renames/reordering) is fine — go straight back to the lessons.
        if (!/already been written/i.test((err as Error).message)) throw err;
      }
      await onStartWriting();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function regenerate() {
    setActionError(null);
    setBusy(true);
    try {
      await regenerateOutline(subdomain, draft.id, note);
      setShowRegenerate(false);
      setNote("");
      await onRefresh();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pb-28">
      <Card className="p-6">
        <div className="mb-4 flex items-start justify-between">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-secondary" aria-hidden="true">
              <Archive className="h-4.5 w-4.5" />
            </span>
            <div>
              <h2 className="text-lg font-semibold text-primary">Course Outline</h2>
              <p className="text-sm text-muted">Build your course content by creating modules and lessons.</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {modules.length > 0 && (
              <button
                type="button"
                aria-label={allCollapsed ? "Expand all modules" : "Collapse all modules"}
                title={allCollapsed ? "Expand all" : "Collapse all"}
                onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(modules.map((m) => m.key!)))}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-border text-secondary hover:bg-slate-50 hover:text-primary"
              >
                {allCollapsed ? <ChevronsUpDown className="h-4 w-4 rotate-45" /> : <ChevronsDownUp className="h-4 w-4 rotate-45" />}
              </button>
            )}
            <Popover
              width={220}
              trigger={
                <Button size="sm">
                  <Plus className="h-4 w-4" />
                  Add Content
                </Button>
              }
            >
              {(close) => (
                <PopoverMenuItem
                  icon={<Folder className="h-4 w-4" />}
                  iconClassName="bg-cta/10 text-cta"
                  title="Module"
                  onClick={() => {
                    close();
                    setModal({ moduleKey: null });
                  }}
                />
              )}
            </Popover>
          </div>
        </div>

        {!onBack && !hasWrittenLessons && (
          <p className="mb-4 rounded-lg bg-slate-50 px-4 py-3 text-sm text-secondary">
            Here&apos;s the proposed structure. You can rename, reorder, add, or remove anything. Lessons will only be created once you approve the structure.
          </p>
        )}
        {onBack && <p className="mb-4 rounded-lg bg-slate-50 px-4 py-3 text-sm text-secondary">Lessons you add are written when you continue; existing lessons keep their content.</p>}

        <DndContext sensors={sensors} collisionDetection={closestCorners} onDragEnd={handleDragEnd}>
          <SortableContext items={modules.map((m) => m.key!)} strategy={verticalListSortingStrategy}>
            <ul>
              {modules.map((module) => (
                <SortableModule
                  key={module.key}
                  module={module}
                  kind={kind}
                  collapsed={collapsed.has(module.key!)}
                  canDelete={modules.length > 1}
                  onToggleCollapse={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(module.key!)) next.delete(module.key!);
                      else next.add(module.key!);
                      return next;
                    })
                  }
                  onRename={(title) => updateModule(module.key!, { title })}
                  onEdit={() => setModal({ moduleKey: module.key! })}
                  onDelete={() => setModules(modules.filter((m) => m.key !== module.key))}
                  onAdd={(lessonKind) => openAddLesson(module.key!, lessonKind)}
                  onEditLesson={(lessonKey) => {
                    setPending(null);
                    setLessonForm({ moduleKey: module.key!, lessonKey, isNew: false });
                  }}
                  openForm={lessonForm?.moduleKey === module.key ? lessonForm : null}
                  pending={pending}
                  onChangeLesson={(lessonKey, values) => changeLesson(module.key!, lessonKey, values)}
                  onCloseLessonForm={closeLessonForm}
                  onDeleteLesson={(lessonKey) => deleteLesson(module.key!, lessonKey)}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      </Card>

      {!onBack && !hasWrittenLessons && (
        // The card only appears once the form is open; collapsed, it is just a line of text with a link.
        <section className={showRegenerate ? "mt-6 rounded-lg border border-border bg-white p-5" : "mt-5 px-1"}>
          {showRegenerate ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm font-semibold text-primary">Ask for a different outline</p>
              <p className="text-sm text-muted">Your outline will be completely regenerated using your answers, including the course details, objectives, and curriculum. This will replace the existing outline and any edits you&apos;ve made.</p>
              <textarea className="field-input" rows={2} placeholder="Optional — e.g. “Fewer modules, add a module on de-escalation phrases”" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => setShowRegenerate(false)} disabled={busy}>
                  Cancel
                </Button>
                <Button size="sm" onClick={regenerate} isLoading={busy}>
                  Regenerate outline
                </Button>
              </div>
            </div>
          ) : (
            <p className="flex flex-wrap items-center gap-x-2 text-sm text-secondary">
              Not quite right?
              <button type="button" className="flex cursor-pointer items-center gap-1.5 font-medium text-cta hover:underline" onClick={() => setShowRegenerate(true)}>
                <RefreshCw className="h-4 w-4" />
                Regenerate the outline
              </button>
            </p>
          )}
        </section>
      )}

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-8 py-3">
          <div className="min-w-0 text-sm">
            <p className="text-secondary">
              {modules.length} modules · {lessonCount - quizCount} lessons{quizCount > 0 ? ` · ${quizCount} ${quizCount === 1 ? "quiz" : "quizzes"}` : ""}
              <span className="ml-3 text-xs text-muted">{saveState === "saving" ? "Saving…" : saveState === "saved" ? "All changes saved" : ""}</span>
            </p>
            {(saveError || actionError) && <p className="text-xs text-red-600">{actionError ?? saveError}</p>}
          </div>
          <div className="flex items-center gap-3">
            {onBack && (
              <Button variant="secondary" onClick={async () => ((await persist()) ? onBack() : undefined)} disabled={busy}>
                Back to lessons
              </Button>
            )}
            <Button onClick={startWriting} isLoading={busy} disabled={busy || lessonCount === 0}>
              {onBack ? "Save & continue" : "Create lesson content"}
            </Button>
          </div>
        </div>
      </div>

      <ModuleFormModal
        key={modal ? (modal.moduleKey ?? "new") : "closed"}
        open={modal !== null}
        initial={modal?.moduleKey ? (modules.find((m) => m.key === modal.moduleKey) ?? null) : null}
        onSubmit={submitModal}
        onClose={() => setModal(null)}
      />
    </div>
  );
}

function SortableModule({
  module,
  kind,
  collapsed,
  canDelete,
  onToggleCollapse,
  onRename,
  onEdit,
  onDelete,
  onAdd,
  onEditLesson,
  onDeleteLesson,
  openForm,
  pending,
  onChangeLesson,
  onCloseLessonForm,
}: {
  module: EditModule;
  kind: CourseKind;
  collapsed: boolean;
  canDelete: boolean;
  onToggleCollapse: () => void;
  onRename: (title: string) => void;
  onEdit: () => void;
  onDelete: () => void;
  onAdd: (lessonKind: EditLesson["kind"]) => void;
  onEditLesson: (lessonKey: string) => void;
  onDeleteLesson: (lessonKey: string) => void;
  /** The lesson form open in THIS module, if any. */
  openForm: LessonFormState | null;
  pending: EditLesson | null;
  onChangeLesson: (lessonKey: string, values: { title: string; description: string }) => void;
  onCloseLessonForm: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: module.key! });
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(module.title);
  // The module's lessons, plus the one being added that has no title yet (it renders last, as it will once saved).
  const rows = pending && openForm?.lessonKey === pending.key ? [...module.lessons, pending] : module.lessons;

  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={`mb-4 ${isDragging ? "opacity-40" : ""}`}>
      {/* `!` makes these win over the card's own padding/radius — same reason as the manual outline. */}
      <Card className="rounded-lg! border-cta/20! bg-cta/5! px-4! py-3!">
        <div className="flex items-center justify-between">
          <div {...(editingTitle ? {} : { ...attributes, ...listeners })} className={`flex min-w-0 items-center gap-2 ${editingTitle ? "" : "cursor-grab"}`}>
            <Folder className="h-4 w-4 shrink-0 text-cta" />
            {editingTitle ? (
              <Input
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => {
                  onRename(titleDraft);
                  setEditingTitle(false);
                }}
                autoFocus
              />
            ) : (
              <p
                className="flex items-baseline gap-1.5 font-semibold"
                onDoubleClick={() => {
                  setTitleDraft(module.title);
                  setEditingTitle(true);
                }}
              >
                {module.title || <span className="text-muted">Untitled module</span>}
                <span className="text-xs font-normal text-muted">
                  ({module.lessons.length} lesson{module.lessons.length === 1 ? "" : "s"})
                </span>
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <Popover
              width={220}
              trigger={
                <button type="button" className="flex cursor-pointer items-center gap-1 text-sm font-medium text-cta hover:underline">
                  <Plus className="h-4 w-4" />
                  Add Content
                </button>
              }
            >
              {(close) => (
                <>
                  <PopoverMenuItem
                    icon={TYPE_ICON[CONTENT_TYPE_FOR_KIND[kind]]}
                    iconClassName={`${TYPE_BADGE_COLOR[CONTENT_TYPE_FOR_KIND[kind]].bg} ${TYPE_BADGE_COLOR[CONTENT_TYPE_FOR_KIND[kind]].icon}`}
                    title={KIND_LABEL[kind]}
                    onClick={() => {
                      close();
                      onAdd("content");
                    }}
                  />
                  <PopoverMenuItem
                    icon={TYPE_ICON.test}
                    iconClassName={`${TYPE_BADGE_COLOR.test.bg} ${TYPE_BADGE_COLOR.test.icon}`}
                    title="Quiz"
                    onClick={() => {
                      close();
                      onAdd("assessment");
                    }}
                  />
                </>
              )}
            </Popover>
            <Popover
              width={180}
              trigger={
                <button type="button" aria-label="Module actions" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100">
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              }
            >
              {(close) => (
                <>
                  <button
                    type="button"
                    className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
                    onClick={() => {
                      close();
                      onEdit();
                    }}
                  >
                    Edit module
                  </button>
                  {canDelete && (
                    <button
                      type="button"
                      className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                      onClick={() => {
                        close();
                        onDelete();
                      }}
                    >
                      Delete module
                    </button>
                  )}
                </>
              )}
            </Popover>
            <button type="button" aria-label={collapsed ? "Expand module" : "Collapse module"} className="cursor-pointer rounded p-1 text-secondary hover:bg-slate-100" onClick={onToggleCollapse}>
              {collapsed ? <ChevronRightIcon className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {!collapsed && (
          <div className="mt-3 ml-4 border-l-2 border-cta/20 pl-4">
            <SortableContext items={module.lessons.map((l) => l.key!)} strategy={verticalListSortingStrategy}>
              <ul>
                {rows.map((lesson) =>
                  openForm?.lessonKey === lesson.key ? (
                    // Edit — or add — opens in place of the row, like the manual outline. One list for both a
                    // saved lesson and a not-yet-titled one, keyed by the lesson, so the form keeps its focus
                    // when a new lesson gets its first character and joins the outline.
                    <li key={lesson.key} className="mb-2">
                      <LessonForm lesson={lesson} discardable={lesson.key === pending?.key} onChange={(values) => onChangeLesson(lesson.key!, values)} onClose={onCloseLessonForm} />
                    </li>
                  ) : (
                    <SortableLesson key={lesson.key} lesson={lesson} kind={kind} canDelete={module.lessons.length > 1} onEdit={() => onEditLesson(lesson.key!)} onDelete={() => onDeleteLesson(lesson.key!)} />
                  ),
                )}
              </ul>
            </SortableContext>
          </div>
        )}
      </Card>
    </li>
  );
}

function SortableLesson({ lesson, kind, canDelete, onEdit, onDelete }: { lesson: EditLesson; kind: CourseKind; canDelete: boolean; onEdit: () => void; onDelete: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: lesson.key! });
  const type = typeFor(lesson, kind);
  const color = TYPE_BADGE_COLOR[type.icon];
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`surface-card mb-2 flex items-center justify-between gap-3 rounded-lg! px-3! py-2.5! ${isDragging ? "opacity-40" : ""}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span {...attributes} {...listeners} className="flex shrink-0 cursor-grab touch-none items-center justify-center text-muted" aria-hidden="true">
          <GripVertical className="h-4 w-4" />
        </span>
        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${color.bg} ${color.icon}`} aria-hidden="true">
          {TYPE_ICON[type.icon]}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-primary">{lesson.title || <span className="text-muted">Untitled</span>}</p>
          {lesson.description && <p className="truncate text-xs text-muted">{lesson.description}</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Badge variant="neutral">{type.label}</Badge>
        <Popover
          width={170}
          trigger={
            <button type="button" aria-label="Lesson actions" className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-slate-100">
              <MoreHorizontal className="h-4 w-4" />
            </button>
          }
        >
          {(close) => (
            <>
              <button
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-secondary hover:bg-slate-50 hover:text-primary"
                onClick={() => {
                  close();
                  onEdit();
                }}
              >
                Edit
              </button>
              {canDelete && (
                <button
                  type="button"
                  className="block w-full cursor-pointer px-3 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                  onClick={() => {
                    close();
                    onDelete();
                  }}
                >
                  Delete
                </button>
              )}
            </>
          )}
        </Popover>
      </div>
    </li>
  );
}

/** The inline lesson form — the manual outline's own Lesson Details section (same Title and Description
 * inputs, same corner close button), shown where the lesson's row was. Every keystroke is applied to the
 * outline and autosaved, so there is nothing to confirm; the X just closes it. */
function LessonForm({
  lesson,
  discardable,
  onChange,
  onClose,
}: {
  lesson: EditLesson;
  /** True for a lesson being added that isn't in the outline yet — closing it just drops it. */
  discardable: boolean;
  onChange: (values: { title: string; description: string }) => void;
  onClose: () => void;
}) {
  const [touched, setTouched] = useState(false);
  const titleError = touched && !lesson.title.trim() ? "Title is required" : undefined;
  return (
    <Card className="relative">
      <FormCloseButton
        onClose={() => {
          // A lesson already in the outline can't be left without a title (it couldn't be saved).
          if (!discardable && !lesson.title.trim()) return setTouched(true);
          onClose();
        }}
      />
      <LessonDetailsSection
        title={lesson.title}
        onTitleChange={(title) => onChange({ title, description: lesson.description })}
        onTitleBlur={() => setTouched(true)}
        titleError={titleError}
        description={lesson.description}
        onDescriptionChange={(description) => onChange({ title: lesson.title, description })}
        descriptionPlaceholder={lesson.kind === "assessment" ? "What this quiz covers" : "What this lesson teaches — the AI uses this as its brief"}
      />
    </Card>
  );
}

/** The module modal — Title / Description in the same shape as the manual outline's module modal. A new
 * module also asks for its first lesson, since a module with no lessons can't be written. Remounted (via
 * `key`) for each target so its fields always start fresh. */
function ModuleFormModal({
  open,
  initial,
  onSubmit,
  onClose,
}: {
  open: boolean;
  initial: { title: string; description: string } | null;
  onSubmit: (values: { title: string; description: string; firstLessonTitle?: string }) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [firstLessonTitle, setFirstLessonTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const isNew = !initial;

  if (!open) return null;

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) return setError("Give the module a title.");
    if (isNew && !firstLessonTitle.trim()) return setError("Give the module's first lesson a title.");
    onSubmit({ title: title.trim(), description: description.trim(), firstLessonTitle: firstLessonTitle.trim() });
  }

  return (
    <Modal open onClose={onClose} title={isNew ? "New Module" : "Edit Module"}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {error && <p className="banner-error">{error}</p>}
        <Input label="Title" placeholder="Module Name" value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus />
        <div>
          <label className="field-label" htmlFor="module-form-description">
            Description
          </label>
          <textarea id="module-form-description" className="field-input" rows={3} placeholder="What this module covers" value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        {isNew && <Input label="First lesson" placeholder="Lesson name" value={firstLessonTitle} onChange={(e) => setFirstLessonTitle(e.target.value)} required />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit">{isNew ? "Create Module" : "Save Changes"}</Button>
        </div>
      </form>
    </Modal>
  );
}
