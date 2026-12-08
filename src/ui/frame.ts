// The viewer's picture: a latest-wins fetch of /api/frame at the playhead. A leaf module, so jobs and the viewer can both ask for a fresh frame.
import { t } from "./i18n.ts";
import { $, changed, st, total } from "./state.ts";
import { frameFailText, frameScale } from "./text.ts";

let want: number | null = null, busy = false, deb = 0;

/** latest-wins frame fetch: at most one request in flight, debounced while scrubbing */
export function requestFrame() { clearTimeout(deb); deb = window.setTimeout(() => { want = st.t; pump(); }, 60); }

// #frame and #vstat are written here, not drawn from st: a blob URL is swapped per frame, and the state line must show again when it repeats.
function pump() {
  if (busy || want === null || !st.S) return;
  if (!(total() > 0)) { want = null; return; } // an empty timeline has no frame: the server would refuse it
  const set = st.S.timeline.settings, box = $("stage").getBoundingClientRect();
  const scale = frameScale(box.width, box.height, set.width, set.height, window.devicePixelRatio);
  const at = Math.min(want, Math.max(0, total() - 1 / set.fps)); // the server refuses t at or past the duration: the playhead at the end shows the last frame
  const url = "/api/frame?t=" + at.toFixed(3) + "&scale=" + scale + "&rev=" + st.S.revision;
  want = null; busy = true;
  const t0 = performance.now(), frame = $<HTMLImageElement>("frame");
  fetch(url).then((r) => { if (!r.ok) return r.json().then((j) => { throw j.error; }); return r.blob(); }).then((b) => {
    const old = frame.src;
    frame.src = URL.createObjectURL(b); frame.classList.remove("none"); if (old.indexOf("blob:") === 0) URL.revokeObjectURL(old);
    $("vstat").textContent = t("msPerFrame", Math.round(performance.now() - t0));
    if (!st.prep && st.needPrepare) { st.needPrepare = false; changed(); }
  }, (e) => {
    frame.classList.add("none"); // no frame for this revision: no stale or empty picture, the state text says why
    $("vstat").textContent = frameFailText(e);
    if (e && e.code === "not_prepared") { st.needPrepare = true; changed(); }
  }).then(() => {
    if (!st.firstPictureReady) { st.firstPictureReady = true; changed(); }
    busy = false; pump();
  });
}
