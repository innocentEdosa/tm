"use client";

// Standard Course Preview for a tenant's own course — reuses the exact same `CoursePreviewLayout`
// shell as the learning marketplace's course detail page, fetching through the real course-management
// API (`GET /tenant/courses/:courseId` + `.../curriculum`) instead of the marketplace endpoint.
// Permission is enforced entirely server-side by those two routes (`isCourseVisibleToCaller` —
// `course.manage` holders see any course including drafts; everyone else only their assigned,
// non-archived courses), so this component only ever has to render "found" or "not found."
import { useEffect, useState } from "react";
import Link from "next/link";
import { Badge, Button } from "@tm/ui";
import { Clock, Edit, Layers, PlayCircle } from "lucide-react";
import { sanitizeRichText } from "@/lib/sanitize-rich-text";
import { tenantFetch } from "@/lib/tenant-api-client";
import CoursePreviewLayout from "@/app/_shared/course-preview/course-preview-layout";
import { buildCoursePreviewSections, type Course, type Curriculum, type CourseStatus } from "@/lib/course-api-types";

type LoadState = { status: "loading" } | { status: "not-found" } | { status: "error" } | { status: "ready"; course: Course; curriculum: Curriculum };

const STATUS_LABEL: Record<CourseStatus, string> = { active: "Published", draft: "Draft", archived: "Archived" };
const STATUS_BADGE_VARIANT: Record<CourseStatus, "success" | "warning" | "neutral"> = {
  active: "success",
  draft: "neutral",
  archived: "neutral",
};

function formatDeliveryMode(mode: string): string {
  return mode.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export default function CoursePreviewClient({ subdomain, courseId, canManage }: { subdomain: string; courseId: string; canManage: boolean }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });

    Promise.all([
      tenantFetch<{ data: Course }>(`/courses/${courseId}`, { subdomain }),
      tenantFetch<{ data: Curriculum }>(`/courses/${courseId}/curriculum`, { subdomain }),
    ])
      .then(([courseRes, curriculumRes]) => {
        if (cancelled) return;
        setState({ status: "ready", course: courseRes.data, curriculum: curriculumRes.data });
      })
      .catch((err: Error) => {
        if (cancelled) return;
        // Both routes 404 uniformly for "doesn't exist" and "not visible to you" alike (never a
        // distinct 403) — matches every other course route's "can't tell missing from unauthorized" shape.
        setState({ status: /not found/i.test(err.message) ? "not-found" : "error" });
      });

    return () => {
      cancelled = true;
    };
  }, [subdomain, courseId]);

  if (state.status === "loading") {
    return (
      <div className="flex h-screen items-center justify-center bg-surface">
        <p className="text-sm text-slate-600">Loading…</p>
      </div>
    );
  }

  if (state.status === "not-found" || state.status === "error") {
    const message = state.status === "not-found" ? "This course isn't available." : "Couldn't load this course.";
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 bg-surface px-6 text-center">
        <div role="alert" className="banner-error max-w-md">
          {message}
        </div>
        <Link href="/studio/contents" className="text-sm text-cta hover:underline">
          ← Back to Contents
        </Link>
      </div>
    );
  }

  const { course, curriculum } = state;
  const sections = buildCoursePreviewSections(curriculum);
  const moduleCount = curriculum.modules.length;
  const lessonCount = sections.reduce((sum, s) => sum + s.contentItems.length, 0);

  return (
    <CoursePreviewLayout
      backHref="/studio/contents"
      backLabel="Back to Contents"
      closeHref="/studio/contents"
      categoryLabel={course.category?.name ?? null}
      title={course.title}
      descriptionHtml={course.description ? sanitizeRichText(course.description) : null}
      deliveryMode={course.deliveryMode}
      duration={course.duration}
      courseImageUrl={course.courseImageUrl}
      learningObjectives={course.learningObjectives}
      requirements={course.requirements}
      sections={sections}
      headerBadge={<Badge variant={STATUS_BADGE_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>}
      sidebar={
        <>
          <ul className="space-y-2.5 text-sm text-secondary">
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

          <div className="mt-5 space-y-2 border-t border-border pt-4">
            {canManage ? (
              <Link href={`/studio/contents/${courseId}/edit`}>
                <Button type="button" variant="outline" className="w-full">
                  <Edit className="h-4 w-4" />
                  Edit course
                </Button>
              </Link>
            ) : (
              <Link href={`/learning/play/${courseId}`}>
                <Button type="button" className="w-full">
                  Continue Learning
                </Button>
              </Link>
            )}
          </div>
        </>
      }
    />
  );
}
