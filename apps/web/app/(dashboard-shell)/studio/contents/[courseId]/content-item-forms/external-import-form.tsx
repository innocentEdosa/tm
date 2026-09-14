"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, Input, Button } from "@tm/ui";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import { uploadFileToPresignedUrl } from "@/lib/course-editor-adapter";
import { useOptionalSubdomain } from "@/lib/subdomain-context";
import { fetchVideoGenerationJobs, retryVideoGenerationJob, type VideoGenerationJobStatus } from "@/lib/ai-video-generation";
import { type ContentItemTarget, type ContentItem } from "@/lib/course-api-types";
import { useAutoSaveContentItem } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, LessonResourcesSection, SectionHeading } from "./lesson-form-sections";

const VIDEO_JOB_POLL_MS = 5000;

type SubChoice = "url" | "scorm";

/**
 * The `external_import` content-item form — a sub-choice between a plain external URL and a real
 * SCORM 1.2 package upload (upload-url → PUT bytes → import, spec 027). SCORM upload always needs a
 * real module (the real import is module-scoped) — the SCORM tab is hidden when adding a standalone
 * lesson (`target` has no `moduleId`).
 *
 * Only the URL sub-choice gets the Lesson Details/Content/Resources structure and autosaves (once a
 * title and URL are both present) — SCORM is a bulk multi-SCO import, not a single lesson being
 * authored, so it keeps its own simpler create-then-upload-then-import flow with nothing to attach
 * resources to.
 *
 * Pass `editingItem` to edit an already-saved external-import lesson instead of authoring a new
 * one — the sub-choice toggle is hidden and the form always shows the URL fields, since re-running a
 * SCORM import doesn't make sense for an item that already exists (and isn't supported by the real
 * import route, which rejects re-importing once a learner has launched the package).
 */
export default function ExternalImportForm({
  courseId,
  target,
  onClose,
  onCreated,
  editingItem,
}: {
  courseId: string;
  target: ContentItemTarget;
  onClose: () => void;
  onCreated?: (id: string) => void;
  editingItem?: ContentItem;
}) {
  const api = useCourseEditorApi();
  const queryClient = useQueryClient();
  const subdomain = useOptionalSubdomain();
  const [subChoice, setSubChoice] = useState<SubChoice>("url");
  const { savedItemId, scheduleSave } = useAutoSaveContentItem(courseId, target, onCreated, editingItem?.id);

  // AI Video-Lesson Generation — a lesson created by the AI course wizard's video mode is an
  // `external_import`/SCORM anchor with `payload.url` still literally `"pending"` even once its
  // real render succeeds (SCORM import never touches the anchor's own payload — see
  // `video-lesson-package-builder.ts`'s own doc comment) — so this can't be told apart from a
  // genuinely-still-pending manual SCORM upload by payload shape alone. Checking for an associated
  // `video_generation_jobs` row is what distinguishes "AI is/was rendering this" from "an admin
  // started a manual SCORM upload and abandoned it," so a video lesson never shows the raw
  // `url: "pending"` text field mid-render.
  const isAiVideoAnchor = !!editingItem && editingItem.type === "external_import" && editingItem.payload?.sourceType === "scorm" && editingItem.payload?.url === "pending";
  const [videoJobState, setVideoJobState] = useState<"checking" | "none" | VideoGenerationJobStatus>(isAiVideoAnchor ? "checking" : "none");
  const [videoJobId, setVideoJobId] = useState<string | null>(null);
  const [videoJobError, setVideoJobError] = useState<string | null>(null);
  const [videoRetryNonce, setVideoRetryNonce] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAiVideoAnchor || !subdomain || !editingItem) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const jobs = await fetchVideoGenerationJobs(subdomain!, editingItem!.id);
        if (cancelled) return;
        const latest = jobs[0];
        if (!latest) {
          setVideoJobState("none");
          return;
        }
        setVideoJobId(latest.id);
        setVideoJobError(latest.errorMessage);
        setVideoJobState(latest.status);
        if (latest.status === "pending") {
          timer = setTimeout(poll, VIDEO_JOB_POLL_MS);
        } else if (latest.status === "succeeded") {
          await queryClient.invalidateQueries({ queryKey: ["course-curriculum", courseId, api.cacheScope] });
        }
      } catch {
        // Fail open to the plain editor rather than getting stuck on a "checking…" state forever.
        if (!cancelled) setVideoJobState("none");
      }
    }
    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAiVideoAnchor, subdomain, editingItem?.id, videoRetryNonce]);

  async function handleRetryVideoGeneration() {
    if (!videoJobId || !subdomain) return;
    setRetrying(true);
    setRetryError(null);
    try {
      await retryVideoGenerationJob(subdomain, videoJobId);
      setVideoJobState("checking");
      setVideoRetryNonce((n) => n + 1);
    } catch (err) {
      setRetryError((err as Error).message);
    } finally {
      setRetrying(false);
    }
  }

  // Plain URL sub-choice state
  const [title, setTitle] = useState(editingItem?.title ?? "");
  const [description, setDescription] = useState(editingItem?.description ?? "");
  const [url, setUrl] = useState(editingItem?.payload.url ?? "");
  const [sourceType, setSourceType] = useState(editingItem?.payload.sourceType ?? "link");

  // SCORM upload sub-choice state
  const [fileName, setFileName] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [scormError, setScormError] = useState<string | null>(null);

  const [titleTouched, setTitleTouched] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;
  const urlError = urlTouched && !url.trim() ? "URL is required" : undefined;

  function save(next: { title: string; description: string; url: string; sourceType: string }) {
    if (!next.title.trim() || !next.url.trim()) return; // don't save while invalid — surfaced as titleError/urlError once touched
    scheduleSave({ type: "external_import", title: next.title, description: next.description || undefined, payload: { url: next.url, sourceType: next.sourceType } });
  }

  async function handleScormFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    if (!("moduleId" in target) || !api.getScormUploadUrl || !api.importScormPackage) return;
    const file = event.target.files?.[0];
    if (!file) return;
    setScormError(null);
    setFileName(file.name);
    setProgress(0);
    try {
      // The anchor content item's own payload.url is never used once a real SCORM package is
      // imported onto it (import only cares about payload.sourceType === "scorm") — this is a
      // throwaway placeholder to satisfy the generic content-item route's payload validation.
      const anchor = await api.createContentItem(target, {
        type: "external_import",
        title: file.name.replace(/\.zip$/i, ""),
        payload: { url: "pending", sourceType: "scorm" },
      });
      const upload = await api.getScormUploadUrl(anchor.id, file.size);
      await uploadFileToPresignedUrl(upload.uploadUrl, file, "application/zip", setProgress);
      await api.importScormPackage(anchor.id, upload.storageKey);
      await queryClient.invalidateQueries({ queryKey: ["course-curriculum", courseId, api.cacheScope] });
      onClose();
    } catch (err) {
      setScormError((err as Error).message);
      setProgress(null);
    }
  }

  if (isAiVideoAnchor && videoJobState !== "none") {
    return (
      <Card className="relative">
        <FormCloseButton onClose={onClose} />

        {videoJobState === "checking" && <p className="text-sm text-secondary">Checking video generation status…</p>}

        {videoJobState === "pending" && (
          <div className="banner-info flex items-center gap-3">
            <span className="btn-spinner shrink-0 text-sky-600" aria-hidden="true" />
            <p>
              <span className="font-semibold">Generating video</span> — this can take several minutes. Feel free to close this; check back shortly.
            </p>
          </div>
        )}

        {videoJobState === "succeeded" && <p className="banner-success">Video generated — this lesson is ready.</p>}

        {videoJobState === "failed" && (
          <>
            <p className="banner-error">{videoJobError || "Video generation failed."}</p>
            {retryError && <p className="banner-error">{retryError}</p>}
            <p className="mt-2 text-sm text-secondary">
              You can retry generation, or close this and delete the lesson to add a new video or SCORM lesson manually instead.
            </p>
            <div className="mt-3 flex gap-2">
              <Button type="button" onClick={handleRetryVideoGeneration} isLoading={retrying} disabled={retrying}>
                Retry generation
              </Button>
            </div>
          </>
        )}
      </Card>
    );
  }

  return (
    <Card className="relative">
      <FormCloseButton onClose={onClose} />

      {!editingItem && "moduleId" in target && api.supportsScormImport && (
        <div className="mb-3 flex gap-2">
          <Button type="button" variant={subChoice === "url" ? "primary" : "outline"} size="sm" onClick={() => setSubChoice("url")}>
            External URL
          </Button>
          <Button type="button" variant={subChoice === "scorm" ? "primary" : "outline"} size="sm" onClick={() => setSubChoice("scorm")}>
            Upload a SCORM package
          </Button>
        </div>
      )}

      {editingItem || subChoice === "url" || !("moduleId" in target) ? (
        <>
          <LessonDetailsSection
            title={title}
            onTitleChange={(value) => {
              setTitle(value);
              save({ title: value, description, url, sourceType });
            }}
            onTitleBlur={() => setTitleTouched(true)}
            titleError={titleError}
            description={description}
            onDescriptionChange={(value) => {
              setDescription(value);
              save({ title, description: value, url, sourceType });
            }}
          />

          <SectionHeading>Lesson Content</SectionHeading>
          <div className="flex flex-col gap-3">
            <Input
              label="URL"
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                save({ title, description, url: e.target.value, sourceType });
              }}
              onBlur={() => setUrlTouched(true)}
              error={urlError}
              required
            />
            <Input
              label="Source type"
              value={sourceType}
              onChange={(e) => {
                setSourceType(e.target.value);
                save({ title, description, url, sourceType: e.target.value });
              }}
              required
            />
          </div>

          <LessonResourcesSection contentItemId={savedItemId} />
        </>
      ) : (
        <div className="flex flex-col gap-3">
          {scormError && <p className="banner-error">{scormError}</p>}
          <Input type="file" accept=".zip" onChange={handleScormFileChange} disabled={progress !== null && progress < 100} />
          {fileName && progress !== null && (
            <div>
              <p className="text-sm text-muted">{progress < 100 ? `Uploading ${fileName}…` : `Imported ${fileName}`}</p>
              <div className="h-2 w-full overflow-hidden rounded bg-neutral-soft">
                <div className="h-full bg-accent" style={{ width: `${progress}%` }} />
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
