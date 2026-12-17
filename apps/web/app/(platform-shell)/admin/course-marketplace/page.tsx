"use client";

// Super Admin Course Marketplace list. It is the tenant course list (same component, same look) pointed at the
// Platform workspace: only the heading, the links and the extra "Pending Requests" button differ.
import Link from "next/link";
import { Button } from "@tm/ui";
import CoursesListClient from "@/app/(dashboard-shell)/studio/contents/courses-list-client";
import { PlatformStudioProvider, PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";

export default function CourseMarketplaceAdminPage() {
  return (
    <PlatformStudioProvider>
      <CoursesListClient
        canManage
        subdomain={PLATFORM_WORKSPACE_SUBDOMAIN}
        heading={{
          title: "Course Marketplace",
          subtitle: "Courses you author here become available for every tenant to browse and select.",
          actions: (
            <Link href="/admin/course-marketplace/selections">
              <Button type="button" variant="outline">
                Pending Requests
              </Button>
            </Link>
          ),
        }}
      />
    </PlatformStudioProvider>
  );
}
