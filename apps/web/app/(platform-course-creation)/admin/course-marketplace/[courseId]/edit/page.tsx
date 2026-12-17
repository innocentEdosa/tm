import CreateCourseClient from "@/app/(course-creation)/studio/contents/create/create-course-client";
import { PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";

export default async function PlatformEditCoursePage({ params, searchParams }: { params: Promise<{ courseId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { courseId } = await params;
  const { tab } = await searchParams;
  return <CreateCourseClient subdomain={PLATFORM_WORKSPACE_SUBDOMAIN} courseId={courseId} initialStep={tab} />;
}
