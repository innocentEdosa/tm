import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import DashboardHomeClient from "./dashboard-home-client";

// The rest of this dashboard (team roster, Training Requests, approvals, etc.) is still deferred to
// a later spec — Personal Learning Analytics (this pass) is the first piece of real, non-fabricated
// content here: a compact "My Learning" widget for the signed-in user's own courses/assessments/
// participation, self-scoped exactly like the full breakdown at /learning/analytics.
export default async function DashboardHomePage() {
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);

  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  return <DashboardHomeClient subdomain={subdomain} />;
}
