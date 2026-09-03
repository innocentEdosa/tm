/**
 * What a rating/review is attached to — a course (`course-player-client.tsx`'s own header/Reviews
 * tab) or a standalone assessment (`my-assessments/[assessmentId]/assessment-player-client.tsx`'s
 * Reviews tab). One shared `course_reviews` table backs both (see that table's own doc comment), and
 * this is the one place that turns "which kind, which id" into the right endpoint/query key for
 * `reviews-tab-content.tsx` and `leave-rating-modal.tsx` — so adding a third reviewable thing later
 * only ever means adding one more case here, not touching either of those components.
 */
export type ReviewTarget = { type: "course"; id: string } | { type: "assessment"; id: string };

/** `?asLearner=true` only applies to courses — `isCourseVisibleToCaller`'s own manage-bypass-unless-
 * asLearner nuance has no equivalent for `isContentItemVisibleToCaller` (see that function's own doc
 * comment in `tenant-course-routes.ts`), so the query param would be meaningless noise there. */
export function reviewsEndpoint(target: ReviewTarget): string {
  return target.type === "course" ? `/courses/${target.id}/reviews?asLearner=true` : `/content-items/${target.id}/reviews`;
}

export function myReviewEndpoint(target: ReviewTarget): string {
  return target.type === "course" ? `/courses/${target.id}/reviews/mine?asLearner=true` : `/content-items/${target.id}/reviews/mine`;
}

/** Stable per-target query key prefix, shared by the reviews list, "mine" lookup, and the mutation's
 * own invalidation in `leave-rating-modal.tsx` — one target always produces the same tuple regardless
 * of which of those three call sites builds it. */
export function reviewQueryKeyBase(target: ReviewTarget): [string, string] {
  return [target.type, target.id];
}
