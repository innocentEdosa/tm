"use client";

import { useQuery } from "@tanstack/react-query";
import { fetchAttachmentDownloadUrl } from "@/lib/attachment-client";
import { ProtectedVideo } from "./protected-video";

/**
 * Quiz & Assessment Module — renders one question/choice media attachment (image, video, or audio)
 * given only its `file_attachments` id. Resolves a fresh presigned download URL on every mount rather
 * than caching it long-term (it expires) — shared by the assessment builder's own previews and the
 * learner-facing `QuizPlayer`, so a question's media only ever needs to be uploaded once and both
 * sides render it identically.
 */
export default function AttachmentMedia({
  attachmentId,
  subdomain,
  kind,
  className,
  alt = "",
}: {
  attachmentId: string;
  subdomain: string;
  kind: "image" | "video" | "audio";
  className?: string;
  alt?: string;
}) {
  const query = useQuery({
    queryKey: ["attachment-download-url", attachmentId, subdomain],
    queryFn: () => fetchAttachmentDownloadUrl(attachmentId, subdomain),
  });

  if (query.isLoading) {
    return <div className={`animate-pulse rounded-lg bg-slate-100 ${className ?? ""}`} />;
  }
  if (query.isError || !query.data) {
    return <div className={`flex items-center justify-center rounded-lg bg-slate-100 text-xs text-muted ${className ?? ""}`}>Unavailable</div>;
  }

  if (kind === "image") {
    // eslint-disable-next-line @next/next/no-img-element -- a short-lived presigned URL, not a static asset `next/image` can optimize
    return <img src={query.data} alt={alt} className={className} />;
  }
  if (kind === "video") {
    return <ProtectedVideo src={query.data} className={className} />;
  }
  return <audio src={query.data} controls controlsList="nodownload" onContextMenu={(e) => e.preventDefault()} className={className} />;
}
