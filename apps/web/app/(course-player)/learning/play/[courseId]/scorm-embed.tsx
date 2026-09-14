"use client";

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { createScormApi, type LaunchData } from "@/lib/scorm-rte-api";
import { useSubdomain } from "@/lib/subdomain-context";

declare global {
  interface Window {
    API?: ReturnType<typeof createScormApi>;
  }
}

// `/tenant-api/*` needs `subdomain` as an explicit query param to resolve who's logged in
// (`tenant-user-context.ts`'s own `onRequest` hook) — every other API call in this app goes through a
// helper that already appends it (`tenant-api-client.ts`'s `tenantFetch`); these SCORM runtime calls
// talk to the proxy directly instead, so each one has to append it itself.
async function fetchLaunchData(contentItemId: string, subdomain: string): Promise<LaunchData> {
  const res = await fetch(`/tenant-api/tenant/content-items/${contentItemId}/scorm/launch?subdomain=${encodeURIComponent(subdomain)}`, { credentials: "include" });
  if (!res.ok) throw new Error(res.status === 404 ? "This package hasn't been imported yet." : "Unable to load this SCORM package.");
  const body = await res.json();
  return body.data;
}

/**
 * Embeds a single SCO inline in the course player's content pane — the same launch-fetch +
 * `window.API` injection as the standalone `/learning/scorm/[contentItemId]` page
 * (`scorm-launcher-client.tsx`), just sized to sit inside this layout instead of owning the whole
 * page. The SCO commits its own progress via `createScormApi`'s synchronous `.../scorm/cmi` XHR,
 * which is why `player-content.tsx` hides the generic "Mark as complete" control for this type.
 */
export default function ScormEmbed({ contentItemId }: { contentItemId: string }) {
  const subdomain = useSubdomain();
  const { data: launchData, error } = useQuery({
    queryKey: ["scorm-launch", contentItemId, subdomain],
    queryFn: () => fetchLaunchData(contentItemId, subdomain),
  });

  useEffect(() => {
    if (!launchData) return;
    window.API = createScormApi(launchData, contentItemId, subdomain);
    return () => {
      delete window.API;
    };
  }, [launchData, contentItemId, subdomain]);

  if (error) {
    return <div className="banner-error m-4">{(error as Error).message}</div>;
  }

  if (!launchData) {
    return <div className="flex h-[70vh] items-center justify-center bg-slate-50 text-sm text-muted">Loading…</div>;
  }

  // `entryPointUrl` is also a `/tenant-api/*` route (the SCORM file proxy) — same subdomain
  // requirement as the launch/commit calls above, appended here since the server has no reason to
  // know this app's own query-param convention.
  const scoSrc = `${launchData.entryPointUrl}?subdomain=${encodeURIComponent(subdomain)}`;
  return <iframe title="SCORM content" src={scoSrc} className="h-[70vh] w-full border-0 bg-white" />;
}
