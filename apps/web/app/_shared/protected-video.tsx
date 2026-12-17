"use client";

import { useEffect, useRef, useState } from "react";
import { Maximize, Minimize, Pause, Play, Volume2, VolumeX } from "lucide-react";

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * The learner-facing video player. It draws its own controls instead of using the browser's `controls`
 * attribute, because every browser's built-in bar has a download option (and Firefox and Safari ignore
 * `controlsList="nodownload"`). There is no right-click menu, no picture-in-picture and no cast button either.
 * This keeps the download option out of reach for ordinary use; it can't hide the file's address from someone
 * using developer tools.
 */
export function ProtectedVideo({ src, onEnded, title, className }: { src: string; onEnded?: () => void; title?: string; className?: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [rate, setRate] = useState(1);
  const [speedOpen, setSpeedOpen] = useState(false);

  useEffect(() => {
    function onChange() {
      setFullscreen(document.fullscreenElement === containerRef.current);
    }
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }

  function toggleFullscreen() {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  }

  return (
    <div
      ref={containerRef}
      className={`group relative bg-black ${className ?? "aspect-video w-full"}`}
      onContextMenu={(e) => e.preventDefault()}
    >
      <video
        ref={videoRef}
        src={src}
        title={title}
        playsInline
        controlsList="nodownload noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        className="h-full w-full"
        onClick={() => {
          setSpeedOpen(false);
          togglePlay();
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          onEnded?.();
        }}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onDurationChange={(e) => setDuration(e.currentTarget.duration)}
        onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
      />

      {!playing && (
        <button
          type="button"
          aria-label="Play"
          onClick={togglePlay}
          className="absolute inset-0 m-auto flex h-16 w-16 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/75"
        >
          <Play className="h-8 w-8" />
        </button>
      )}

      <div className="absolute inset-x-0 bottom-0 flex items-center gap-3 bg-gradient-to-t from-black/80 to-transparent px-4 pt-8 pb-3 text-white">
        <button type="button" aria-label={playing ? "Pause" : "Play"} onClick={togglePlay} className="cursor-pointer">
          {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
        </button>
        <span className="w-24 shrink-0 text-xs tabular-nums">
          {formatTime(current)} / {formatTime(duration)}
        </span>
        <input
          type="range"
          aria-label="Seek"
          min={0}
          max={duration || 0}
          step={0.1}
          value={current}
          onChange={(e) => {
            const t = Number(e.target.value);
            if (videoRef.current) videoRef.current.currentTime = t;
            setCurrent(t);
          }}
          className="h-1 min-w-0 flex-1 cursor-pointer accent-white"
        />
        <button
          type="button"
          aria-label={muted ? "Unmute" : "Mute"}
          onClick={() => {
            const next = !muted;
            setMuted(next);
            if (videoRef.current) videoRef.current.muted = next;
          }}
          className="cursor-pointer"
        >
          {muted || volume === 0 ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
        </button>
        <input
          type="range"
          aria-label="Volume"
          min={0}
          max={1}
          step={0.05}
          value={muted ? 0 : volume}
          onChange={(e) => {
            const v = Number(e.target.value);
            setVolume(v);
            setMuted(v === 0);
            if (videoRef.current) {
              videoRef.current.volume = v;
              videoRef.current.muted = v === 0;
            }
          }}
          className="hidden h-1 w-20 cursor-pointer accent-white sm:block"
        />
        <div className="relative shrink-0">
          {speedOpen && (
            <div role="menu" className="absolute right-0 bottom-8 min-w-20 rounded-md bg-black/90 py-1 text-sm shadow-lg">
              {RATES.map((r) => (
                <button
                  key={r}
                  type="button"
                  role="menuitemradio"
                  aria-checked={r === rate}
                  onClick={() => {
                    setRate(r);
                    if (videoRef.current) videoRef.current.playbackRate = r;
                    setSpeedOpen(false);
                  }}
                  className={`block w-full cursor-pointer px-3.5 py-1.5 text-left whitespace-nowrap hover:bg-white/15 ${r === rate ? "font-bold" : ""}`}
                >
                  {r === 1 ? "Normal" : `${r}x`}
                </button>
              ))}
            </div>
          )}
          <button type="button" aria-label="Playback speed" aria-haspopup="menu" aria-expanded={speedOpen} onClick={() => setSpeedOpen((o) => !o)} className="w-9 cursor-pointer text-xs">
            {rate}x
          </button>
        </div>
        <button type="button" aria-label={fullscreen ? "Exit full screen" : "Full screen"} onClick={toggleFullscreen} className="cursor-pointer">
          {fullscreen ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
        </button>
      </div>
    </div>
  );
}
