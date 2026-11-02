import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import TrainingNeedView from "./training-need-view";

export default async function ViewTrainingNeedPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);
  const permissions = session.authenticated && !session.mustChangePassword ? session.permissions : [];

  const canManageAll = permissions.includes("training_request.manage.all");
  const canApprove = permissions.includes("training_request.approve");
  if (!session.authenticated || session.mustChangePassword) {
    redirect("/tenant");
  }
  // Deliberately NOT gated on a training_request.* permission here — someone with none (e.g. an
  // approver assigned to this one request, arriving via a notification link) still needs to reach
  // this page. The real gate is server-side: the detail/approver/comment endpoints 403/404 for a
  // caller who has no permission AND isn't an assigned approver (or the creator, for comments).

  return (
    <TrainingNeedView
      subdomain={subdomain}
      trainingNeedId={id}
      canApprove={canApprove || canManageAll}
      canManageApprovals={canManageAll || canApprove}
      currentUserId={session.id}
    />
  );
}
