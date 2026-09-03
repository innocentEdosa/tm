import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import MyAssessmentsClient from "./my-assessments-client";

/**
 * My Assessments — every standalone assessment (a courseless `content_items` row) assigned to the
 * signed-in user (directly, via department, via role, or "everyone"), mirroring `my-courses/page.tsx`
 * exactly: open to any authenticated tenant user, not gated on `course.view`/`course.manage` — "My
 * Learning" is accessible by everyone; per-assessment visibility is enforced by the backend's own
 * assignment-visibility check (`isContentItemVisibleToCaller`), not a permission key.
 */
export default async function MyAssessmentsPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);

  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  return <MyAssessmentsClient subdomain={subdomain} />;
}
