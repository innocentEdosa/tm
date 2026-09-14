"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageSquarePlus, Users } from "lucide-react";
import { Card } from "@tm/ui";
import { tenantFetch } from "@/lib/tenant-api-client";
import { useSubdomain } from "@/lib/subdomain-context";
import { aggregateLearnerProgress, type Curriculum, type CourseLearnerProgressRow, type CourseReview } from "@/lib/course-api-types";
import LearnersTab from "./learners-tab";
import ReviewsTab from "./reviews-tab";

type Section = "learners" | "reviews";

/**
 * Nav badge counts read from the exact same query keys `LearnersTab`/`ReviewsTab` themselves fetch
 * with — react-query dedupes by key, so this never issues a second network request, only reuses
 * whatever's already in (or about to land in) the cache. Same "read once, share the cache" precedent
 * `course-editor-client.tsx` already established for its own header lesson-count. Kept intentionally
 * light (just the counts, not the full sortable/filterable state each tab owns for itself).
 */
function useSectionCounts(courseId: string) {
  const subdomain = useSubdomain();

  const curriculumQuery = useQuery({
    queryKey: ["course-curriculum", courseId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: Curriculum }>(`/courses/${courseId}/curriculum`, { subdomain });
      return data;
    },
  });
  const progressQuery = useQuery({
    queryKey: ["course-learner-progress", courseId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: CourseLearnerProgressRow[] }>(`/courses/${courseId}/progress/learners`, { subdomain });
      return data;
    },
  });
  const reviewsQuery = useQuery({
    queryKey: ["course-reviews", courseId, subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: CourseReview[] }>(`/courses/${courseId}/reviews`, { subdomain });
      return data;
    },
  });

  const totalContentItems = curriculumQuery.data
    ? curriculumQuery.data.modules.reduce((sum, m) => sum + (m.contentItems?.length ?? 0), 0) + curriculumQuery.data.standaloneContentItems.length
    : 0;
  const learnerCount = progressQuery.data ? aggregateLearnerProgress(progressQuery.data, totalContentItems).length : 0;
  const reviewCount = reviewsQuery.data?.length ?? 0;

  return { learnerCount, reviewCount };
}

/**
 * The Performance top-tab: a left sub-nav card + a right content card (two separate cards with a gap
 * between them, not one merged panel — matches `curriculum-tab.tsx`'s "Course Outline" card's own
 * icon/spacing language one level up). "Learners" (the reference product's own "Subscribers", renamed
 * per spec) and "Reviews" are real, clickable sections.
 */
export default function PerformanceShell({
  courseId,
  courseName,
  readOnly,
  currentUserEmail,
}: {
  courseId: string;
  courseName: string;
  readOnly: boolean;
  currentUserEmail: string;
}) {
  const [section, setSection] = useState<Section>("learners");
  const { learnerCount, reviewCount } = useSectionCounts(courseId);

  const sections: { id: Section; label: string; icon: React.ReactNode; count: number }[] = [
    { id: "learners", label: "Learners", icon: <Users className="h-4 w-4" />, count: learnerCount },
    { id: "reviews", label: "Reviews", icon: <MessageSquarePlus className="h-4 w-4" />, count: reviewCount },
  ];

  return (
    <div className="flex gap-6">
      <Card className="w-64 shrink-0 p-3">
        <ul className="flex flex-col gap-1">
          {sections.map((s) => {
            const active = section === s.id;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium ${
                    active ? "bg-cta/5 text-cta" : "text-secondary hover:bg-slate-50"
                  }`}
                  onClick={() => setSection(s.id)}
                >
                  <span className="shrink-0">{s.icon}</span>
                  <span className="flex-1">{s.label}</span>
                  <span
                    className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium ${
                      active ? "bg-cta text-white" : "bg-slate-100 text-secondary"
                    }`}
                  >
                    {s.count}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </Card>
      <Card className="min-w-0 flex-1 p-6">
        {section === "learners" && <LearnersTab courseId={courseId} courseName={courseName} />}
        {section === "reviews" && <ReviewsTab courseId={courseId} readOnly={readOnly} currentUserEmail={currentUserEmail} />}
      </Card>
    </div>
  );
}
