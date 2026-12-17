import { redirect } from "next/navigation";
import { getPlatformSession } from "@/lib/platform-session";
import { PlatformStudioProvider } from "@/lib/studio-mode";

/**
 * Fullscreen course creation/editing for the Super Admin's Course Marketplace — the same studio the
 * tenant uses (`(course-creation)`), pointed at the Platform workspace. No shell chrome, like the
 * tenant side; only the Super Admin session gate and the studio mode differ.
 */
export default async function PlatformCourseCreationLayout({ children }: { children: React.ReactNode }) {
  const session = await getPlatformSession();
  if (!session.authenticated) redirect("/platform/login");
  return <PlatformStudioProvider>{children}</PlatformStudioProvider>;
}
