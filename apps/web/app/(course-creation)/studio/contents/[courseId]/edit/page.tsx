import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import CreateCourseClient from "@/app/(course-creation)/studio/contents/create/create-course-client";

/**
 * "On edit" — reopens an existing course in the same fullscreen, step-based flow as
 * `/studio/contents/create`, instead of the old tabbed editor. Same "no shell" route group as
 * `create/page.tsx` (`(course-creation)`, no `layout.tsx`). The old tabbed editor
 * (`(dashboard-shell)/studio/contents/[courseId]/page.tsx`) is left fully in place — it's still
 * reachable directly.
 */
export default async function EditCoursePage({ params, searchParams }: { params: Promise<{ courseId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { courseId } = await params;
  const { tab } = await searchParams;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.manage")) {
    redirect("/studio/contents");
  }

  return <CreateCourseClient subdomain={subdomain} courseId={courseId} initialStep={tab} />;
}
