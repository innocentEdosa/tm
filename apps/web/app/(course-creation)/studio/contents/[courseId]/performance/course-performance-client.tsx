"use client";

import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Eye } from "lucide-react";
import { Badge } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import type { Course, CourseStatus } from "@/lib/course-api-types";
import PerformanceShell from "@/app/(dashboard-shell)/studio/contents/[courseId]/performance-shell";

const STATUS_BADGE_VARIANT: Record<CourseStatus, "success" | "warning" | "neutral"> = {
  active: "success",
  draft: "warning",
  archived: "neutral",
};
const STATUS_LABEL: Record<CourseStatus, string> = { active: "Published", draft: "Draft", archived: "Archived" };

function CoursePerformanceInner({
  courseId,
  readOnly,
  currentUserEmail,
}: {
  courseId: string;
  readOnly: boolean;
  currentUserEmail: string;
}) {
  const subdomain = useSubdomain();
  const router = useRouter();

  const courseQuery = useQuery({
    queryKey: ["course", courseId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: Course }>(`/courses/${courseId}`, { subdomain });
      return data;
    },
  });
  const course = courseQuery.data;

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      {/* Same three-column grid header as create-course-client.tsx — "Courses" pinned to the true
          left edge, Draft/Preview pinned to the true right edge, title in a centered, capped middle
          column — so this page reads as the same fullscreen editor chrome, just without a step row. */}
      <div className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)] items-start">
          <div className="flex items-center py-4 pl-6">
            <button
              type="button"
              onClick={() => router.push("/studio/contents")}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary"
            >
              <ChevronLeft className="h-4 w-4" />
              Courses
            </button>
          </div>

          <div className="min-w-0 px-8 py-4">
            <h1 className="truncate text-xl font-bold text-primary">{course?.title ?? "Performance"}</h1>
            <p className="truncate text-sm text-muted">View learner progress and reviews for this course.</p>
          </div>

          <div className="flex items-center justify-end gap-3 py-4 pr-6">
            {course && <Badge variant={STATUS_BADGE_VARIANT[course.status]}>{STATUS_LABEL[course.status]}</Badge>}
            {course && (
              <button
                type="button"
                onClick={() => router.push(`/studio/contents/${courseId}/preview`)}
                className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
              >
                <Eye className="h-4 w-4" />
                Preview
              </button>
            )}
          </div>
        </div>
      </div>

      {/* No `max-w-6xl` cap here (unlike the wizard's own `<main>`) — Performance's sidebar+table
          gets the full width, its left edge lining up with the header's own `pl-6` gutter. */}
      <main className="flex-1 px-6 pt-8 pb-12">
        {!course ? (
          courseQuery.isError ? (
            <p className="banner-error">Couldn&apos;t load this course. Try refreshing.</p>
          ) : (
            <p className="text-sm text-muted">Loading…</p>
          )
        ) : (
          <PerformanceShell courseId={courseId} courseName={course.title} readOnly={readOnly} currentUserEmail={currentUserEmail} />
        )}
      </main>
    </div>
  );
}

export default function CoursePerformanceClient({
  courseId,
  readOnly,
  currentUserEmail,
  subdomain,
}: {
  courseId: string;
  readOnly: boolean;
  currentUserEmail: string;
  subdomain: string;
}) {
  return (
    <SubdomainProvider subdomain={subdomain}>
      <CoursePerformanceInner courseId={courseId} readOnly={readOnly} currentUserEmail={currentUserEmail} />
    </SubdomainProvider>
  );
}
