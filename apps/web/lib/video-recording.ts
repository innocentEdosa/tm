"use client";

import { useMediaRecorderCapture, type AcquireStreamResult } from "./media-recorder-hook";

function isVideoRecordingSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

/**
 * Webcam + microphone narration — unlike screen recording, `getUserMedia({video, audio})` returns
 * both in one call, so there's no separate stream to mix in. If the combined prompt is declined (most
 * browsers show one prompt for both and reject the whole call if either is denied), retries
 * video-only to tell "no camera at all" (a real decline — `"cancelled"`) apart from "camera's fine,
 * just no mic" (`warning: true`, recording proceeds without narration audio).
 */
async function acquireCameraStream(): Promise<AcquireStreamResult> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    return { stream, warning: false, cleanup: () => stream.getTracks().forEach((t) => t.stop()) };
  } catch {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      return { stream, warning: true, cleanup: () => stream.getTracks().forEach((t) => t.stop()) };
    } catch {
      return "cancelled";
    }
  }
}

/** Manual video-lesson "Record a video" (webcam) method (`video-form.tsx`) — a thin wrapper over the
 * shared `useMediaRecorderCapture` lifecycle (`media-recorder-hook.ts`), same shape as
 * `useScreenRecording` (`screen-recording.ts`). No backend/dependency involved — the result is a
 * plain `File` the caller hands to the exact same `handleFileSelected`/`uploadVideoFile` pipeline
 * "Upload a file" already uses. */
export function useVideoRecording() {
  return useMediaRecorderCapture({ isSupported: isVideoRecordingSupported, acquireStream: acquireCameraStream, fileNamePrefix: "video-recording" });
}
