import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import LearningAnalyticsClient from "./learning-analytics-client";

/**
 * Personal Learning Analytics — SELF-SCOPED, open to any authenticated tenant user (no permission
 * gate, mirroring "My Courses"/"My Assessments" under this same Skill Profile > Analytics nav entry)
 * since it only ever shows the signed-in user their own data (`GET /tenant/my-learning-analytics`
 * is scoped server-side to `request.user.id`, never a client-supplied user id). The org-wide/admin
 * equivalent is the separate "Reports & Insights" nav entry — not this page, and not this pass.
 */
export default async function LearningAnalyticsPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);

  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  return <LearningAnalyticsClient subdomain={subdomain} />;
}
