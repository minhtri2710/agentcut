// The viewer's picture: a latest-wins fetch of /api/frame at the playhead. A leaf module, so jobs and the viewer can both ask for a fresh frame.
import { t } from "./i18n.ts";
import { $, changed, st, total } from "./state.ts";
import { frameFailText, frameScale } from "./text.ts";

let pending: AbortController | undefined, deb = 0;

/** latest-wins frame fetch: at most one request in flight, debounced while scrubbing */
export function requestFrame(dragging = false) {
  clearTimeout(deb);
  pending?.abort();
  deb = window.setTimeout(() => pump(dragging), dragging ? 32 : 0);
}

// #frame and #vstat are written here, not drawn from st: a blob URL is swapped per frame, and the state line must show again when it repeats.
function pump(dragging: boolean) {
  if (!st.S || !(total() > 0)) return;
  const set = st.S.timeline.settings, box = $("stage").getBoundingClientRect();
  const scale = dragging ? 0.125 : frameScale(box.width, box.height, set.width, set.height, window.devicePixelRatio);
  const at = Math.min(st.t, Math.max(0, total() - 1 / set.fps)); // the server refuses t at or past the duration: the playhead at the end shows the last frame
  const url = "/api/frame?t=" + at.toFixed(3) + "&scale=" + scale + "&rev=" + st.S.revision;
  const ctl = pending = new AbortController();
  const t0 = performance.now(), frame = $<HTMLImageElement>("frame");
  fetch(url, { signal: ctl.signal }).then((r) => { if (!r.ok) return r.json().then((j) => { throw j.error; }); return r.blob(); }).then((b) => {
    if (ctl.signal.aborted) return;
    const old = frame.src;
    frame.src = URL.createObjectURL(b); frame.classList.remove("none"); if (old.indexOf("blob:") === 0) URL.revokeObjectURL(old);
    $("vstat").textContent = t("msPerFrame", Math.round(performance.now() - t0));
    if (!st.prep && st.needPrepare) { st.needPrepare = false; changed(); }
    pictureSettled();
  }, (e) => {
    if (ctl.signal.aborted) return;
    frame.classList.add("none"); // no frame for this revision: no stale or empty picture, the state text says why
    $("vstat").textContent = frameFailText(e);
    if (e && e.code === "not_prepared") { st.needPrepare = true; changed(); }
    pictureSettled();
  }).finally(() => { if (pending === ctl) pending = undefined; });
}

/** the first frame request has an answer (a picture, or the reason there is none): the thumbnails, which wait for it, may load now */
function pictureSettled() { if (!st.firstPictureReady) { st.firstPictureReady = true; changed(); } }
