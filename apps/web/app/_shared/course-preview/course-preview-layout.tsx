"use client";

// Standard Course Preview — the presentational shell originally built for the learning marketplace's
// "browse a platform course" page (`(course-marketplace-preview)/learning/marketplace/[platformCourseId]`),
// extracted so every other course-preview entry point (the course editor's Preview button, the Admin
// Content Builder's title click, ...) renders the exact same hero/objectives/requirements/curriculum
// experience instead of a second copy. Callers own their own data-fetching and access rules; this
// component only knows how to render a course once its data has already been resolved. Each caller
// supplies its own `sidebar` (price/CTA vs. status/actions) since that's the one part that's genuinely
// different between "browsing the marketplace" and "previewing a course you already have."
import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, BookOpen, CheckCircle2, ChevronDown, Clock, FileText, Layers, Link2, ListChecks, PlayCircle, Radio, X } from "lucide-react";

export interface CoursePreviewSection {
  id: string;
  /** `null` — a standalone (module-less) lesson, rendered as a single flat row with no accordion header. */
  title: string | null;
  contentItems: { id: string; type: string; title: string }[];
}

export interface CoursePreviewLayoutProps {
  backHref: string;
  backLabel: string;
  closeHref: string;
  categoryLabel: string | null;
  title: string;
  /** Pre-sanitized HTML (`sanitizeRichText`), or `null` for no description. */
  descriptionHtml: string | null;
  deliveryMode: string;
  duration: { value: number; unit: string };
  courseImageUrl: string | null;
  learningObjectives: string[];
  requirements: string[];
  sections: CoursePreviewSection[];
  /** Rendered inside the floating white card, below the course image — each caller's own price/CTA
   * or status/actions block. */
  sidebar: React.ReactNode;
  /** Optional badge rendered next to the title (e.g. a Draft/Archived status). */
  headerBadge?: React.ReactNode;
  /** Optional banner rendered above "What you'll learn" (e.g. a post-action outcome message). */
  bodyNotice?: React.ReactNode;
}

const CONTENT_ITEM_ICON: Record<string, typeof PlayCircle> = {
  video: PlayCircle,
  article: FileText,
  live_class: Radio,
  test: ListChecks,
  assignment: ListChecks,
  external_import: Link2,
};

function formatDeliveryMode(mode: string): string {
  return mode.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Course Preview — shared by the marketplace ("browse a platform course") and the tenant's own
 * course preview (editor Preview button, Admin Content Builder title click). */
export default function CoursePreviewLayout({
  backHref,
  backLabel,
  closeHref,
  categoryLabel,
  title,
  descriptionHtml,
  deliveryMode,
  duration,
  courseImageUrl,
  learningObjectives,
  requirements,
  sections,
  sidebar,
  headerBadge,
  bodyNotice,
}: CoursePreviewLayoutProps) {
  const titledSections = sections.filter((s) => s.title !== null);
  const [expandedSectionIds, setExpandedSectionIds] = useState<Set<string>>(
    () => new Set(titledSections[0] ? [titledSections[0].id] : []),
  );

  function toggleSection(sectionId: string) {
    setExpandedSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  }

  const sectionCount = titledSections.length;
  const lessonCount = sections.reduce((sum, s) => sum + s.contentItems.length, 0);

  // The preview/purchase card — rendered twice below: inline in the hero (mobile, a normal
  // non-sticky block) and again inside the body's own grid (lg+, sticky — see below). Kept as one
  // JSX value so the two placements can never drift out of sync with each other.
  const card = (
    <div className="overflow-hidden rounded-lg bg-white text-text shadow-card-lg">
      <div className="aspect-video w-full bg-slate-100">
        {courseImageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- presigned R2 URL, no next/image domain config for it
          <img src={courseImageUrl} alt="" className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-slate-300">
            <BookOpen className="h-12 w-12" />
          </div>
        )}
      </div>
      <div className="p-5">{sidebar}</div>
    </div>
  );

  return (
    // No `overflow-y-auto` here — that establishes this element as a CSS "scroll container" for
    // sticky-positioning purposes even though it never actually scrolls internally (its height just
    // grows with content, so the real scrolling happens on the window). A `position: sticky`
    // descendant bound to a scroll container that never itself scrolls never receives a scroll delta
    // to react to, and silently behaves like `static` — confirmed by hand, this was why the preview
    // card below wasn't sticking. Plain window scroll (no wrapper `overflow`) is what `sticky` needs.
    <div className="min-h-screen bg-surface">
      {/* Hero — dark, full-width, mirrors the app's own sidebar tone (--color-primary) rather than
          introducing a new brand color, per the established design system (Constitution Principle V). */}
      <div className="relative bg-primary text-white">
        <div className="mx-auto max-w-6xl px-6 py-10">
          <div className="flex items-center justify-between">
            <Link href={backHref} className="flex cursor-pointer items-center gap-2 text-sm text-slate-300 hover:text-white">
              <ArrowLeft className="h-4 w-4" />
              {backLabel}
            </Link>
            <Link href={closeHref} aria-label="Close" className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-slate-300 hover:bg-white/10 hover:text-white">
              <X className="h-5 w-5" />
            </Link>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-8 lg:grid-cols-[1fr_360px]">
            <div className="max-w-2xl">
              {categoryLabel && <p className="text-xs font-semibold tracking-wide text-slate-300 uppercase">{categoryLabel}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <h1 className="font-heading text-3xl font-bold tracking-tight text-white sm:text-4xl">{title}</h1>
                {headerBadge}
              </div>
              {descriptionHtml && (
                <div
                  className="rich-text-content mt-4 text-sm text-slate-300 [&_a]:text-white [&_blockquote]:border-slate-500"
                  dangerouslySetInnerHTML={{ __html: descriptionHtml }}
                />
              )}
              <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-300">
                <span className="flex items-center gap-1.5">
                  <PlayCircle className="h-4 w-4" />
                  {formatDeliveryMode(deliveryMode)}
                </span>
                <span className="flex items-center gap-1.5">
                  <Clock className="h-4 w-4" />
                  {duration.value} {duration.unit}
                </span>
                <span className="flex items-center gap-1.5">
                  <Layers className="h-4 w-4" />
                  {sectionCount} section{sectionCount === 1 ? "" : "s"} · {lessonCount} lesson{lessonCount === 1 ? "" : "s"}
                </span>
              </div>
            </div>

            {/* On mobile the card renders right here, in normal flow. On large screens it's hidden
                from this spot — this column stays in the grid (empty) purely to reserve its 360px
                track so the hero text's width doesn't shift — and instead rendered by the sticky
                column inside the body's own grid below, which pulls it back up into this same visual
                spot via a negative top margin. */}
            <div className="lg:hidden">{card}</div>
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="mx-auto max-w-6xl px-6 py-10 lg:pt-12">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-[1fr_360px]">
          <div className="min-w-0">
            {bodyNotice}

            {learningObjectives.length > 0 && (
              <div className="surface-card mb-6">
                <h2 className="font-heading text-lg font-bold text-primary">What you&apos;ll learn</h2>
                <ul className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                  {learningObjectives.map((objective, i) => (
                    <li key={i} className="flex items-start gap-2.5 text-sm text-text">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                      {objective}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {requirements.length > 0 && (
              <div className="surface-card mb-6">
                <h2 className="font-heading text-lg font-bold text-primary">Requirements</h2>
                <ul className="mt-4 list-disc space-y-2 pl-5 text-sm text-text">
                  {requirements.map((requirement, i) => (
                    <li key={i}>{requirement}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="surface-card">
              <div className="flex items-center justify-between">
                <h2 className="font-heading text-lg font-bold text-primary">Course content</h2>
                {sectionCount > 0 && (
                  <p className="text-sm text-secondary">
                    {sectionCount} section{sectionCount === 1 ? "" : "s"} · {lessonCount} lesson{lessonCount === 1 ? "" : "s"}
                  </p>
                )}
              </div>

              {sections.length === 0 ? (
                <p className="mt-4 text-sm text-slate-600">No curriculum published yet.</p>
              ) : (
                <div className="mt-4 divide-y divide-border overflow-hidden rounded-lg border border-border">
                  {sections.map((section) => {
                    if (section.title === null) {
                      return (
                        <ul key={section.id} className="divide-y divide-border">
                          {section.contentItems.map((item) => {
                            const Icon = CONTENT_ITEM_ICON[item.type] ?? FileText;
                            return (
                              <li key={item.id} className="flex items-center gap-3 bg-white px-4 py-2.5">
                                <Icon className="h-4 w-4 shrink-0 text-slate-400" />
                                <span className="text-sm text-text">{item.title}</span>
                              </li>
                            );
                          })}
                        </ul>
                      );
                    }

                    const expanded = expandedSectionIds.has(section.id);
                    return (
                      <div key={section.id} className="bg-white">
                        <button
                          type="button"
                          onClick={() => toggleSection(section.id)}
                          aria-expanded={expanded}
                          className="flex w-full cursor-pointer items-center justify-between gap-4 bg-slate-50 px-4 py-3 text-left hover:bg-slate-100"
                        >
                          <span className="flex items-center gap-2 font-semibold text-text">
                            <ChevronDown className={`h-4 w-4 shrink-0 text-slate-500 transition-transform ${expanded ? "rotate-180" : ""}`} />
                            {section.title}
                          </span>
                          <span className="shrink-0 text-xs text-secondary">
                            {section.contentItems.length} lesson{section.contentItems.length === 1 ? "" : "s"}
                          </span>
                        </button>
                        {expanded && (
                          <ul className="divide-y divide-border">
                            {section.contentItems.length === 0 ? (
                              <li className="px-4 py-3 text-sm text-slate-500">No content items yet.</li>
                            ) : (
                              section.contentItems.map((item) => {
                                const Icon = CONTENT_ITEM_ICON[item.type] ?? FileText;
                                return (
                                  <li key={item.id} className="flex items-center gap-3 px-4 py-2.5">
                                    <Icon className="h-4 w-4 shrink-0 text-slate-400" />
                                    <span className="text-sm text-text">{item.title}</span>
                                  </li>
                                );
                              })
                            )}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Sticky preview card (lg+) — lives in the body's own grid, which is naturally as tall as
              the body content, giving `sticky` real room to travel as the page scrolls (unlike the
              hero's own much shorter row). `-mt-24` pulls it back up to visually sit in the hero,
              matching where the mobile-only copy above renders — the same overlap this layout used
              via `lg:-mb-24` before the card became sticky. `lg:self-start` is load-bearing: without
              it, this grid item defaults to `align-items: stretch` and is stretched to the row's
              full height, which silently defeats `sticky` (the element has no room left to "travel"
              within its own — now equally tall — box, so it just tracks static flow instead of
              pinning). Verified by hand: `sticky` alone renders correctly at rest but never actually
              sticks on scroll; adding this one utility fixes it. */}
          <div className="hidden lg:sticky lg:top-6 lg:-mt-24 lg:block lg:self-start">{card}</div>
        </div>
      </div>
    </div>
  );
}
