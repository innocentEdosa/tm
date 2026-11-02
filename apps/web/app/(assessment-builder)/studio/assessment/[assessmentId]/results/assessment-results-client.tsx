"use client";

import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Eye } from "lucide-react";
import { Badge } from "@tm/ui";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import type { ContentStatus } from "@/lib/course-api-types";
import { fetchStandaloneAssessment } from "@/lib/quiz-api-client";
import QuizResultsPanel from "@/app/(dashboard-shell)/studio/contents/[courseId]/content-item-forms/quiz-results-panel";

const STATUS_BADGE_VARIANT: Record<ContentStatus, "success" | "warning" | "neutral"> = {
  published: "success",
  draft: "warning",
  archived: "neutral",
};
const STATUS_LABEL: Record<ContentStatus, string> = { published: "Published", draft: "Draft", archived: "Archived" };

function AssessmentResultsInner({ assessmentId }: { assessmentId: string }) {
  const subdomain = useSubdomain();
  const router = useRouter();

  const assessmentQuery = useQuery({
    queryKey: ["standalone-assessment", assessmentId, subdomain],
    queryFn: () => fetchStandaloneAssessment(assessmentId, subdomain),
  });
  const assessment = assessmentQuery.data;

  return (
    <div className="flex min-h-screen flex-col bg-surface">
      {/* Same three-column grid header as `assessment-editor-client.tsx`/`create-course-client.tsx` —
          "Assessment Builder" pinned to the true left edge, Published/Draft + Preview pinned to the
          true right edge, title in a centered, capped middle column — so this page reads as the same
          fullscreen editor chrome, just without a step row (mirrors `course-performance-client.tsx`'s
          own identical split from the course wizard's header). */}
      <div className="sticky top-0 z-20 shrink-0 border-b border-border bg-white">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,72rem)_minmax(0,1fr)] items-start">
          <div className="flex items-center py-4 pl-6">
            <button
              type="button"
              onClick={() => router.push("/studio/assessment")}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-secondary hover:text-primary"
            >
              <ChevronLeft className="h-4 w-4" />
              Assessment Builder
            </button>
          </div>

          <div className="min-w-0 px-8 py-4">
            <h1 className="truncate text-xl font-bold text-primary">{assessment?.title ?? "Results"}</h1>
            <p className="truncate text-sm text-muted">View learner attempts and scores for this assessment.</p>
          </div>

          <div className="flex items-center justify-end gap-3 py-4 pr-6">
            {assessment && <Badge variant={STATUS_BADGE_VARIANT[assessment.status]}>{STATUS_LABEL[assessment.status]}</Badge>}
            {assessment && (
              <a
                href={`/learning/my-assessments/${assessmentId}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
              >
                <Eye className="h-4 w-4" />
                Preview
              </a>
            )}
          </div>
        </div>
      </div>

      {/* No `max-w-6xl` cap here (unlike the editor's own `<main>`) — Results' stat cards + table get
          the full width, same "let this specific content breathe" call as `course-performance-client`. */}
      <main className="flex-1 px-6 pt-8 pb-12">
        {!assessment ? (
          assessmentQuery.isError ? (
            <p className="banner-error">Couldn&apos;t load this assessment. Try refreshing.</p>
          ) : (
            <p className="text-sm text-muted">Loading…</p>
          )
        ) : (
          <QuizResultsPanel contentItemId={assessmentId} />
        )}
      </main>
    </div>
  );
}

export default function AssessmentResultsClient({ assessmentId, subdomain }: { assessmentId: string; subdomain: string }) {
  return (
    <SubdomainProvider subdomain={subdomain}>
      <AssessmentResultsInner assessmentId={assessmentId} />
    </SubdomainProvider>
  );
}
