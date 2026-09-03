import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import TnaResponseViewClient from "./tna-response-view-client";

export default async function TnaResponseViewPage({
  params,
}: {
  params: Promise<{ exerciseId: string; assignmentId: string }>;
}) {
  const { exerciseId, assignmentId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  // Deliberately NOT gated on tna.manage/tna.view here — someone with neither (e.g. a CEO assigned
  // as an approver on one response in this assignment, purely via a notification link) still needs
  // to reach this page. The real gate is server-side, in the data-fetching endpoints themselves
  // (GET .../assignments/:assignmentId plus the approver/comment routes), which 404 for a caller
  // who's neither tna.manage/tna.view NOR an assigned approver.
  if (!session.authenticated || session.mustChangePassword) {
    redirect("/tenant");
  }

  const canManage = session.permissions.includes("tna.manage");

  return (
    <TnaResponseViewClient
      subdomain={subdomain}
      exerciseId={exerciseId}
      assignmentId={assignmentId}
      canManage={canManage}
      currentUserId={session.id}
    />
  );
}
