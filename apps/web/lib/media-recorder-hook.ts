"use client";

import { useEffect, useRef, useState } from "react";

export type MediaRecordingState = "idle" | "requesting" | "recording" | "stopped" | "unsupported" | "error";

const MIME_TYPE_CANDIDATES = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];

export function pickSupportedMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return MIME_TYPE_CANDIDATES.find((t) => MediaRecorder.isTypeSupported(t));
}

/** What one recording method (screen, camera, …) hands the shared lifecycle below once media access
 * is granted — `cleanup` is whatever that method needs to fully release (stop every raw track it
 * opened, close any `AudioContext` it built for mixing), since the shared hook only ever holds the
 * *final* stream handed to `MediaRecorder`, which may not be the only thing acquisition opened (see
 * `screen-recording.ts`, which mixes two raw streams into a third). `"cancelled"` is the admin
 * declining a permission prompt — a change of mind, not a failure. */
export type AcquireStreamResult = { stream: MediaStream; warning: boolean; cleanup: () => void } | "cancelled";

/**
 * The MediaRecorder lifecycle shared by every browser-native recording method this app has (screen,
 * webcam, …) — state machine, chunk collection → `Blob` → `File`, mimeType fallback, elapsed timer,
 * stop-on-native-"Stop sharing"/track-ended, and cleanup on stop/reset/unmount. Each method only
 * supplies its own `acquireStream` (how it gets a `MediaStream`) and `isSupported` check — see
 * `screen-recording.ts`/`video-recording.ts`, which are thin wrappers around this.
 */
export function useMediaRecorderCapture(options: { isSupported: () => boolean; acquireStream: () => Promise<AcquireStreamResult>; fileNamePrefix: string }) {
  const { isSupported, acquireStream, fileNamePrefix } = options;

  const [state, setState] = useState<MediaRecordingState>(isSupported() ? "idle" : "unsupported");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState(false);
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [recordedFile, setRecordedFile] = useState<File | null>(null);

  const cleanupRef = useRef<(() => void) | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);

  function stopTimer() {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  function runCleanup() {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTimer();
      if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
      runCleanup();
    };
  }, []);

  async function start() {
    if (!isSupported()) {
      setState("unsupported");
      return;
    }
    setState("requesting");
    setError(null);
    setWarning(false);
    setRecordedFile(null);

    const result = await acquireStream();
    if (result === "cancelled") {
      setState("idle");
      return;
    }
    const { stream, warning: streamWarning, cleanup } = result;
    cleanupRef.current = cleanup;
    setWarning(streamWarning);

    try {
      const mimeType = pickSupportedMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType ?? "video/webm" });
        const file = new File([blob], `${fileNamePrefix}-${Date.now()}.webm`, { type: blob.type });
        runCleanup();
        if (!mountedRef.current) return;
        setRecordedFile(file);
        setPreviewStream(null);
        setState("stopped");
      };

      // The browser's own native "Stop sharing"/device-revoked control ends the video track
      // directly — route that through the same stop handler as the in-app "Stop recording" button.
      stream.getVideoTracks()[0]?.addEventListener("ended", () => stop());

      recorder.start();
      setPreviewStream(stream);
      setElapsedSeconds(0);
      timerRef.current = setInterval(() => setElapsedSeconds((s) => s + 1), 1000);
      setState("recording");
    } catch (err) {
      runCleanup();
      setError((err as Error).message || "Couldn't start recording.");
      setState("error");
    }
  }

  function stop() {
    stopTimer();
    if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
  }

  function reset() {
    setRecordedFile(null);
    setError(null);
    setWarning(false);
    setState(isSupported() ? "idle" : "unsupported");
  }

  return { state, elapsedSeconds, error, warning, previewStream, recordedFile, start, stop, reset };
}
