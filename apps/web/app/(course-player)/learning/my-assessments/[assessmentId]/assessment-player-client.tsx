"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Star, X } from "lucide-react";
import { tenantFetch } from "@/lib/tenant-api-client";
import { SubdomainProvider, useSubdomain } from "@/lib/subdomain-context";
import { fetchQuizDetail } from "@/lib/quiz-api-client";
import type { CourseReview } from "@/lib/course-api-types";
import QuizPlayer from "../../play/[courseId]/quiz-player";
import LeaveRatingModal from "../../play/[courseId]/leave-rating-modal";
import { myReviewEndpoint, reviewQueryKeyBase, type ReviewTarget } from "../../play/[courseId]/review-target";

function AssessmentPlayerInner({ assessmentId }: { assessmentId: string }) {
  const subdomain = useSubdomain();
  const [ratingModalOpen, setRatingModalOpen] = useState(false);
  const reviewTarget: ReviewTarget = { type: "assessment", id: assessmentId };

  // Same query key `quiz-player.tsx` uses internally for this `contentItemId` — React Query dedupes
  // the fetch, so this header gets the title for free without an extra round trip.
  const detailQuery = useQuery({ queryKey: ["quiz-detail", assessmentId, subdomain], queryFn: () => fetchQuizDetail(assessmentId, subdomain) });

  const myReviewQuery = useQuery({
    queryKey: ["player-my-review", ...reviewQueryKeyBase(reviewTarget), subdomain],
    queryFn: async () => {
      const { data } = await tenantFetch<{ data: CourseReview | null }>(myReviewEndpoint(reviewTarget), { subdomain });
      return data;
    },
  });

  return (
    <div className="flex h-screen flex-col bg-slate-50">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-white px-4">
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/learning/my-assessments" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-secondary hover:bg-slate-100" title="Back to My Assessments">
            <X className="h-4 w-4" />
          </Link>
          <p className="truncate text-sm font-semibold text-primary">{detailQuery.data?.title ?? "Assessment"}</p>
        </div>
        {/* The only surviving piece of the old Overview/Reviews tab footer (now removed so the quiz
         * itself can take the full screen) — still lets a learner rate/review the assessment via
         * `LeaveRatingModal` below, same as the course player's own header button. There's no Reviews
         * tab to browse other people's reviews anymore, only the ability to leave one's own. */}
        <button
          type="button"
          onClick={() => setRatingModalOpen(true)}
          className="flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-medium text-secondary hover:bg-slate-100 hover:text-primary"
        >
          <Star className="h-4 w-4" />
          {myReviewQuery.data ? "Update your rating" : "Leave a rating"}
        </button>
      </header>

      <LeaveRatingModal open={ratingModalOpen} onClose={() => setRatingModalOpen(false)} target={reviewTarget} myReview={myReviewQuery.data ?? null} />

      {/* No more tab strip below — the quiz fills the entire remaining viewport. `overflow-hidden`
       * here (not `overflow-y-auto`) since `QuizPlayer`'s own `fillHeight` mode handles scrolling
       * internally (its middle question area scrolls on its own, its progress bar/nav stay pinned) —
       * a scrollable `<main>` on top of that would just produce a confusing second scrollbar. */}
      <main className="flex-1 overflow-hidden bg-white">
        <QuizPlayer contentItemId={assessmentId} fillHeight />
      </main>
    </div>
  );
}

export default function AssessmentPlayerClient({ assessmentId, subdomain }: { assessmentId: string; subdomain: string }) {
  return (
    <SubdomainProvider subdomain={subdomain}>
      <AssessmentPlayerInner assessmentId={assessmentId} />
    </SubdomainProvider>
  );
}
