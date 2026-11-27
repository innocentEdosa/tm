import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import AiDraftWorkspaceClient from "./ai-draft-workspace-client";

/** A saved AI course draft: outline review → lesson review → create. Reopening this URL resumes
 * exactly where the draft was left (the server holds all the state). */
export default async function AiDraftPage({ params }: { params: Promise<{ draftId: string }> }) {
  const { draftId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];
  if (!permissions.includes("course.manage")) redirect("/studio/contents");

  return <AiDraftWorkspaceClient subdomain={subdomain} draftId={draftId} />;
}
