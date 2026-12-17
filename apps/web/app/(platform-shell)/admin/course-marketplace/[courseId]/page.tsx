"use client";

// A marketplace course's home in the Super Admin shell: status, publish/archive, adoption by tenants,
// and the way into the editor. Authoring itself happens in the same fullscreen studio the tenant uses
// (`./edit`, mounted from `(platform-course-creation)`), against the Platform workspace.
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { Badge, Button } from "@tm/ui";
import { PlatformStudioProvider, PLATFORM_WORKSPACE_SUBDOMAIN } from "@/lib/studio-mode";
import { tenantFetch } from "@/lib/tenant-api-client";
import PlatformCoursePerformancePanel from "./platform-course-performance-panel";

interface PlatformCourseHeader {
  id: string;
  title: string;
  status: string;
}

type LoadState =
  | { status: "loading" }
  | { status: "unauthenticated" }
  | { status: "error" }
  | { status: "ready"; data: PlatformCourseHeader };

function statusBadgeVariant(status: string): "success" | "accent" | "neutral" | "warning" {
  if (status === "active") return "success";
  if (status === "draft") return "neutral";
  return "warning";
}

export default function PlatformCourseDetailPage() {
  return (
    <PlatformStudioProvider>
      <PlatformCourseDetail />
    </PlatformStudioProvider>
  );
}

function PlatformCourseDetail() {
  const router = useRouter();
  const params = useParams<{ courseId: string }>();
  const courseId = params.courseId;

  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
    tenantFetch<{ data: PlatformCourseHeader }>(`/courses/${courseId}`, { subdomain: PLATFORM_WORKSPACE_SUBDOMAIN })
      .then((json) => {
        if (!cancelled) setState({ status: "ready", data: json.data });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [courseId, reloadToken]);

  useEffect(() => {
    if (state.status === "unauthenticated") router.replace("/platform/login");
  }, [state.status, router]);

  async function setStatus(status: string) {
    setActionError(null);
    try {
      await tenantFetch(`/courses/${courseId}`, { method: "PATCH", subdomain: PLATFORM_WORKSPACE_SUBDOMAIN, body: { status } });
      setReloadToken((t) => t + 1);
    } catch (err) {
      setActionError((err as Error).message || "Couldn't update status.");
    }
  }

  if (state.status === "loading" || state.status === "unauthenticated") {
    return <p className="mx-auto max-w-5xl text-sm text-slate-600">Loading…</p>;
  }
  if (state.status === "error") {
    return (
      <div role="alert" className="banner-error mx-auto max-w-5xl">
        Couldn&apos;t load this course.
      </div>
    );
  }

  const course = state.data;

  return (
    <div className="mx-auto max-w-5xl">
      <Link href="/admin/course-marketplace" className="cursor-pointer text-sm text-cta hover:underline">
        ← Back to Course Marketplace
      </Link>

      <div className="mb-4 mt-4 flex items-start justify-between gap-4">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-bold text-primary">{course.title}</h1>
          <Badge variant={statusBadgeVariant(course.status)}>{course.status}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <Link href={`/admin/course-marketplace/${courseId}/edit`}>
            <Button type="button" variant="outline">
              Edit course
            </Button>
          </Link>
          {course.status !== "active" && (
            <Button type="button" onClick={() => setStatus("active")}>
              Publish
            </Button>
          )}
          {course.status === "active" && (
            <Button type="button" variant="outline" onClick={() => setStatus("archived")}>
              Archive
            </Button>
          )}
        </div>
      </div>

      {actionError && (
        <div role="alert" className="banner-error mb-4">
          {actionError}
        </div>
      )}

      <PlatformCoursePerformancePanel courseId={courseId} />
    </div>
  );
}
