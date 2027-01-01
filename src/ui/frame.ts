// The viewer's picture: /api/frame at the playhead. A leaf module, so jobs and the viewer can both ask for a fresh frame.
// A settled request (a click, a key, a new revision, the end of a drag) is the exact picture at the viewer's scale: it cancels every request before it.
// A drag keeps one light request in flight and asks the next one, for the newest time, when that one answers: a move never cancels it, so a
// drag shows pictures however fast the moves come, at the pace the server draws them. Its scale adapts between two, half the viewer's and the
// viewer's own: a quick answer moves it up, a slow one down. Every drag request says it is light: the server draws it with an interactive renderer
// (graded after the resize where that is safe, a large source read from its proxy once that is built: media.ts), apart from the exact one. The server keeps
// the project's exact renderer and one for each of the drag's two scales (frame-cache.ts), so a drag never makes it rebuild one, and the release's exact
// picture never waits behind a drag's. When the playhead rests during the drag, the exact picture follows (STILL_MS).
// Every request takes a number: a reply older than the picture shown is dropped, so a slow light reply never replaces the exact picture after it.
import { t } from "./i18n.ts";
import { $, changed, framed, st, total } from "./state.ts";
import { setPreviewBusy, setPreviewError } from "./status.ts";
import { frameFailText, frameScale } from "./text.ts";

const FAST_MS = 45, SLOW_MS = 90, STILL_MS = 150;
let sharpDrag = false; // the drag asks at the viewer's own scale (its answers were quick), else at half of it
let seq = 0, shown = 0, deb = 0, still = 0, dragT = NaN;
let exact: AbortController | undefined; // the settled request in flight
let light: { ctl: AbortController; at: number } | undefined; // the drag's request in flight, and the time it asked for
let presented: { id: number; t: number; revision: number } | null = null; // the exact picture on screen, decoded: its request, time and revision (null: a light one, one still decoding, none, or a failure)

/** the time at which the frame at the playhead is drawn: the server refuses t at or past the duration, so the playhead at the end shows the last frame */
export const frameTime = () => (st.S ? +Math.min(st.t, Math.max(0, total() - 1 / st.S.timeline.settings.fps)).toFixed(3) : 0);
/** the exact picture on screen when it is the playhead's, of the revision the page shows, and nothing newer is on its way: what a person pointing at it sees */
export function settledFrame(): { id: number; t: number; revision: number } | null {
  if (!presented || exact || light || !st.S || presented.revision !== st.S.revision || presented.t !== frameTime()) return null;
  return presented;
}

/** the picture at the playhead: exact now, or (dragging) a light one as soon as the one in flight has answered */
export function requestFrame(dragging = false) {
  if (!dragging) { clearTimeout(still); dragT = NaN; requestExact(); return; }
  if (st.t !== dragT) { dragT = st.t; clearTimeout(still); still = window.setTimeout(requestExact, STILL_MS); }
  if (!light) pumpLight();
}

function requestExact() {
  clearTimeout(deb);
  exact?.abort(); exact = undefined; light?.ctl.abort(); light = undefined; // an aborted request's end leaves the busy state to the new one
  deb = window.setTimeout(() => { exact = new AbortController(); fetchFrame(null, exact); }, 0);
  setPreviewBusy(true);
}

function pumpLight() {
  const ctl = new AbortController(), at = st.t, t0 = performance.now(), full = viewerScale();
  light = { ctl, at };
  fetchFrame(sharpDrag ? full : full / 2, ctl, true).then((ok) => {
    const ms = performance.now() - t0;
    if (ok && ms < FAST_MS) sharpDrag = true;
    else if (ok && ms > SLOW_MS) sharpDrag = false;
  }).finally(() => {
    if (light?.ctl !== ctl) return;
    light = undefined;
    if (st.t !== at) pumpLight(); // the playhead moved while it was on its way: the newest time, once
  });
}

/** the exact picture's scale: the viewer box over the project size, at the device pixel ratio */
function viewerScale() {
  const set = st.S!.timeline.settings, box = $("stage").getBoundingClientRect();
  return frameScale(box.width, box.height, set.width, set.height, window.devicePixelRatio);
}

// #frame and #vstat are written here, not drawn from st: a blob URL is swapped per frame, and the state line must show again when it repeats.
/** resolves true when a picture of this request was shown */
function fetchFrame(scale: number | null, ctl: AbortController, light = false): Promise<boolean> {
  if (!st.S || !(total() > 0)) { if (exact === ctl) { exact = undefined; setPreviewBusy(false); } return Promise.resolve(false); }
  const my = ++seq, sc = scale ?? viewerScale(), at = frameTime(), rev = st.S.revision;
  const url = "/api/frame?t=" + at.toFixed(3) + "&scale=" + sc + "&rev=" + rev + (light ? "&light=1" : "");
  const t0 = performance.now(), frame = $<HTMLImageElement>("frame");
  const current = () => !ctl.signal.aborted && my > shown;
  let repeats = false; // the picture's smooth slow motion frames are not prepared
  return fetch(url, { signal: ctl.signal }).then((r) => { if (!r.ok) return r.json().then((j) => { throw j.error; }); repeats = r.headers.has("x-smooth-missing"); return r.blob(); }).then((b) => {
    if (!current()) return false;
    shown = my; presented = null;
    const old = frame.src;
    frame.src = URL.createObjectURL(b);
    // the picture counts as on screen once it is decoded, and only while no newer one replaced it
    if (!light) frame.decode().then(() => { if (shown === my) { presented = { id: my, t: at, revision: rev }; framed(); } }, () => {}); frame.classList.remove("none"); if (old.indexOf("blob:") === 0) URL.revokeObjectURL(old);
    $("vstat").textContent = t("msPerFrame", Math.round(performance.now() - t0));
    if (!st.prep && (st.needPrepare !== repeats || st.smoothMissing !== repeats)) { st.needPrepare = st.smoothMissing = repeats; changed(); }
    setPreviewError(null);
    pictureSettled();
    return true;
  }, (e) => {
    if (!current()) return false;
    shown = my; presented = null;
    frame.classList.add("none"); // no frame for this revision: no stale or empty picture, the state text says why
    $("vstat").textContent = frameFailText(e);
    if (e && e.code === "not_prepared") { st.needPrepare = true; changed(); }
    setPreviewError(e && e.message ? e : { code: "frame_failed", message: frameFailText(e) });
    pictureSettled();
    return false;
  }).finally(() => { if (exact === ctl) { exact = undefined; setPreviewBusy(false); } framed(); }); // the viewer's pointed box follows the picture on screen
}

/** the first frame request has an answer (a picture, or the reason there is none): the thumbnails, which wait for it, may load now */
function pictureSettled() { if (!st.firstPictureReady) { st.firstPictureReady = true; changed(); } }

/** The picture's drawn box in the stage: #frame is object-fit: contain, so the frame is letterboxed inside the element's box. */
export function drawnBox(img: HTMLElement, w: number, h: number) {
  const b = img.getBoundingClientRect(), k = Math.min(b.width / w, b.height / h), dw = w * k, dh = h * k;
  return { left: b.left + (b.width - dw) / 2, top: b.top + (b.height - dh) / 2, width: dw, height: dh };
}
