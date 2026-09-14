"use client";

import { useMediaRecorderCapture, type AcquireStreamResult } from "./media-recorder-hook";

function isScreenRecordingSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia && typeof MediaRecorder !== "undefined";
}

/**
 * Screen + tab/system audio (best-effort) + microphone narration, mixed into one recordable stream.
 * `MediaRecorder` only ever records a single `MediaStream`, so the display's own audio track (if the
 * browser grants it) and the separate microphone track are mixed via the Web Audio API
 * (`AudioContext` + `MediaStreamAudioSourceNode`s → `MediaStreamAudioDestinationNode`) before being
 * combined with the video track. Denying microphone access doesn't fail the recording — it proceeds
 * screen-only with `warning: true`, since screen capture alone is still useful.
 */
async function acquireScreenAndMicStream(): Promise<AcquireStreamResult> {
  let displayStream: MediaStream;
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
  } catch {
    // The admin closed/canceled the OS share picker — not a real error.
    return "cancelled";
  }

  let micStream: MediaStream | null = null;
  let warning = false;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    warning = true;
  }

  let audioContext: AudioContext | null = null;
  let combinedAudioTrack: MediaStreamTrack | null = null;
  const displayAudioTracks = displayStream.getAudioTracks();
  const micAudioTracks = micStream?.getAudioTracks() ?? [];
  if (displayAudioTracks.length > 0 || micAudioTracks.length > 0) {
    audioContext = new AudioContext();
    const destination = audioContext.createMediaStreamDestination();
    if (displayAudioTracks.length > 0) audioContext.createMediaStreamSource(new MediaStream(displayAudioTracks)).connect(destination);
    if (micAudioTracks.length > 0) audioContext.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(destination);
    combinedAudioTrack = destination.stream.getAudioTracks()[0] ?? null;
  }

  const stream = new MediaStream([...displayStream.getVideoTracks(), ...(combinedAudioTrack ? [combinedAudioTrack] : [])]);

  function cleanup() {
    displayStream.getTracks().forEach((t) => t.stop());
    micStream?.getTracks().forEach((t) => t.stop());
    audioContext?.close().catch(() => {});
  }

  return { stream, warning, cleanup };
}

/** Manual video-lesson "Record your screen" method (`video-form.tsx`) — a thin wrapper over the
 * shared `useMediaRecorderCapture` lifecycle (`media-recorder-hook.ts`), supplying only how a screen
 * recording's stream is acquired. No backend/dependency involved — the result is a plain `File` the
 * caller hands to the exact same `handleFileSelected`/`uploadVideoFile` pipeline "Upload a file"
 * already uses. */
export function useScreenRecording() {
  return useMediaRecorderCapture({ isSupported: isScreenRecordingSupported, acquireStream: acquireScreenAndMicStream, fileNamePrefix: "screen-recording" });
}
