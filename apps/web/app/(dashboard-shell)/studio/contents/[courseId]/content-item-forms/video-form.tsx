"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Circle, Film, Monitor, Play, RotateCw, Square, Upload, Video as VideoIcon, X } from "lucide-react";
import { Card, Input, Button } from "@tm/ui";
import { useCourseEditorApi } from "@/lib/course-editor-context";
import type { CourseEditorApi } from "@/lib/course-editor-adapter";
import { uploadVideoFile, UploadCancelledError } from "@/lib/video-upload";
import { useScreenRecording } from "@/lib/screen-recording";
import { useVideoRecording } from "@/lib/video-recording";
import { formatFileSize } from "@/lib/file-format";
import { type ContentItemTarget, type ContentItem } from "@/lib/course-api-types";
import { useAutoSaveContentItem } from "./use-autosave-content-item";
import { FormCloseButton, LessonDetailsSection, LessonResourcesSection, SectionHeading, FileDropzone } from "./lesson-form-sections";

type VideoMethod = "url" | "upload" | "record-video" | "record-screen";
type UploadState = "idle" | "uploading" | "uploaded" | "error";

const VIDEO_ACCEPT = "video/mp4,video/webm,video/quicktime";
const VIDEO_HINT = "MP4, WebM, or MOV — up to 5 GB";

function VideoMethodCard({ icon, label, onClick }: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg bg-slate-50 px-4 py-10 text-center hover:bg-slate-100"
    >
      <span className="text-secondary">{icon}</span>
      <span className="text-sm font-medium text-primary">{label}</span>
    </button>
  );
}

/** A live, muted self-preview of the in-progress screen recording — `srcObject` can only be set
 * imperatively (no React prop for it), so this needs its own small ref-bound component. */
function LiveStreamPreview({ stream }: { stream: MediaStream }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);
  return <video ref={videoRef} autoPlay muted playsInline className="w-full rounded-lg bg-black" />;
}

/** Playback preview of the just-finished recording, before the admin decides to use or discard it —
 * the object URL is revoked on unmount/file change so it doesn't leak. */
function RecordedFilePreview({ file }: { file: File }) {
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <video src={url} controls className="w-full rounded-lg bg-black" />;
}

/** Playback preview of an already-uploaded video attachment — mirrors the course player's own
 * `UploadedVideoEmbed`: the admin picks/confirms a file, it lands in R2, but until now nothing in
 * this form ever fetched it back, so there was no way to confirm the upload actually plays. */
function UploadedFilePreview({ api, attachmentId }: { api: CourseEditorApi; attachmentId: string }) {
  const { data: downloadUrl, error } = useQuery({
    queryKey: ["video-attachment-download-url", attachmentId],
    queryFn: () => api.getAttachmentDownloadUrl!(attachmentId),
  });

  if (error) return <p className="text-sm text-secondary">Unable to load a preview — the video was still uploaded.</p>;
  if (!downloadUrl) return <div className="flex aspect-video w-full items-center justify-center rounded-lg bg-black text-sm text-slate-400">Loading preview…</div>;
  return <video src={downloadUrl} controls className="w-full rounded-lg bg-black" />;
}

function formatElapsed(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** The `video` content-item form — first asks how the video should be added (matching the design's
 * method picker), then supports four real methods: a video URL (autosaves through the normal
 * create-then-update flow, like every other content type), uploading a file (large-file-aware:
 * `uploadVideoFile` transparently picks single-PUT vs. multipart based on size), recording the screen
 * (`useScreenRecording`, `@/lib/screen-recording.ts`), and recording the webcam (`useVideoRecording`,
 * `@/lib/video-recording.ts`) — both browser-native `getDisplayMedia`/`getUserMedia` +
 * `MediaRecorder`, no backend involved, sharing one lifecycle (`useMediaRecorderCapture`,
 * `@/lib/media-recorder-hook.ts`). A finished recording is just a `File`, so it hands off directly
 * into the same upload method/pipeline as a manually-picked file once the admin confirms it (see the
 * `method === "record-screen"`/`"record-video"` branches below).
 *
 * The upload method deliberately doesn't reuse `useAutoSaveContentItem` — that hook creates the
 * content item lazily, the first time its payload happens to validate on a debounced keystroke, which
 * doesn't fit "create the anchor row the instant a file is picked, then upload to it" (mirrors
 * `external-import-form.tsx`'s own SCORM sub-mode, which has exactly the same shape). Title/description
 * edits during upload mode go through a small local debounce instead, once the anchor row exists.
 */
export default function VideoForm({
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
  const [method, setMethod] = useState<VideoMethod | null>(editingItem ? (editingItem.payload.videoAttachmentId ? "upload" : "url") : null);
  const screenRecording = useScreenRecording();
  const videoRecording = useVideoRecording();
  const [title, setTitle] = useState(editingItem?.title ?? "");
  const [description, setDescription] = useState(editingItem?.description ?? "");

  // ---- "Use a video URL" method state (unchanged from before file upload existed) ----
  const [url, setUrl] = useState(editingItem?.payload.url ?? "");
  const { savedItemId, scheduleSave } = useAutoSaveContentItem(courseId, target, onCreated, editingItem?.id);

  const [titleTouched, setTitleTouched] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const titleError = titleTouched && !title.trim() ? "Title is required" : undefined;
  const urlError = urlTouched && !url.trim() ? "Video URL is required" : undefined;

  function saveUrl(next: { title: string; description: string; url: string }) {
    if (!next.title.trim() || !next.url.trim()) return; // don't save while invalid — surfaced as titleError/urlError once touched
    scheduleSave({ type: "video", title: next.title, description: next.description || undefined, payload: { url: next.url } });
  }

  // ---- "Upload a file" method state ----
  const [uploadContentItemId, setUploadContentItemId] = useState<string | null>(editingItem?.id ?? null);
  const [videoAttachmentId, setVideoAttachmentId] = useState<string | null>(editingItem?.payload.videoAttachmentId ?? null);
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [uploadState, setUploadState] = useState<UploadState>(editingItem?.payload.videoAttachmentId ? "uploaded" : "idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const detailsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelledRef = useRef(false);
  const inFlightAttachmentIdRef = useRef<string | null>(null);

  // Shares its cache entry with `LessonResourcesSection`'s own identical query — one real fetch, not
  // two — so an already-uploaded video (editing an existing lesson, not just-picked in this session)
  // shows its real file name/size instead of falling back to "Video uploaded".
  const attachmentsQuery = useQuery({
    queryKey: ["content-item-attachments", uploadContentItemId, api.cacheScope],
    queryFn: () => api.fetchAttachments(uploadContentItemId!),
    enabled: !!uploadContentItemId,
  });
  const videoAttachment = attachmentsQuery.data?.find((a) => a.id === videoAttachmentId) ?? null;

  function invalidateAfterUploadChange(contentItemId: string) {
    queryClient.invalidateQueries({ queryKey: ["content-item-attachments", contentItemId, api.cacheScope] });
    queryClient.invalidateQueries({ queryKey: ["course-curriculum", courseId, api.cacheScope] });
    queryClient.invalidateQueries({ queryKey: ["course", courseId, api.cacheScope] });
  }

  function scheduleDetailsSave(nextTitle: string, nextDescription: string) {
    if (!uploadContentItemId || !nextTitle.trim()) return; // nothing to save until the anchor row exists, or while title is blank
    if (detailsDebounceRef.current) clearTimeout(detailsDebounceRef.current);
    detailsDebounceRef.current = setTimeout(() => {
      api.updateContentItem(uploadContentItemId, { title: nextTitle, description: nextDescription || null }).catch(() => {});
    }, 600);
  }

  async function ensureUploadContentItem(fallbackTitle: string): Promise<string> {
    if (uploadContentItemId) return uploadContentItemId;
    const created = await api.createContentItem(target, {
      type: "video",
      title: title.trim() || fallbackTitle,
      description: description || undefined,
      payload: { uploadPending: true },
    });
    setUploadContentItemId(created.id);
    onCreated?.(created.id);
    return created.id;
  }

  async function handleFileSelected(file: File) {
    setUploadError(null);
    setPickedFile(file);
    setUploadState("uploading");
    setUploadProgress(0);
    cancelledRef.current = false;
    inFlightAttachmentIdRef.current = null;
    try {
      const contentItemId = await ensureUploadContentItem(file.name.replace(/\.[^./\\]+$/, ""));
      const result = await uploadVideoFile(api, contentItemId, file, {
        onProgress: setUploadProgress,
        isCancelled: () => cancelledRef.current,
        onAttachmentIdKnown: (id) => {
          inFlightAttachmentIdRef.current = id;
        },
      });
      setVideoAttachmentId(result.attachmentId);
      setUploadState("uploaded");
      invalidateAfterUploadChange(contentItemId);
    } catch (err) {
      if (err instanceof UploadCancelledError) {
        setUploadState("idle");
        setPickedFile(null);
        const abandonedId = inFlightAttachmentIdRef.current;
        if (abandonedId && api.abortVideoUpload) {
          await api.abortVideoUpload(abandonedId).catch(() => {});
        }
        return;
      }
      setUploadError((err as Error).message);
      setUploadState("error");
    }
  }

  function handleCancel() {
    cancelledRef.current = true;
  }

  function handleRetry() {
    if (pickedFile) handleFileSelected(pickedFile);
  }

  // Each method card below is only ever rendered when it's actually available (see the method-picker
  // screen), so by the time this is called the method is guaranteed usable — no "coming soon"
  // fallback needed here anymore.
  function pickMethod(next: VideoMethod) {
    setMethod(next);
  }

  if (method === null) {
    return (
      <Card className="relative">
        <FormCloseButton onClose={onClose} />

        <LessonDetailsSection
          title={title}
          onTitleChange={setTitle}
          onTitleBlur={() => setTitleTouched(true)}
          titleError={titleError}
          description={description}
          onDescriptionChange={setDescription}
        />

        <SectionHeading>How would you like to add this video?</SectionHeading>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <VideoMethodCard icon={<Play className="h-6 w-6" />} label="Use a video URL" onClick={() => pickMethod("url")} />
          {api.supportsVideoUpload && <VideoMethodCard icon={<Upload className="h-6 w-6" />} label="Upload a file" onClick={() => pickMethod("upload")} />}
          {api.supportsVideoUpload && videoRecording.state !== "unsupported" && (
            <VideoMethodCard icon={<VideoIcon className="h-6 w-6" />} label="Record a video" onClick={() => pickMethod("record-video")} />
          )}
          {api.supportsVideoUpload && screenRecording.state !== "unsupported" && (
            <VideoMethodCard icon={<Monitor className="h-6 w-6" />} label="Record your screen" onClick={() => pickMethod("record-screen")} />
          )}
        </div>
      </Card>
    );
  }

  if (method === "upload") {
    return (
      <Card className="relative">
        <FormCloseButton onClose={onClose} />

        {!editingItem && (
          <button type="button" onClick={() => setMethod(null)} className="mb-3 flex cursor-pointer items-center gap-1 text-sm text-secondary hover:text-primary">
            <ChevronLeft className="h-4 w-4" />
            Back
          </button>
        )}

        <LessonDetailsSection
          title={title}
          onTitleChange={(value) => {
            setTitle(value);
            scheduleDetailsSave(value, description);
          }}
          onTitleBlur={() => setTitleTouched(true)}
          titleError={titleError}
          description={description}
          onDescriptionChange={(value) => {
            setDescription(value);
            scheduleDetailsSave(title, value);
          }}
        />

        <SectionHeading>Lesson Content</SectionHeading>
        <div className="flex flex-col gap-3">
          {uploadState === "idle" && <FileDropzone onFileSelected={handleFileSelected} disabled={false} accept={VIDEO_ACCEPT} hint={VIDEO_HINT} autoOpen />}

          {uploadState === "uploading" && pickedFile && (
            <div className="surface-card flex flex-col gap-2 rounded-lg! p-4!">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-primary">
                  <Film className="h-4 w-4 shrink-0 text-secondary" />
                  <span className="truncate">{pickedFile.name}</span>
                </span>
                <button type="button" aria-label="Cancel upload" className="shrink-0 text-secondary hover:text-primary" onClick={handleCancel}>
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="h-2 w-full overflow-hidden rounded bg-neutral-soft">
                <div className="h-full bg-accent transition-all" style={{ width: `${uploadProgress}%` }} />
              </div>
              <p className="text-xs text-muted">Uploading… {uploadProgress}%</p>
            </div>
          )}

          {uploadState === "error" && pickedFile && (
            <div className="flex flex-col gap-2">
              <p className="banner-error">{uploadError}</p>
              <div className="surface-card flex items-center justify-between rounded-lg! px-3! py-2!">
                <span className="flex min-w-0 items-center gap-2 text-sm text-primary">
                  <Film className="h-4 w-4 shrink-0 text-secondary" />
                  <span className="truncate">{pickedFile.name}</span>
                </span>
                <Button type="button" variant="outline" size="sm" onClick={handleRetry}>
                  <RotateCw className="h-3.5 w-3.5" />
                  Retry
                </Button>
              </div>
            </div>
          )}

          {uploadState === "uploaded" && (
            <div className="flex flex-col gap-2">
              {videoAttachmentId && api.getAttachmentDownloadUrl && <UploadedFilePreview api={api} attachmentId={videoAttachmentId} />}
              <div className="surface-card flex items-center justify-between rounded-lg! px-3! py-2!">
                <span className="flex min-w-0 items-center gap-2 text-sm text-primary">
                  <Film className="h-4 w-4 shrink-0 text-secondary" />
                  <span className="truncate">{videoAttachment?.fileName ?? pickedFile?.name ?? "Video uploaded"}</span>
                  <span className="shrink-0 text-xs text-muted">{formatFileSize(videoAttachment?.sizeBytes ?? pickedFile?.size ?? null)}</span>
                </span>
              </div>
              <button
                type="button"
                className="flex w-fit cursor-pointer items-center gap-1 text-sm font-medium text-primary hover:underline"
                onClick={() => {
                  setUploadState("idle");
                  setPickedFile(null);
                }}
              >
                Replace video
              </button>
            </div>
          )}
        </div>

        <LessonResourcesSection contentItemId={uploadContentItemId} excludeAttachmentId={videoAttachmentId} />
      </Card>
    );
  }

  if (method === "record-screen") {
    return (
      <Card className="relative">
        <FormCloseButton onClose={onClose} />

        {!editingItem && (
          <button type="button" onClick={() => setMethod(null)} className="mb-3 flex cursor-pointer items-center gap-1 text-sm text-secondary hover:text-primary">
            <ChevronLeft className="h-4 w-4" />
            Back
          </button>
        )}

        <LessonDetailsSection
          title={title}
          onTitleChange={(value) => {
            setTitle(value);
            scheduleDetailsSave(value, description);
          }}
          onTitleBlur={() => setTitleTouched(true)}
          titleError={titleError}
          description={description}
          onDescriptionChange={(value) => {
            setDescription(value);
            scheduleDetailsSave(title, value);
          }}
        />

        <SectionHeading>Lesson Content</SectionHeading>

        {screenRecording.state === "idle" && (
          <div className="flex flex-col items-center gap-3 rounded-lg bg-slate-50 px-4 py-10 text-center">
            <Monitor className="h-8 w-8 text-secondary" />
            <p className="max-w-sm text-sm text-secondary">
              You&apos;ll be asked to choose a screen, window, or tab to share, then for microphone access to narrate.
            </p>
            <Button type="button" onClick={() => screenRecording.start()}>
              Start recording
            </Button>
          </div>
        )}

        {screenRecording.state === "requesting" && <p className="text-sm text-secondary">Waiting for screen/microphone permission…</p>}

        {screenRecording.state === "recording" && (
          <div className="flex flex-col gap-3">
            {screenRecording.previewStream && <LiveStreamPreview stream={screenRecording.previewStream} />}
            <div className="flex items-center gap-2 text-sm font-medium text-primary">
              <Circle className="h-3 w-3 fill-red-500 text-red-500" />
              Recording — {formatElapsed(screenRecording.elapsedSeconds)}
            </div>
            <Button type="button" variant="outline" onClick={screenRecording.stop} className="w-fit">
              <Square className="h-3.5 w-3.5" />
              Stop recording
            </Button>
          </div>
        )}

        {screenRecording.state === "stopped" && screenRecording.recordedFile && (
          <div className="flex flex-col gap-3">
            {screenRecording.warning && <p className="banner-info">Recorded without microphone audio — narration wasn&apos;t captured.</p>}
            <RecordedFilePreview file={screenRecording.recordedFile} />
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() => {
                  const file = screenRecording.recordedFile!;
                  setMethod("upload");
                  handleFileSelected(file);
                }}
              >
                Use this recording
              </Button>
              <Button type="button" variant="outline" onClick={screenRecording.reset}>
                Discard and record again
              </Button>
            </div>
          </div>
        )}

        {screenRecording.state === "unsupported" && (
          <p className="text-sm text-secondary">Screen recording isn&apos;t supported in this browser — try Chrome, Edge, or Firefox, or use a video URL/upload a file instead.</p>
        )}

        {screenRecording.state === "error" && (
          <div className="flex flex-col gap-2">
            <p className="banner-error">{screenRecording.error}</p>
            <Button type="button" variant="outline" onClick={screenRecording.reset} className="w-fit">
              Try again
            </Button>
          </div>
        )}
      </Card>
    );
  }

  if (method === "record-video") {
    return (
      <Card className="relative">
        <FormCloseButton onClose={onClose} />

        {!editingItem && (
          <button type="button" onClick={() => setMethod(null)} className="mb-3 flex cursor-pointer items-center gap-1 text-sm text-secondary hover:text-primary">
            <ChevronLeft className="h-4 w-4" />
            Back
          </button>
        )}

        <LessonDetailsSection
          title={title}
          onTitleChange={(value) => {
            setTitle(value);
            scheduleDetailsSave(value, description);
          }}
          onTitleBlur={() => setTitleTouched(true)}
          titleError={titleError}
          description={description}
          onDescriptionChange={(value) => {
            setDescription(value);
            scheduleDetailsSave(title, value);
          }}
        />

        <SectionHeading>Lesson Content</SectionHeading>

        {videoRecording.state === "idle" && (
          <div className="flex flex-col items-center gap-3 rounded-lg bg-slate-50 px-4 py-10 text-center">
            <VideoIcon className="h-8 w-8 text-secondary" />
            <p className="max-w-sm text-sm text-secondary">You&apos;ll be asked for camera and microphone access to record.</p>
            <Button type="button" onClick={() => videoRecording.start()}>
              Start recording
            </Button>
          </div>
        )}

        {videoRecording.state === "requesting" && <p className="text-sm text-secondary">Waiting for camera/microphone permission…</p>}

        {videoRecording.state === "recording" && (
          <div className="flex flex-col gap-3">
            {videoRecording.previewStream && <LiveStreamPreview stream={videoRecording.previewStream} />}
            <div className="flex items-center gap-2 text-sm font-medium text-primary">
              <Circle className="h-3 w-3 fill-red-500 text-red-500" />
              Recording — {formatElapsed(videoRecording.elapsedSeconds)}
            </div>
            <Button type="button" variant="outline" onClick={videoRecording.stop} className="w-fit">
              <Square className="h-3.5 w-3.5" />
              Stop recording
            </Button>
          </div>
        )}

        {videoRecording.state === "stopped" && videoRecording.recordedFile && (
          <div className="flex flex-col gap-3">
            {videoRecording.warning && <p className="banner-info">Recorded without microphone audio — narration wasn&apos;t captured.</p>}
            <RecordedFilePreview file={videoRecording.recordedFile} />
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() => {
                  const file = videoRecording.recordedFile!;
                  setMethod("upload");
                  handleFileSelected(file);
                }}
              >
                Use this recording
              </Button>
              <Button type="button" variant="outline" onClick={videoRecording.reset}>
                Discard and record again
              </Button>
            </div>
          </div>
        )}

        {videoRecording.state === "unsupported" && (
          <p className="text-sm text-secondary">Video recording isn&apos;t supported in this browser — try Chrome, Edge, or Firefox, or use a video URL/upload a file instead.</p>
        )}

        {videoRecording.state === "error" && (
          <div className="flex flex-col gap-2">
            <p className="banner-error">{videoRecording.error}</p>
            <Button type="button" variant="outline" onClick={videoRecording.reset} className="w-fit">
              Try again
            </Button>
          </div>
        )}
      </Card>
    );
  }

  return (
    <Card className="relative">
      <FormCloseButton onClose={onClose} />

      <button type="button" onClick={() => setMethod(null)} className="mb-3 flex cursor-pointer items-center gap-1 text-sm text-secondary hover:text-primary">
        <ChevronLeft className="h-4 w-4" />
        Back
      </button>

      <LessonDetailsSection
        title={title}
        onTitleChange={(value) => {
          setTitle(value);
          saveUrl({ title: value, description, url });
        }}
        onTitleBlur={() => setTitleTouched(true)}
        titleError={titleError}
        description={description}
        onDescriptionChange={(value) => {
          setDescription(value);
          saveUrl({ title, description: value, url });
        }}
      />

      <SectionHeading>Lesson Content</SectionHeading>
      <Input
        label="Video URL"
        type="url"
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          saveUrl({ title, description, url: e.target.value });
        }}
        onBlur={() => setUrlTouched(true)}
        error={urlError}
        required
      />

      <LessonResourcesSection contentItemId={savedItemId} />
    </Card>
  );
}
