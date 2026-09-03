import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AssessmentPlayerClient from "./assessment-player-client";

/**
 * The learner "take assessment" screen for a standalone assessment (a `content_items` row with
 * `courseId: null`) — just `QuizPlayer` (reused verbatim from the course player, since it's already
 * keyed purely on `contentItemId`) behind this route's own minimal header, no course curriculum
 * sidebar since there's no course. Lives outside `(dashboard-shell)` for the same reason
 * `learning/play/[courseId]` does: opened in a new tab from My Assessments, distraction-free. Open to
 * any authenticated tenant user — per-assessment assignment visibility is enforced server-side
 * (`isContentItemVisibleToCaller`), not a permission key here.
 */
export default async function AssessmentPlayerPage({ params }: { params: Promise<{ assessmentId: string }> }) {
  const { assessmentId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);

  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  return <AssessmentPlayerClient assessmentId={assessmentId} subdomain={subdomain} />;
}
