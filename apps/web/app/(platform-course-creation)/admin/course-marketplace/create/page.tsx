import CreateCourseClient from "@/app/(course-creation)/studio/contents/create/create-course-client";
import { PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";

export default function PlatformCreateCoursePage() {
  return <CreateCourseClient subdomain={PLATFORM_WORKSPACE_SUBDOMAIN} />;
}
