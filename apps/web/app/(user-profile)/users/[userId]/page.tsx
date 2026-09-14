import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getTenantSession } from "@/lib/tenant-session";
import UserProfileClient from "./user-profile-client";

/**
 * The fullscreen User Profile page — reachable from `/settings/team` (admin clicking a member
 * row) and from the header (a user clicking their own name). Lives in its own route group
 * (`(user-profile)`, no `layout.tsx`) so it renders with none of `(dashboard-shell)`'s sidebar/
 * topbar chrome — same "no shell" pattern as `(course-creation)`/`(course-player)`.
 */
export default async function UserProfilePage({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params;
  const headerList = await headers();
  const subdomain = headerList.get("x-tenant-subdomain") ?? "";
  const session = await getTenantSession(subdomain);

  if (!session.authenticated) {
    redirect("/tenant");
  }
  if (session.mustChangePassword) {
    redirect("/set-password");
  }

  const isSelf = session.id === userId;
  const canManageMembers =
    session.permissions.includes("manage_team_members") ||
    session.permissions.includes("team.edit") ||
    session.permissions.includes("team.view.all");
  if (!isSelf && !canManageMembers) {
    redirect("/dashboard");
  }

  return <UserProfileClient subdomain={subdomain} userId={userId} viewerId={session.id} isSelf={isSelf} canEdit={canManageMembers} />;
}
