"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  closestCenter,
  useSensor,
  useSensors,
  PointerSensor,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Card, Button, Drawer, Input, Popover, PopoverMenuItem } from "@tm/ui";
import {
  GripVertical,
  Plus,
  Search,
  ListChecks,
  BarChart3,
  CircleCheck,
  ToggleLeft,
  Lightbulb,
  PenLine,
  Settings as SettingsIcon,
  MoreHorizontal,
  Copy,
  Trash2,
} from "lucide-react";
import { type ContentItemTarget, type ContentItemType, type ContentItem, type AssessmentQuestion, type AssessmentQuestionType, type TenantFile } from "@/lib/course-api-types";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import { useOptionalSubdomain } from "@/lib/subdomain-context";
import { tenantFetch } from "@/lib/tenant-api-client";
import { useAutoSaveContentItem, type AutoSaveStatus } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, SectionHeading } from "./lesson-form-sections";
import AssessmentImagePanel from "./assessment-image-panel";
import QuestionEditorPanel, { QUESTION_TYPE_LABELS, emptyQuestion } from "./quiz-question-editor";
import BusinessObjectiveSelect from "./business-objective-select";
import QuizResultsPanel from "./quiz-results-panel";
import ResultScreenSection from "./quiz-result-screen-section";
import SettingsTab from "../settings-tab";

/** `crypto.randomUUID()` throws (not merely `undefined`) in an insecure context — any origin that
 * isn't HTTPS or literally `localhost`, which includes this app's own `*.lvh.me` local-dev tenant
 * subdomains over plain HTTP. A client-generated id here is only ever a placeholder anyway (the
 * server's `normalizeAssessmentQuestions` assigns the permanent one on save), so a low-stakes
 * `Math.random` fallback is all this needs — never used for anything security-sensitive. */
function localQuestionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through to the non-crypto fallback below
    }
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Wrapped in `React.memo` — `onSelect` takes the row's own `id` (rather than being pre-bound) so a
 * stable setter (e.g. `setSelectedQuestionId` directly) can be passed straight through as a prop
 * without a fresh per-row closure defeating the memo on every unrelated re-render. */
const QuestionRow = memo(function QuestionRow({
  question,
  index,
  selected,
  onSelect,
}: {
  question: AssessmentQuestion;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: question.id ?? String(index) });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={isDragging ? "opacity-40" : ""}>
      <button
        type="button"
        onClick={() => onSelect(question.id!)}
        className={`mb-2 flex w-full items-start gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors ${
          selected ? "border-cta bg-cta/5" : "border-border bg-white hover:bg-slate-50"
        }`}
      >
        <span {...attributes} {...listeners} onClick={(e) => e.stopPropagation()} className="mt-0.5 flex h-6 w-6 shrink-0 cursor-grab items-center justify-center text-disabled">
          <GripVertical className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-primary">
            {index + 1}. {question.text || <span className="text-muted italic">Untitled question</span>}
          </p>
          <span className="text-xs text-muted">{QUESTION_TYPE_LABELS[question.type]}</span>
        </div>
      </button>
    </li>
  );
});

/** The full-height sidebar's own row style — a flat list (hairline dividers, no per-row card border)
 * with a numbered title, type label, and a "..." menu (Duplicate/Delete), matching the reference
 * layout the standalone assessment editor's Questions tab now uses instead of `QuestionRow` above
 * (which the course-nested curriculum editor keeps using, unchanged). */
const SidebarQuestionRow = memo(function SidebarQuestionRow({
  question,
  index,
  selected,
  onSelect,
  onDuplicate,
  onDelete,
}: {
  question: AssessmentQuestion;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: question.id ?? String(index) });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={`group border-b border-border ${isDragging ? "opacity-40" : ""}`}>
      <div className={`flex items-start gap-1.5 py-3 pr-2 pl-4 ${selected ? "bg-cta/5" : "hover:bg-slate-50"}`}>
        <span
          {...attributes}
          {...listeners}
          className="mt-0.5 flex h-5 w-4 shrink-0 cursor-grab items-center justify-center text-disabled opacity-0 group-hover:opacity-100"
          aria-label="Drag to reorder"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </span>
        <button type="button" onClick={() => onSelect(question.id!)} className="min-w-0 flex-1 cursor-pointer text-left">
          <p className="flex gap-1 truncate text-sm font-medium text-primary">
            <span className="shrink-0 text-muted">{index + 1}.</span>
            <span className="truncate">{question.text || <span className="text-muted italic">Untitled question</span>}</span>
          </p>
          <span className="mt-0.5 flex items-center gap-1 text-xs text-muted">
            {QUESTION_TYPE_ICONS[question.type]}
            {QUESTION_TYPE_LABELS[question.type]}
          </span>
        </button>
        <Popover
          align="end"
          width={160}
          trigger={
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-disabled hover:bg-slate-100 hover:text-secondary">
              <MoreHorizontal className="h-4 w-4" />
            </span>
          }
        >
          {(close) => (
            <>
              <PopoverMenuItem
                icon={<Copy className="h-4 w-4" />}
                title="Duplicate"
                onClick={() => {
                  onDuplicate(question.id!);
                  close();
                }}
              />
              <PopoverMenuItem
                icon={<Trash2 className="h-4 w-4" />}
                title="Delete"
                onClick={() => {
                  onDelete(question.id!);
                  close();
                }}
              />
            </>
          )}
        </Popover>
      </div>
    </li>
  );
});

export type QuizFormTab = "details" | "questions" | "results";
type Tab = QuizFormTab;

const QUESTION_TYPE_ICONS: Record<AssessmentQuestionType, React.ReactNode> = {
  multiple_choice: <CircleCheck className="h-4 w-4" />,
  true_false: <ToggleLeft className="h-4 w-4" />,
  scenario: <Lightbulb className="h-4 w-4" />,
  fill_in_blank: <PenLine className="h-4 w-4" />,
};

/**
 * Quiz & Assessment Module — the real question-builder replacing `test`'s share of
 * `test-assignment-form.tsx`'s placeholder shell (`assignment` stays on that placeholder unchanged).
 * Same autosave-as-draft shell as every other lesson form (`useAutoSaveContentItem`), extended with a
 * tabbed body: Questions (drag-reorder sidebar + an always-expanded inline editor per question,
 * `QuestionEditorPanel`), and — once the quiz is saved — Results (the admin roster/score dashboard,
 * `QuizResultsPanel`). Everything else (pass score / time limit / attempts, Result Screen's custom
 * Passed/Failed messages, the optional Business Objective link, and the Assignment audience editor)
 * lives in one consolidated Settings Drawer instead of its own tab — see `settingsDrawerOpen` below.
 */
export default function QuizForm({
  courseId,
  target,
  onClose,
  onCreated,
  editingItem,
  canManage = true,
  settingsDrawerOpen: controlledSettingsDrawerOpen,
  onSettingsDrawerOpenChange,
  tab: controlledTab,
  onTabChange,
  questionsSidebarTopOffsetPx = 0,
  questionsSidebarBottomOffsetPx = 0,
  saveNowRef,
  onSaveStatusChange,
  contentItemImageUrl = null,
}: {
  courseId: string;
  target: ContentItemTarget;
  onClose: () => void;
  onCreated?: (id: string) => void;
  editingItem?: ContentItem;
  /** Gates the Assignment section's audience editor to read-only, mirroring every other manage/view
   * split in this app. Defaults to `true` — a caller that doesn't pass it (the course-nested
   * curriculum editor, which has no separate view-only mode of its own) only ever renders this form
   * for someone who already has course.manage. */
  canManage?: boolean;
  /** Lets a parent with its own header (the standalone assessment fullscreen editor's Settings gear)
   * drive this Drawer from outside. Omit both props for the default uncontrolled behavior — this
   * form then opens it itself via its own "Settings" button (the course-nested curriculum editor has
   * no such header to delegate to). Either way it's the one Drawer: passing score/time limit/
   * attempts plus the Assignment audience editor — replacing what used to be a "Settings" tab
   * alongside Questions/Result Screen/Business objective/Results. */
  settingsDrawerOpen?: boolean;
  onSettingsDrawerOpenChange?: (open: boolean) => void;
  /** Lets a parent with its own header (the standalone assessment fullscreen editor's Details/
   * Questions/Results tab row) drive which tab is showing from outside, instead of this form
   * rendering its own tab bar. Omit both for the default uncontrolled behavior — this form then
   * renders its own Questions/Results tab bar with Lesson Details always shown above it (the
   * course-nested curriculum editor has no header to delegate to, and was never asked to gain a
   * "Details" tab of its own). */
  tab?: QuizFormTab;
  onTabChange?: (tab: QuizFormTab) => void;
  /** Pixel height of the parent's own sticky header (back button/title/actions + Details/Questions/
   * Results tab row) — only meaningful together with a controlled `tab`. Since that header is
   * `position: sticky` (in normal flow, reserving its own space), the Questions tab's two columns just
   * need their height capped to `calc(100vh - this offset)` so they fill the remaining viewport and
   * scroll internally, rather than running long and pushing the header (or the page) around. Defaults
   * to 0 (no offset needed when uncontrolled — this form renders inline, with no sibling header of its
   * own to account for). */
  questionsSidebarTopOffsetPx?: number;
  /** Pixel height of the parent's own floating *footer* (the standalone assessment fullscreen editor's
   * Save/Publish bar). That footer is `position: fixed` and simply overlays the tail end of the
   * Questions tab's two columns rather than them reserving space for it, so this is applied as
   * `padding-bottom` on the question list itself — otherwise the last question(s) scroll to a position
   * underneath the footer with no way to scroll further and reveal them. Defaults to 0 (no footer to
   * account for when uncontrolled). */
  questionsSidebarBottomOffsetPx?: number;
  /** Lets a parent with its own header (the standalone assessment fullscreen editor's Continue/Publish
   * buttons) trigger an immediate, non-debounced save from outside, and reflect this form's save
   * status in its own header — this form itself shows no save-status text either way (autosave is
   * silent). Returns the save's own promise so a caller that also changes `status` in a separate
   * request (Publish) can `await` this first — see the assignment site's own doc comment for why that
   * ordering matters. Omit both for the default uncontrolled behavior — autosave alone, as before. */
  saveNowRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  onSaveStatusChange?: (status: AutoSaveStatus) => void;
  /** The standalone assessment fullscreen editor's own cover image (Details tab), resolved server-side
   * from this content item's `content_item_image` attachment — the parent already fetches this quiz's
   * full row (which carries it) for its own header, so it's simplest passed straight through rather
   * than refetched here. `null`/omitted (the default) for the uncontrolled, course-nested case, which
   * has no image field of its own. */
  contentItemImageUrl?: string | null;
}) {
  const api = useCourseEditorApi();
  const subdomain = useOptionalSubdomain();
  const [title, setTitle] = useState(editingItem?.title ?? "");
  const [description, setDescription] = useState(editingItem?.description ?? "");
  const [questions, setQuestions] = useState<AssessmentQuestion[]>(editingItem?.payload.questions ?? []);
  const [settings, setSettings] = useState(editingItem?.payload.settings ?? {});
  const [businessObjective, setBusinessObjective] = useState<{ id: string; title: string } | null>(null);
  const [internalTab, setInternalTab] = useState<Tab>("questions");
  const tab = controlledTab ?? internalTab;
  const setTab = onTabChange ?? setInternalTab;
  const [internalSettingsDrawerOpen, setInternalSettingsDrawerOpen] = useState(false);
  const settingsDrawerOpen = controlledSettingsDrawerOpen ?? internalSettingsDrawerOpen;
  const setSettingsDrawerOpen = onSettingsDrawerOpenChange ?? setInternalSettingsDrawerOpen;

  // One-shot hydration of the already-linked objective's title (the content item only carries its
  // id) — deliberately not `enabled` on `businessObjective === null`, which would also fire (and
  // undo) after the user explicitly clears the link via `saveBusinessObjective(null)`.
  const existingObjectiveId = editingItem?.businessObjectiveId ?? null;
  const existingObjectiveQuery = useQuery({
    queryKey: ["quiz-linked-business-objective", existingObjectiveId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: { id: string; title: string } }>(`/business-objectives/${existingObjectiveId}`, { subdomain: subdomain! });
      return data;
    },
    enabled: !!existingObjectiveId && !!subdomain,
  });
  const [hydratedObjective, setHydratedObjective] = useState(false);
  useEffect(() => {
    if (existingObjectiveQuery.data && !hydratedObjective) {
      setBusinessObjective({ id: existingObjectiveQuery.data.id, title: existingObjectiveQuery.data.title });
      setHydratedObjective(true);
    }
  }, [existingObjectiveQuery.data, hydratedObjective]);
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(questions[0]?.id ?? null);
  const [questionSearch, setQuestionSearch] = useState("");

  const { status, savedItemId, scheduleSave, flushSave } = useAutoSaveContentItem(courseId, target, onCreated, editingItem?.id);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  // Assessment Builder Details tab's own cover image — same "upload immediately, no separate save
  // step" behavior as the course thumbnail, just scoped to `uploadContentItemImage` instead of
  // `uploadCourseImage`. `localImagePreview` shows the just-picked file instantly (an object URL)
  // rather than waiting on the upload + a refetch to reflect what the admin already sees on screen.
  const queryClient = useQueryClient();
  const [imageUploading, setImageUploading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [localImagePreview, setLocalImagePreview] = useState<string | null>(null);
  async function handleImageFile(file: File | undefined) {
    if (!file || !api.uploadContentItemImage || !savedItemId) return;
    setImageError(null);
    setLocalImagePreview(URL.createObjectURL(file));
    setImageUploading(true);
    try {
      await api.uploadContentItemImage(savedItemId, file);
      await queryClient.invalidateQueries({ queryKey: ["standalone-assessment", savedItemId, subdomain] });
    } catch (err) {
      setImageError((err as Error).message);
    } finally {
      setImageUploading(false);
    }
  }
  async function handleReuseImage(file: TenantFile) {
    if (!api.reuseContentItemImage || !savedItemId) return;
    await api.reuseContentItemImage(savedItemId, file.id);
    setLocalImagePreview(null);
    await queryClient.invalidateQueries({ queryKey: ["standalone-assessment", savedItemId, subdomain] });
  }

  const [titleTouched, setTitleTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;

  function save(next: { title: string; description: string; questions: AssessmentQuestion[]; settings: typeof settings }) {
    if (!next.title.trim()) return; // don't save while invalid — surfaced as titleError once touched (controlled mode's own flushSave, below, is unaffected — that header has its own validation)
    scheduleSave({ type: "test" as ContentItemType, title: next.title, description: next.description || undefined, payload: { questions: next.questions, settings: next.settings } });
  }

  useEffect(() => {
    onSaveStatusChange?.(status);
  }, [status, onSaveStatusChange]);

  useEffect(() => {
    if (!saveNowRef) return;
    // Returns the flush's own promise (not fire-and-forget) — the standalone assessment editor's
    // Continue/Publish buttons `await` this before changing `status` in a separate request. Without
    // that ordering, this PATCH (content only, no `status` field) can land AFTER a concurrent Publish
    // request commits and get misread server-side as "an edit against an already-published item,"
    // triggering the auto-revert-to-draft rule and silently undoing the very publish that just
    // happened. Awaiting first guarantees this PATCH's own transaction is long done before Publish's
    // ever starts.
    saveNowRef.current = () =>
      flushSave({ type: "test" as ContentItemType, title, description: description || undefined, payload: { questions, settings } }).catch(() => {});
  });

  function saveQuestions(nextQuestions: AssessmentQuestion[]) {
    setQuestions(nextQuestions);
    save({ title, description, questions: nextQuestions, settings });
  }

  function saveSettings(nextSettings: typeof settings) {
    setSettings(nextSettings);
    save({ title, description, questions, settings: nextSettings });
  }

  async function saveBusinessObjective(objective: { id: string; title: string } | null) {
    setBusinessObjective(objective);
    if (savedItemId) {
      await api.updateContentItem(savedItemId, { businessObjectiveId: objective?.id ?? null });
    }
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = questions.map((q, i) => q.id ?? String(i));
    const oldIndex = ids.indexOf(String(active.id));
    const newIndex = ids.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) return;
    saveQuestions(arrayMove(questions, oldIndex, newIndex));
  }

  function addQuestion(type: AssessmentQuestionType) {
    const question = { ...emptyQuestion(type), id: localQuestionId() };
    saveQuestions([...questions, question]);
    setSelectedQuestionId(question.id);
    setTab("questions");
  }

  function updateQuestion(id: string, next: AssessmentQuestion) {
    saveQuestions(questions.map((q) => (q.id === id ? next : q)));
  }

  function deleteQuestion(id: string) {
    const index = questions.findIndex((q) => q.id === id);
    const next = questions.filter((q) => q.id !== id);
    saveQuestions(next);
    setSelectedQuestionId(next[Math.min(index, next.length - 1)]?.id ?? null);
  }

  function duplicateQuestion(id: string) {
    const source = questions.find((q) => q.id === id);
    if (!source) return;
    const copy = { ...source, id: localQuestionId() };
    const index = questions.findIndex((q) => q.id === id);
    const next = [...questions.slice(0, index + 1), copy, ...questions.slice(index + 1)];
    saveQuestions(next);
    setSelectedQuestionId(copy.id);
  }

  // Referentially-stable versions of updateQuestion/deleteQuestion/duplicateQuestion — the three
  // functions above are plain closures redefined every render (they close over `questions`, which
  // changes on every edit), so passing them directly as props would defeat any `React.memo` on the
  // components that receive them. The standalone Assessment Builder's Questions tab mounts every
  // question's `QuestionEditorPanel`/`SidebarQuestionRow` at once, so without this, editing one
  // question's text would re-render every other mounted panel too. `latestActionsRef` is updated on
  // every render (a plain assignment during render, not in an effect — the standard "read the latest
  // closure without changing identity" pattern); the `useCallback`s below never change identity but
  // always call through to whichever closure was most recently assigned.
  const latestActionsRef = useRef({ updateQuestion, deleteQuestion, duplicateQuestion });
  latestActionsRef.current = { updateQuestion, deleteQuestion, duplicateQuestion };
  const stableUpdateQuestion = useCallback((id: string, next: AssessmentQuestion) => latestActionsRef.current.updateQuestion(id, next), []);
  const stableDeleteQuestion = useCallback((id: string) => latestActionsRef.current.deleteQuestion(id), []);
  const stableDuplicateQuestion = useCallback((id: string) => latestActionsRef.current.duplicateQuestion(id), []);

  const selectedQuestion = questions.find((q) => q.id === selectedQuestionId) ?? null;
  const filteredQuestions = questionSearch.trim()
    ? questions.filter((q) => q.text.toLowerCase().includes(questionSearch.trim().toLowerCase()))
    : questions;

  // Standalone Assessment Builder's Questions tab only (the `isTabControlled && tab === "questions"`
  // branch below) — every question's editor panel is mounted at once in one continuously scrollable
  // column, so the sidebar's "selected" row needs to track scroll position (scroll-spy) instead of
  // just whichever id was last clicked, and clicking a sidebar row needs to scroll its panel into
  // view instead of swapping what's mounted.
  const questionsScrollRef = useRef<HTMLDivElement>(null);
  const questionPanelRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  // Set by the scroll-spy observer immediately before it calls `setSelectedQuestionId` — lets the
  // scroll-into-view effect below tell "the id changed because the user scrolled past it" apart from
  // "the id changed because of a sidebar click / add / duplicate / delete", without which the two
  // effects would fight each other (scrolling in response to a change scroll-spy itself just caused).
  const scrollSpyIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedQuestionId || scrollSpyIdRef.current === selectedQuestionId) return;
    questionPanelRefs.current.get(selectedQuestionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selectedQuestionId]);

  useEffect(() => {
    const root = questionsScrollRef.current;
    const order = filteredQuestions.map((q) => q.id).filter((id): id is string => !!id);
    if (!root || order.length === 0) return;

    // Recomputed directly from actual current positions on every scroll tick, rather than an
    // IntersectionObserver — with a big/fast scroll (e.g. a page-down or a sidebar jump-scroll), an
    // observer's batched, threshold-crossing callbacks can lag several questions behind the real
    // scroll position (only entries that individually crossed a threshold since the last check get
    // reported), which showed up as a stale sidebar highlight in testing. Direct `getBoundingClientRect`
    // reads are always exactly correct for the current frame and cheap enough at this scale (at most
    // a few dozen questions per assessment).
    //
    // "Active" = whichever panel occupies the most of the container's own visible height right now
    // (largest visible overlap), not "whichever panel's top last crossed the container's top edge" —
    // a question panel taller than the viewport dominates the visible area for most of its own scroll
    // range while its top sits well above the container, so a top-crossing rule left the highlight
    // stuck on the *previous* question for most of that range (confirmed in testing); overlap area
    // always reflects what's actually filling the middle column.
    function updateActiveFromScroll() {
      if (!root) return;
      const containerRect = root.getBoundingClientRect();
      let bestId: string | null = null;
      let bestOverlap = -Infinity;
      for (const id of order) {
        const el = questionPanelRefs.current.get(id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const overlap = Math.min(r.bottom, containerRect.bottom) - Math.max(r.top, containerRect.top);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestId = id;
        }
      }
      const nextId = bestId ?? order[0];
      if (nextId && nextId !== scrollSpyIdRef.current) {
        scrollSpyIdRef.current = nextId;
        setSelectedQuestionId(nextId);
      }
    }

    root.addEventListener("scroll", updateActiveFromScroll, { passive: true });
    updateActiveFromScroll();
    return () => root.removeEventListener("scroll", updateActiveFromScroll);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed off the actual set/order of ids, not the `filteredQuestions` array reference (recomputed every render)
  }, [filteredQuestions.map((q) => q.id).join("|")]);

  const tabs: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: "questions", label: `Questions${questions.length ? ` (${questions.length})` : ""}`, icon: <ListChecks className="h-4 w-4" /> },
    ...(savedItemId ? [{ key: "results" as Tab, label: "Results", icon: <BarChart3 className="h-4 w-4" /> }] : []),
  ];

  // Controlled (the standalone assessment fullscreen editor's own header renders Details/Questions/
  // Results itself, see `QuizFormTab`'s own doc comment) — Lesson Details only shows as its own tab
  // there, rather than always sitting above everything else the way it does uncontrolled.
  const isTabControlled = !!onTabChange;
  const lessonDetailsFields = (
    <LessonDetailsSection
      title={title}
      onTitleChange={(value) => {
        setTitle(value);
        save({ title: value, description, questions, settings });
      }}
      onTitleBlur={() => setTitleTouched(true)}
      titleError={titleError}
      description={description}
      onDescriptionChange={(value) => {
        setDescription(value);
        save({ title, description: value, questions, settings });
      }}
    />
  );
  // Same two-column `[300px_1fr]` layout as `create-course-client.tsx`'s own Course Overview step —
  // the image on the left, the title/description fields taking the rest. Standalone assessments only
  // (`api.supportsContentItemImage`) — the course-nested case has no image field of its own.
  const detailsSection =
    isTabControlled && api.supportsContentItemImage ? (
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[300px_1fr] lg:items-start">
        <AssessmentImagePanel
          imageUrl={localImagePreview ?? contentItemImageUrl}
          uploading={imageUploading}
          error={imageError}
          disabled={!savedItemId}
          disabledReason="Add a title first — an image can be uploaded once this assessment is saved."
          onUpload={handleImageFile}
          onReuse={handleReuseImage}
        />
        <div className="flex flex-col gap-3">{lessonDetailsFields}</div>
      </div>
    ) : (
      lessonDetailsFields
    );

  const settingsDrawer = (
    <Drawer open={settingsDrawerOpen} onClose={() => setSettingsDrawerOpen(false)} title="Settings">
        <div className="flex flex-col gap-6">
          <div className="grid grid-cols-1 gap-4">
            <div>
              <label className="field-label" htmlFor="quiz-passing-score">
                Passing score (%)
              </label>
              <input
                id="quiz-passing-score"
                type="number"
                min={0}
                max={100}
                className="field-input"
                placeholder="No minimum required"
                value={settings.passingScorePercent ?? ""}
                onChange={(e) => saveSettings({ ...settings, passingScorePercent: e.target.value === "" ? undefined : Number(e.target.value) })}
              />
              <p className="field-hint">Leave blank if this quiz doesn&apos;t have a pass/fail threshold.</p>
            </div>
            <div>
              <label className="field-label" htmlFor="quiz-time-limit">
                Time limit (minutes)
              </label>
              <input
                id="quiz-time-limit"
                type="number"
                min={1}
                className="field-input"
                placeholder="Untimed"
                value={settings.timeLimitMinutes ?? ""}
                onChange={(e) => saveSettings({ ...settings, timeLimitMinutes: e.target.value === "" ? undefined : Number(e.target.value) })}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="quiz-max-attempts">
                Attempts allowed
              </label>
              <input
                id="quiz-max-attempts"
                type="number"
                min={1}
                className="field-input"
                placeholder="Unlimited"
                value={settings.maxAttempts ?? ""}
                onChange={(e) => saveSettings({ ...settings, maxAttempts: e.target.value === "" ? undefined : Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="border-t border-border pt-6">
            <SectionHeading first>Result Screen</SectionHeading>
            <ResultScreenSection settings={settings} onChange={saveSettings} />
          </div>

          {api.supportsBusinessObjective && (
            <div className="border-t border-border pt-6">
              <SectionHeading first>Business objective</SectionHeading>
              <p className="field-hint mt-0 mb-3">
                Optionally link this quiz to a Business Objective for reporting — completely optional, and can be changed or removed any time.
              </p>
              {!savedItemId ? (
                <p className="text-sm text-muted">Add a title above first — the business objective link can be set once this quiz is saved.</p>
              ) : (
                <BusinessObjectiveSelect value={businessObjective} onChange={saveBusinessObjective} />
              )}
            </div>
          )}

          <div className="border-t border-border pt-6">
            <SectionHeading first>Assignment</SectionHeading>
            {!savedItemId ? (
              <p className="text-sm text-muted">Add a title above first — assignment is available once this assessment is saved.</p>
            ) : (
              <SettingsTab assessmentId={savedItemId} readOnly={!canManage} compact />
            )}
          </div>
        </div>
      </Drawer>
  );

  // Controlled Questions tab (the standalone assessment fullscreen editor only — the course-nested
  // curriculum editor never sets `tab`/`onTabChange`, so it always falls through to the unchanged
  // `<Card>` layout below): a real full-height sidebar instead of an in-column list, filling the
  // remaining viewport under the parent's own header rather than shrinking to its content height.
  // No "Done"/autosave-status footer here — saving is already fully automatic, and there's a real
  // back button in that same header, so both would be redundant.
  if (isTabControlled && tab === "questions") {
    // Runs all the way to the bottom of the viewport (no bottom offset subtracted) — the floating
    // Save/Publish footer is `position: fixed` and simply overlays the tail end of both columns when
    // visible, rather than the columns leaving dead space reserved for it.
    const sidebarHeight = `calc(100vh - ${questionsSidebarTopOffsetPx}px)`;
    return (
      <>
        {/* Both columns are capped to exactly the remaining viewport height and scroll internally
            (rather than letting the page itself grow taller) — otherwise a tall question editor would
            run underneath the standalone assessment editor's floating Save/Publish footer instead of
            scrolling above it. The parent header is `position: sticky`, so it already reserves its own
            space in normal flow — no extra `marginTop` needed here, just the height cap. */}
        <div className="flex overflow-hidden" style={{ height: sidebarHeight }}>
          <aside className="flex h-full w-72 shrink-0 flex-col overflow-y-auto border-r border-border bg-white">
            <div className="flex shrink-0 items-center justify-between px-4 py-3">
              <span className="text-xs font-semibold tracking-wide text-muted uppercase">Question{questions.length ? ` (${questions.length})` : ""}</span>
              <Popover
                align="end"
                width={220}
                trigger={
                  <span className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full bg-cta/10 text-cta hover:bg-cta/20">
                    <Plus className="h-3.5 w-3.5" />
                  </span>
                }
              >
                {(close) =>
                  (Object.keys(QUESTION_TYPE_LABELS) as AssessmentQuestionType[]).map((type) => (
                    <PopoverMenuItem
                      key={type}
                      icon={QUESTION_TYPE_ICONS[type]}
                      title={QUESTION_TYPE_LABELS[type]}
                      onClick={() => {
                        addQuestion(type);
                        close();
                      }}
                    />
                  ))
                }
              </Popover>
            </div>

            {questions.length > 3 && (
              <div className="shrink-0 px-3 pb-3">
                <Input
                  type="text"
                  prefixIcon={<Search className="h-4 w-4" aria-hidden="true" />}
                  placeholder="Search…"
                  value={questionSearch}
                  onChange={(e) => setQuestionSearch(e.target.value)}
                />
              </div>
            )}

            {questions.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">Add your first question to start building this quiz.</p>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={questions.map((q, i) => q.id ?? String(i))} strategy={verticalListSortingStrategy}>
                  {/* The floating Save/Publish footer overlays the tail end of this scroll region without
                      reserving space for it (see the height-cap comment above), so without this padding
                      the last row(s) end up scrolled to a position underneath the footer with no way to
                      scroll further and reveal them. */}
                  <ul style={{ paddingBottom: questionsSidebarBottomOffsetPx }}>
                    {filteredQuestions.map((question) => (
                      <SidebarQuestionRow
                        key={question.id}
                        question={question}
                        index={questions.indexOf(question)}
                        selected={question.id === selectedQuestionId}
                        onSelect={setSelectedQuestionId}
                        onDuplicate={stableDuplicateQuestion}
                        onDelete={stableDeleteQuestion}
                      />
                    ))}
                  </ul>
                </SortableContext>
              </DndContext>
            )}
          </aside>

          <div ref={questionsScrollRef} className="min-w-0 flex-1 overflow-y-auto px-8 pt-6 pb-20">
            {questions.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border text-center text-muted">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-cta/10 text-cta">
                  <ListChecks className="h-5 w-5" />
                </span>
                <p className="text-sm">Select a question, or add a new one, to start editing.</p>
              </div>
            ) : filteredQuestions.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-center text-muted">
                <p className="text-sm">No questions match your search.</p>
              </div>
            ) : (
              <div className="flex flex-col gap-6">
                {filteredQuestions.map((question) => (
                  <div
                    key={question.id}
                    data-question-id={question.id}
                    ref={(el) => {
                      if (!question.id) return;
                      if (el) questionPanelRefs.current.set(question.id, el);
                      else questionPanelRefs.current.delete(question.id);
                    }}
                  >
                    <QuestionEditorPanel
                      question={question}
                      index={questions.indexOf(question)}
                      contentItemId={savedItemId}
                      onChange={stableUpdateQuestion}
                      onDelete={stableDeleteQuestion}
                      onDuplicate={stableDuplicateQuestion}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {settingsDrawer}
      </>
    );
  }

  return (
    <Card className={!isTabControlled ? "relative" : undefined}>
      {!isTabControlled && <FormCloseButton onClose={onClose} />}

      {(!isTabControlled || tab === "details") && detailsSection}

      {!isTabControlled && (
        <>
          <SectionHeading>Quiz</SectionHeading>

          <div className="mb-4 flex items-center justify-between gap-1 border-b border-border">
            <div className="flex gap-1">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setTab(t.key)}
                  className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                    tab === t.key ? "border-cta text-cta" : "border-transparent text-secondary hover:text-primary"
                  }`}
                >
                  {t.icon}
                  {t.label}
                </button>
              ))}
            </div>
            {/* Only when nothing else (the standalone assessment editor's own header) already provides
             * a way to open this Drawer — that header's Settings gear passes
             * `onSettingsDrawerOpenChange` itself, so this button would just be a redundant second
             * entry point there. */}
            {!onSettingsDrawerOpenChange && (
              <button
                type="button"
                onClick={() => setSettingsDrawerOpen(true)}
                className="mb-2 flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
              >
                <SettingsIcon className="h-4 w-4" />
                Settings
              </button>
            )}
          </div>
        </>
      )}

      {tab === "questions" && (
        <div className="flex flex-col gap-4 md:flex-row">
          <div className="shrink-0 md:w-72">
            {questions.length > 3 && (
              <div className="mb-3">
                <Input
                  type="text"
                  prefixIcon={<Search className="h-4 w-4" aria-hidden="true" />}
                  placeholder="Search questions…"
                  value={questionSearch}
                  onChange={(e) => setQuestionSearch(e.target.value)}
                />
              </div>
            )}
            {questions.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-10 text-center">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-cta/10 text-cta">
                  <ListChecks className="h-5 w-5" />
                </span>
                <p className="text-sm font-medium text-primary">No questions yet</p>
                <p className="text-body-sm">Add your first question to start building this quiz.</p>
              </div>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={questions.map((q, i) => q.id ?? String(i))} strategy={verticalListSortingStrategy}>
                  <ul>
                    {filteredQuestions.map((question) => (
                      <QuestionRow
                        key={question.id}
                        question={question}
                        index={questions.indexOf(question)}
                        selected={question.id === selectedQuestionId}
                        onSelect={setSelectedQuestionId}
                      />
                    ))}
                  </ul>
                </SortableContext>
              </DndContext>
            )}
            <Popover
              align="start"
              width={220}
              trigger={
                <Button type="button" variant="outline" size="sm" className="mt-1 w-full">
                  <Plus className="h-4 w-4" />
                  Add question
                </Button>
              }
            >
              {(close) =>
                (Object.keys(QUESTION_TYPE_LABELS) as AssessmentQuestionType[]).map((type) => (
                  <PopoverMenuItem
                    key={type}
                    icon={QUESTION_TYPE_ICONS[type]}
                    title={QUESTION_TYPE_LABELS[type]}
                    onClick={() => {
                      addQuestion(type);
                      close();
                    }}
                  />
                ))
              }
            </Popover>
          </div>

          <div className="min-w-0 flex-1">
            {selectedQuestion ? (
              <QuestionEditorPanel
                key={selectedQuestion.id}
                question={selectedQuestion}
                index={questions.indexOf(selectedQuestion)}
                contentItemId={savedItemId}
                onChange={updateQuestion}
                onDelete={deleteQuestion}
                onDuplicate={duplicateQuestion}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border py-16 text-center text-muted">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-cta/10 text-cta">
                  <ListChecks className="h-5 w-5" />
                </span>
                <p className="text-sm">Select a question, or add a new one, to start editing.</p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "results" && savedItemId && <QuizResultsPanel contentItemId={savedItemId} />}

      {settingsDrawer}
    </Card>
  );
}
