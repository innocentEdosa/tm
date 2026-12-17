"use client";

import { useQuery } from "@tanstack/react-query";
import { useSubdomain } from "@/lib/subdomain-context";
import { ProtectedVideo } from "@/app/_shared/protected-video";

// `/tenant-api/*` needs `subdomain` as an explicit query param to resolve who's logged in
// (`tenant-user-context.ts`'s own `onRequest` hook) — every other API call in this app goes through a
// helper that already appends it (`tenant-api-client.ts`'s `tenantFetch`); this component talks to the
// proxy directly instead (like `scorm-embed.tsx`'s own launch fetch), so it has to append it itself.
async function fetchDownloadUrl(attachmentId: string, subdomain: string): Promise<string> {
  const res = await fetch(`/tenant-api/tenant/attachments/${attachmentId}/download-url?subdomain=${encodeURIComponent(subdomain)}`, { credentials: "include" });
  if (!res.ok) throw new Error(res.status === 404 ? "This video is no longer available." : "Unable to load this video.");
  const body = await res.json();
  return body.data.downloadUrl;
}

/**
 * Plays an uploaded (R2-backed) video lesson — mirrors `scorm-embed.tsx`'s exact fetch-then-render
 * shape (a presigned URL resolved through the existing attachment route, never stored). The download
 * URL is deliberately longer-lived for a video specifically (`tenant-attachment-routes.ts`'s
 * `download-url` route, `VIDEO_DOWNLOAD_URL_EXPIRY_SECONDS`) — a `<video>` tag keeps re-requesting
 * byte ranges from this same URL for as long as playback continues, unlike a document fetched once.
 */
export default function UploadedVideoEmbed({ attachmentId, title, onEnded }: { attachmentId: string; title: string; onEnded: () => void }) {
  const subdomain = useSubdomain();
  const { data: downloadUrl, error } = useQuery({
    queryKey: ["video-attachment-download-url", attachmentId, subdomain],
    queryFn: () => fetchDownloadUrl(attachmentId, subdomain),
  });

  if (error) {
    return <div className="flex aspect-video w-full items-center justify-center bg-slate-900 px-6 text-center text-sm text-slate-400">{(error as Error).message}</div>;
  }

  if (!downloadUrl) {
    return <div className="flex aspect-video w-full items-center justify-center bg-slate-900 text-sm text-slate-400">Loading…</div>;
  }

  return <ProtectedVideo src={downloadUrl} onEnded={onEnded} title={title} />;
}
