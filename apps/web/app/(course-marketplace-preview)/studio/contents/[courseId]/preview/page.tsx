import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import CoursePreviewClient from "./course-preview-client";

/**
 * Standard Course Preview for a tenant's own course — the same full-screen, no-app-shell preview
 * experience as the learning marketplace's course detail page
 * (`(course-marketplace-preview)/learning/marketplace/[platformCourseId]`, same route group), just
 * pointed at a real `courses.id` instead of a `platform_courses.id`. Reached from the course editor's
 * Preview button and the Admin Content Builder's ("Contents" list) course-title click.
 *
 * Access is enforced per-course by the API (`isCourseVisibleToCaller` — `course.manage` sees every
 * course including drafts; everyone else only their assigned, matching `GET .../curriculum`'s own
 * model), not gated here — any authenticated tenant user may reach this route, same as "My Learning".
 */
export default async function CoursePreviewPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";

  const session = await getTenantSession(subdomain);
  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  return <CoursePreviewClient subdomain={subdomain} courseId={courseId} canManage={session.permissions.includes("course.manage")} />;
}
