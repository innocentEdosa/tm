import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AssessmentEditorClient from "../assessment-editor-client";

/** Standalone Assessments — the "Create Content → Quiz/Assignment" entry point. Only `course.manage`
 * (creation, not just viewing) — mirrors `courses/create/page.tsx`'s own gate. Lives in the
 * `(assessment-builder)` route group (no `layout.tsx`) so it renders full-screen, matching the
 * reference builder's own fullscreen layout — same "no shell" pattern as `(course-creation)`. */
export default async function NewAssessmentPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.manage")) {
    redirect("/dashboard");
  }

  return <AssessmentEditorClient assessmentId={null} canManage subdomain={subdomain} />;
}
