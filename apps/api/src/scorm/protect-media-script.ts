/**
 * Injected into every HTML page the SCORM file proxy serves. A packaged lesson draws its own `<video controls>`,
 * and every browser's built-in control bar offers a download (Firefox and Safari ignore `controlsList="nodownload"`),
 * so for each such video this swaps the browser's bar for a minimal one of our own: play/pause, seek, time, volume,
 * full screen. Videos an author gave their own controls (no `controls` attribute) are left alone, and so are
 * packages that build their whole player themselves.
 *
 * It removes the download button; it can't hide the media file's address from someone using developer tools.
 */
export const PROTECT_MEDIA_SCRIPT = `<script>(function () {
  var CSS = ".tm-pv{position:relative;display:block;background:#000;line-height:0}.tm-pv video{display:block;width:100%;height:auto}"
    + ".tm-pv .tm-bar{position:absolute;left:0;right:0;bottom:0;display:flex;align-items:center;gap:10px;padding:22px 12px 10px;background:linear-gradient(transparent,rgba(0,0,0,.8));color:#fff;font:12px/1 -apple-system,BlinkMacSystemFont,sans-serif}"
    + ".tm-pv button{all:unset;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;font-size:15px;line-height:1;min-width:22px;text-align:center}"
    + ".tm-pv input[type=range]{accent-color:#fff;cursor:pointer;height:4px;margin:0}.tm-pv .tm-seek{flex:1;min-width:0}.tm-pv .tm-vol{width:70px}"
    + ".tm-pv:fullscreen,.tm-pv:-webkit-full-screen{max-width:none!important;width:100%!important;height:100%!important;margin:0!important;display:flex;align-items:center;justify-content:center}"
    + ".tm-pv:fullscreen video,.tm-pv:-webkit-full-screen video{width:100%;height:100%;object-fit:contain}"
    + ".tm-pv .tm-speed{min-width:34px;font-size:12px}.tm-pv .tm-speedwrap{position:relative}"
    + ".tm-pv .tm-menu{position:absolute;bottom:30px;right:-8px;display:none;flex-direction:column;background:rgba(20,20,24,.95);border-radius:6px;padding:4px 0;min-width:80px}"
    + ".tm-pv .tm-menu.tm-open{display:flex}.tm-pv .tm-menu button{display:block;padding:7px 14px;text-align:left;font-size:13px;white-space:nowrap}"
    + ".tm-pv .tm-menu button:hover{background:rgba(255,255,255,.15)}.tm-pv .tm-menu button.tm-on{font-weight:700}"
    + ".tm-pv .tm-big{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:64px;height:64px;border-radius:50%;background:rgba(0,0,0,.6);font-size:28px;display:flex;align-items:center;justify-content:center}";
  var style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  function fmt(t) { if (!isFinite(t) || t < 0) t = 0; var s = Math.floor(t % 60); return Math.floor(t / 60) + ":" + (s < 10 ? "0" : "") + s; }
  var ICON_ON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.5 12a4.5 4.5 0 0 0-2.5-4.03v8.06A4.5 4.5 0 0 0 16.5 12z"/><path d="M14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54z"/></svg>';
  var ICON_OFF = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.3 9.3l1.4-1.4 2.3 2.3 2.3-2.3 1.4 1.4-2.3 2.3 2.3 2.3-1.4 1.4-2.3-2.3-2.3 2.3-1.4-1.4 2.3-2.3-2.3-2.3z" transform="translate(-2 0.7)"/></svg>';
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }

  function protect(video) {
    if (video.getAttribute("data-tm-protected") || !video.hasAttribute("controls")) return;
    video.setAttribute("data-tm-protected", "1");
    video.removeAttribute("controls");
    video.setAttribute("controlslist", "nodownload noremoteplayback");
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;

    var cs = getComputedStyle(video);
    var wrap = el("div", "tm-pv");
    wrap.style.maxWidth = cs.maxWidth !== "none" ? cs.maxWidth : video.getBoundingClientRect().width + "px";
    wrap.style.width = "100%";
    wrap.style.margin = cs.margin;
    video.style.margin = "0";
    video.parentNode.insertBefore(wrap, video);
    wrap.appendChild(video);

    var big = el("button", "tm-big", "\\u25B6");
    var bar = el("div", "tm-bar");
    var play = el("button", "", "\\u25B6");
    var time = el("span", "", "0:00 / 0:00");
    var seek = el("input", "tm-seek"); seek.type = "range"; seek.min = 0; seek.max = 0; seek.step = 0.1; seek.value = 0;
    var mute = el("button", ""); mute.innerHTML = ICON_ON; mute.setAttribute("aria-label", "Mute");
    var vol = el("input", "tm-vol"); vol.type = "range"; vol.min = 0; vol.max = 1; vol.step = 0.05; vol.value = 1;
    var speedWrap = el("div", "tm-speedwrap");
    var speed = el("button", "tm-speed", "1x");
    var menu = el("div", "tm-menu");
    speedWrap.appendChild(menu); speedWrap.appendChild(speed);
    var full = el("button", "", "\\u26F6");
    [play, time, seek, mute, vol, speedWrap, full].forEach(function (c) { bar.appendChild(c); });
    wrap.appendChild(big); wrap.appendChild(bar);

    function toggle() { if (video.paused) video.play(); else video.pause(); }
    function sync() { time.textContent = fmt(video.currentTime) + " / " + fmt(video.duration); seek.max = video.duration || 0; seek.value = video.currentTime; }
    video.addEventListener("click", toggle); play.addEventListener("click", toggle); big.addEventListener("click", toggle);
    video.addEventListener("play", function () { play.textContent = "\\u275A\\u275A"; big.style.display = "none"; });
    video.addEventListener("pause", function () { play.textContent = "\\u25B6"; big.style.display = "flex"; });
    video.addEventListener("timeupdate", sync); video.addEventListener("loadedmetadata", sync); video.addEventListener("durationchange", sync);
    seek.addEventListener("input", function () { video.currentTime = Number(seek.value); });
    mute.addEventListener("click", function () { video.muted = !video.muted; mute.innerHTML = video.muted ? ICON_OFF : ICON_ON; });
    vol.addEventListener("input", function () { video.volume = Number(vol.value); video.muted = video.volume === 0; mute.innerHTML = video.muted ? ICON_OFF : ICON_ON; });
    var rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
    var rateBtns = rates.map(function (r) {
      var b = el("button", r === 1 ? "tm-on" : "", r === 1 ? "Normal" : r + "x");
      b.addEventListener("click", function () {
        video.playbackRate = r;
        speed.textContent = r + "x";
        rateBtns.forEach(function (x) { x.className = x === b ? "tm-on" : ""; });
        menu.classList.remove("tm-open");
      });
      menu.appendChild(b);
      return b;
    });
    speed.addEventListener("click", function () { menu.classList.toggle("tm-open"); });
    document.addEventListener("click", function (e) { if (!speedWrap.contains(e.target)) menu.classList.remove("tm-open"); });
    full.addEventListener("click", function () {
      var d = document;
      if (d.fullscreenElement || d.webkitFullscreenElement) { (d.exitFullscreen || d.webkitExitFullscreen).call(d); }
      else { (wrap.requestFullscreen || wrap.webkitRequestFullscreen).call(wrap); }
    });
  }

  function scan(root) { var vs = (root.querySelectorAll ? root.querySelectorAll("video[controls]") : []); for (var i = 0; i < vs.length; i++) protect(vs[i]); }
  document.addEventListener("contextmenu", function (e) { if (e.target && e.target.closest && e.target.closest(".tm-pv")) e.preventDefault(); }, true);
  scan(document);
  new MutationObserver(function (muts) {
    muts.forEach(function (m) { m.addedNodes.forEach(function (n) { if (n.nodeType === 1) { if (n.matches && n.matches("video[controls]")) protect(n); else scan(n); } }); });
  }).observe(document.documentElement, { childList: true, subtree: true });
})();</script>`;

/** Puts the script just before `</body>` (or at the end if the page has none). */
export function injectProtectMediaScript(html: string): string {
  const idx = html.search(/<\/body\s*>/i);
  return idx === -1 ? html + PROTECT_MEDIA_SCRIPT : html.slice(0, idx) + PROTECT_MEDIA_SCRIPT + html.slice(idx);
}
