import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import { parseCourseSource } from "@/lib/course-source-context";
import CreateCourseClient from "./create-course-client";

/**
 * The fullscreen "Create a course" page — replaces the old "Untitled course" quick-create (which
 * dropped straight into the tabbed editor with placeholder details) with an upfront details step,
 * matching the reference product's fullscreen creation flow. Lives in its own route group
 * (`(course-creation)`, no `layout.tsx`) so it renders with none of `(dashboard-shell)`'s sidebar/
 * topbar chrome — same "no shell" pattern as `(course-player)`.
 *
 * `?trainingRequestId=` / `?tnaResponseId=…` pre-fill the course from an approved Training Request or
 * TNA response — used by their "Create course" → "Create manually" action.
 */
export default async function CreateCoursePage({ searchParams }: { searchParams: Promise<{ trainingRequestId?: string; tnaExerciseId?: string; tnaAssignmentId?: string; tnaResponseId?: string }> }) {
  const params = await searchParams;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.manage")) {
    redirect("/studio/contents");
  }

  return <CreateCourseClient subdomain={subdomain} source={parseCourseSource(params)} />;
}
