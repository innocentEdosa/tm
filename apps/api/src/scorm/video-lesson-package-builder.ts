import AdmZip from "adm-zip";
import { buildSingleScoManifest, escapeXml } from "./scorm-manifest-template";

/**
 * Builds a minimal, self-authored SCORM 1.2 package wrapping one AI-generated illustrated video — the
 * bridge between `invokeVideoGenerate`'s raw rendered mp4 and this codebase's existing SCORM
 * pipeline (`package-importer.ts`'s `importPackage`), chosen because neither HeyGen nor Synthesia
 * exposes SCORM export through their API (both are manual, web-app-only, tier-gated features — see
 * this feature's own scoping notes), while our own SCORM 1.2 manifest parser
 * (`manifest-parser.ts`) requires nothing more than a well-formed `<organizations>/<item>` +
 * `<resources>/<resource>` pair pointing at a real entry-point file — no authoring-tool lock-in.
 *
 * Targets SCORM **1.2** specifically, not 2004 — confirmed the learner-side runtime
 * (`apps/web/lib/scorm-rte-api.ts`) only implements the classic `window.API`/`LMS*`-prefixed calling
 * convention, not SCORM 2004's `API_1484_11`/`Initialize`/`SetValue`.
 *
 * Only reports `cmi.core.lesson_status` (no score/interactions) — this is a video-only lesson, no
 * quiz yet. Embedding a knowledge check into this same package (via `cmi.interactions.n.*`) is the
 * natural next step once this base pipeline is proven; see the feature's own "out of scope" notes.
 */
const VIDEO_ENTRY_FILENAME = "video.mp4";
const PLAYER_ENTRY_FILENAME = "index.html";
const MANIFEST_ENTRY_FILENAME = "imsmanifest.xml";

function buildManifest(title: string): string {
  return buildSingleScoManifest({ identifierPrefix: "AI_VIDEO_LESSON", title, entryFilename: PLAYER_ENTRY_FILENAME, extraFiles: [VIDEO_ENTRY_FILENAME] });
}

/** Small hand-written SCORM 1.2 RTE wrapper — same calling convention (`LMSInitialize`/
 * `LMSSetValue`/`LMSCommit`/`LMSFinish`) `apps/web/lib/scorm-rte-api.ts` implements on the learner
 * side. Marks the lesson complete on `video.onended`, with a "Mark as complete" button fallback for
 * autoplay-policy edge cases (some browsers block/never fire a reliable `ended` event without a
 * prior user gesture). */
function buildPlayerHtml(title: string): string {
  const safeTitle = escapeXml(title);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  body { margin: 0; background: #0b0b0f; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #fff; }
  .wrap { display: flex; flex-direction: column; align-items: center; padding: 16px; box-sizing: border-box; min-height: 100vh; }
  video { width: 100%; max-width: 960px; border-radius: 8px; background: #000; }
  .controls { margin-top: 16px; display: flex; align-items: center; gap: 12px; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border-radius: 6px; border: none; background: #4f46e5; color: #fff; cursor: pointer; }
  button:disabled { background: #374151; cursor: default; }
  .status { font-size: 13px; color: #9ca3af; }
</style>
</head>
<body>
<div class="wrap">
  <video id="lesson-video" controls playsinline src="${VIDEO_ENTRY_FILENAME}"></video>
  <div class="controls">
    <button id="mark-complete-btn" type="button">Mark as complete</button>
    <span class="status" id="status-text"></span>
  </div>
</div>
<script>
(function () {
  function findApi(win) {
    var attempts = 0;
    while (win.API == null && win.parent != null && win.parent !== win && attempts < 10) {
      attempts++;
      win = win.parent;
    }
    if (win.API != null) return win.API;
    if (window.opener != null) {
      attempts = 0;
      win = window.opener;
      while (win.API == null && win.parent != null && win.parent !== win && attempts < 10) {
        attempts++;
        win = win.parent;
      }
      return win.API || null;
    }
    return null;
  }

  var api = findApi(window);
  var statusEl = document.getElementById("status-text");
  var btn = document.getElementById("mark-complete-btn");
  var completed = false;

  if (api) {
    api.LMSInitialize("");
  } else {
    statusEl.textContent = "Preview mode — completion isn't tracked outside a course player.";
  }

  function markComplete() {
    if (completed) return;
    completed = true;
    if (api) {
      api.LMSSetValue("cmi.core.lesson_status", "completed");
      api.LMSCommit("");
    }
    statusEl.textContent = "Marked as complete.";
    btn.disabled = true;
  }

  document.getElementById("lesson-video").addEventListener("ended", markComplete);
  btn.addEventListener("click", markComplete);

  window.addEventListener("beforeunload", function () {
    if (api) api.LMSFinish("");
  });
})();
</script>
</body>
</html>
`;
}

export function buildVideoLessonScormPackage({ title, videoBuffer }: { title: string; videoBuffer: Buffer }): Buffer {
  const zip = new AdmZip();
  zip.addFile(MANIFEST_ENTRY_FILENAME, Buffer.from(buildManifest(title), "utf-8"));
  zip.addFile(PLAYER_ENTRY_FILENAME, Buffer.from(buildPlayerHtml(title), "utf-8"));
  zip.addFile(VIDEO_ENTRY_FILENAME, videoBuffer);
  return zip.toBuffer();
}
