"use client";

// Course Marketplace spec (029), User Story 4/5 — tenant course detail + select/request action. Free
// courses clone immediately; paid courses create a pending request (contracts/course-marketplace-api.md).
// Full-screen layout (spec 032 follow-up) — deliberately outside `(dashboard-shell)` (see this
// route's page.tsx), styled as a dedicated course-preview landing page rather than app-shell content.
// The presentational shell itself now lives in `CoursePreviewLayout` (Standard Course Preview) — this
// component's own job is just resolving *this* platform course's data and rendering the
// marketplace-specific price/select/request sidebar into it.
import { useEffect, useState } from "react";
import Link from "next/link";
import { Badge, Button } from "@tm/ui";
import { Clock, Layers, PlayCircle } from "lucide-react";
import { sanitizeRichText } from "@/lib/sanitize-rich-text";
import CoursePreviewLayout, { type CoursePreviewSection } from "@/app/_shared/course-preview/course-preview-layout";

const API_BASE = "/tenant-api/tenant";

interface ContentItem {
  id: string;
  type: string;
  title: string;
}

interface CourseModule {
  id: string;
  title: string;
  contentItems: ContentItem[];
}

interface PlatformCourseDetail {
  id: string;
  title: string;
  description: string | null;
  categoryName: string;
  deliveryMode: string;
  duration: { value: number; unit: string };
  cost: number | null;
  alreadySelected: boolean;
  selectionStatus: string | null;
  learningObjectives: string[];
  requirements: string[];
  courseImageUrl: string | null;
  modules: CourseModule[];
}

type LoadState =
  | { status: "loading" }
  | { status: "not-found" }
  | { status: "forbidden" }
  | { status: "error" }
  | { status: "ready"; data: PlatformCourseDetail };

function formatDeliveryMode(mode: string): string {
  return mode.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function toSections(modules: CourseModule[]): CoursePreviewSection[] {
  return modules.map((m) => ({ id: m.id, title: m.title, contentItems: m.contentItems }));
}

export default function CourseMarketplaceDetailClient({
  subdomain,
  platformCourseId,
}: {
  subdomain: string;
  platformCourseId: string;
}) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [selectError, setSelectError] = useState<string | null>(null);
  const [selectOutcome, setSelectOutcome] = useState<{ outcome: string; courseId?: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }));

    fetch(`${API_BASE}/course-marketplace/${platformCourseId}?${new URLSearchParams({ subdomain })}`, {
      credentials: "include",
      cache: "no-store",
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 403) {
          setState({ status: "forbidden" });
          return;
        }
        if (res.status === 404) {
          setState({ status: "not-found" });
          return;
        }
        if (!res.ok) {
          setState({ status: "error" });
          return;
        }
        const json = (await res.json()) as { data: PlatformCourseDetail };
        setState({ status: "ready", data: json.data });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });

    return () => {
      cancelled = true;
    };
  }, [subdomain, platformCourseId, reloadToken]);

  async function select() {
    setSelecting(true);
    setSelectError(null);
    try {
      const res = await fetch(
        `${API_BASE}/course-marketplace/${platformCourseId}/select?${new URLSearchParams({ subdomain })}`,
        { method: "POST", credentials: "include" },
      );
      const json = (await res.json()) as { success: boolean; message?: string; data?: { outcome: string; courseId?: string } };
      if (!res.ok || !json.success) {
        setSelectError(json.message ?? "Couldn't complete this action. Try again.");
        return;
      }
      setSelectOutcome(json.data ?? null);
      setReloadToken((t) => t + 1);
    } catch {
      setSelectError("Couldn't reach the server. Try again.");
    } finally {
      setSelecting(false);
    }
  }

  if (state.status === "loading") {
    return (
      <div className="flex h-screen items-center justify-center bg-surface">
        <p className="text-sm text-slate-600">Loading…</p>
      </div>
    );
  }
  if (state.status === "forbidden" || state.status === "not-found" || state.status === "error") {
    const message =
      state.status === "forbidden"
        ? "You don't have access to the course marketplace."
        : state.status === "not-found"
          ? "This course isn't available."
          : "Couldn't load this course.";
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 bg-surface px-6 text-center">
        <div role="alert" className="banner-error max-w-md">
          {message}
        </div>
        <Link href="/learning/marketplace" className="text-sm text-cta hover:underline">
          ← Back to Course Marketplace
        </Link>
      </div>
    );
  }

  const course = state.data;
  const isPaid = !!course.cost;
  const isPending = course.selectionStatus === "requested";
  const isFulfilled = course.selectionStatus === "fulfilled" || course.alreadySelected;
  const moduleCount = course.modules.length;
  const lessonCount = course.modules.reduce((sum, m) => sum + m.contentItems.length, 0);

  return (
    <CoursePreviewLayout
      backHref="/learning/marketplace"
      backLabel="Back to Course Marketplace"
      closeHref="/learning/marketplace"
      categoryLabel={course.categoryName}
      title={course.title}
      descriptionHtml={course.description ? sanitizeRichText(course.description) : null}
      deliveryMode={course.deliveryMode}
      duration={course.duration}
      courseImageUrl={course.courseImageUrl}
      learningObjectives={course.learningObjectives}
      requirements={course.requirements}
      sections={toSections(course.modules)}
      bodyNotice={
        <>
          {selectOutcome?.outcome === "cloned" && selectOutcome.courseId && (
            <div className="mb-6 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
              Added to your catalog.{" "}
              <Link href={`/studio/contents/${selectOutcome.courseId}`} className="font-medium underline">
                Open it
              </Link>
              .
            </div>
          )}
          {selectOutcome?.outcome === "requested" && (
            <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
              Your request has been sent. A TM admin will confirm payment before this course is added to your
              catalog.
            </div>
          )}
        </>
      }
      sidebar={
        <>
          <p className="font-heading text-2xl font-bold text-primary">{isPaid ? `$${course.cost!.toFixed(2)}` : "Free"}</p>

          <div className="mt-4">
            {isFulfilled ? (
              <Badge variant="success">Added to your catalog</Badge>
            ) : isPending ? (
              <Badge variant="warning">Request pending</Badge>
            ) : (
              <Button type="button" className="w-full" onClick={select} isLoading={selecting}>
                {isPaid ? "Request Access" : "Select this course"}
              </Button>
            )}
          </div>

          {selectError && (
            <div role="alert" className="banner-error mt-4">
              {selectError}
            </div>
          )}

          <ul className="mt-5 space-y-2.5 border-t border-border pt-4 text-sm text-secondary">
            <li className="flex items-center gap-2.5">
              <PlayCircle className="h-4 w-4 shrink-0 text-slate-400" />
              {formatDeliveryMode(course.deliveryMode)}
            </li>
            <li className="flex items-center gap-2.5">
              <Clock className="h-4 w-4 shrink-0 text-slate-400" />
              {course.duration.value} {course.duration.unit} total
            </li>
            <li className="flex items-center gap-2.5">
              <Layers className="h-4 w-4 shrink-0 text-slate-400" />
              {moduleCount} section{moduleCount === 1 ? "" : "s"}, {lessonCount} lesson{lessonCount === 1 ? "" : "s"}
            </li>
          </ul>
        </>
      }
    />
  );
}
