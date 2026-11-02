import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AssessmentResultsClient from "./assessment-results-client";

/**
 * Standalone Assessments — Results' own fullscreen route (mirrors `(course-creation)/studio/contents/
 * [courseId]/performance/page.tsx`'s exact split: a quiz's learner-attempt activity is a monitoring
 * view of an assessment that already exists, not a step in building one, so it lives here instead of
 * as a tab in `assessment-editor-client.tsx`). Same "no shell" route group as the editor itself
 * (`(assessment-builder)`, no `layout.tsx`). Reached from the Assessment Builder list's row action.
 * Mirrors `[assessmentId]/page.tsx`'s exact session/permission pattern.
 */
export default async function AssessmentResultsPage({ params }: { params: Promise<{ assessmentId: string }> }) {
  const { assessmentId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.view") && !permissions.includes("course.manage")) {
    redirect("/dashboard");
  }

  return <AssessmentResultsClient assessmentId={assessmentId} subdomain={subdomain} />;
}
