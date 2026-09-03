import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AssessmentEditorClient from "../assessment-editor-client";

/** Standalone Assessments — editing an existing one. Mirrors `courses/[courseId]/page.tsx`'s exact
 * session/permission-check pattern (`course.view` or `course.manage`; the client component itself
 * renders read-only when the caller lacks `course.manage`). Lives in the `(assessment-builder)`
 * route group (no `layout.tsx`) so it renders full-screen — same "no shell" pattern as
 * `(course-creation)`/`(course-player)`. */
export default async function AssessmentEditorPage({ params }: { params: Promise<{ assessmentId: string }> }) {
  const { assessmentId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.view") && !permissions.includes("course.manage")) {
    redirect("/dashboard");
  }

  return <AssessmentEditorClient assessmentId={assessmentId} canManage={permissions.includes("course.manage")} subdomain={subdomain} />;
}
