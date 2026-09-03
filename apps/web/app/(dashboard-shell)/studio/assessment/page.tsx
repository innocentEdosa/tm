import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AssessmentBuilderClient from "./assessment-builder-client";

/** Standalone Assessments — mirrors `courses/page.tsx`'s exact session/permission-check pattern. */
export default async function AssessmentBuilderPage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  if (!permissions.includes("course.view") && !permissions.includes("course.manage")) {
    redirect("/dashboard");
  }

  return <AssessmentBuilderClient canManage={permissions.includes("course.manage")} subdomain={subdomain} />;
}
