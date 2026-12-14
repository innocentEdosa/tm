import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import CoursePerformanceClient from "./course-performance-client";

/**
 * Performance's own fullscreen route (spec: separated out of the course editor's step wizard) — a
 * course's learner/review activity is a monitoring view of a course that already exists, not a step
 * in setting one up, so it lives here instead of as a step in `create-course-client.tsx`. Same "no
 * shell" route group as `create/page.tsx`/`[courseId]/edit/page.tsx` (`(course-creation)`, no
 * `layout.tsx`) so it renders with the same fullscreen chrome as the rest of the course editor, not
 * the dashboard sidebar/topbar. Reached from the course list's row actions. Mirrors
 * `[courseId]/page.tsx`'s exact session/permission pattern.
 */
export default async function CoursePerformancePage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];
  const currentUserEmail = session.authenticated && !session.mustChangePassword ? session.email : "";

  if (!permissions.includes("course.view") && !permissions.includes("course.manage")) {
    redirect("/studio/contents");
  }

  return (
    <CoursePerformanceClient
      courseId={courseId}
      readOnly={!permissions.includes("course.manage")}
      currentUserEmail={currentUserEmail ?? ""}
      subdomain={subdomain}
    />
  );
}
