import { Button } from "@astryxdesign/core/Button";
import { clock } from "./view.ts";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Maximize, Pause, Play, Sparkles, StepBack, StepForward } from "lucide-react";
import { t } from "./i18n.ts";
import { startPrepare, stopPlay, togglePlay, videoFailed, videoShown, videoStarved } from "./jobs.ts";
import { requestFrame, settledFrame } from "./frame.ts";
import { ico } from "./kit.tsx";
import { useEffect, useRef, useState } from "react";
import { $, changed, moved, st, total, useChannel } from "./state.ts";
import { prepareText } from "./text.ts";
import { LayoutControls } from "./workspace.tsx";

/** the playhead to x and its picture (light while dragging); picture false: the playhead only (a press that may still become a click or a drag) */
export function seek(x: number, dragging = false, picture = true) { stopPlay(); st.t = Math.max(0, Math.min(total(), x)); moved(); if (picture) requestFrame(dragging); }

/** The picture's drawn box in the stage: #frame is object-fit: contain, so the frame is letterboxed inside the element's box. */
function drawnBox(img: HTMLElement, w: number, h: number) {
  const b = img.getBoundingClientRect(), k = Math.min(b.width / w, b.height / h), dw = w * k, dh = h * k;
  return { left: b.left + (b.width - dw) / 2, top: b.top + (b.height - dh) / 2, width: dw, height: dh };
}
/** a region in 0..1 of the frame from two points in page px, clamped to the picture; a box under 1% of a side is the whole picture's point (a click): 2% around it */
export function regionOf(box: { left: number; top: number; width: number; height: number }, x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
  const u = (x: number) => Math.min(1, Math.max(0, (x - box.left) / box.width)), v = (y: number) => Math.min(1, Math.max(0, (y - box.top) / box.height));
  let a = Math.min(u(x0), u(x1)), b = Math.min(v(y0), v(y1)), w = Math.abs(u(x1) - u(x0)), h = Math.abs(v(y1) - v(y0));
  if (w < 0.01 || h < 0.01) { a = Math.max(0, Math.min(0.98, u(x1) - 0.01)); b = Math.max(0, Math.min(0.98, v(y1) - 0.01)); w = 0.02; h = 0.02; }
  const r = (x: number) => Math.round(x * 10000) / 10000;
  return [r(a), r(b), r(Math.min(w, 1 - a)), r(Math.min(h, 1 - b))];
}

/** the keyboard's box in 0..1 of the picture: an arrow moves it by STEP, Shift+arrow resizes it (its right and bottom edges) */
const STEP = 0.05;
type Region = [number, number, number, number];
export function keyRegion(r: Region, key: string, shift: boolean): Region {
  const d = key === "ArrowLeft" ? [-STEP, 0] : key === "ArrowRight" ? [STEP, 0] : key === "ArrowUp" ? [0, -STEP] : key === "ArrowDown" ? [0, STEP] : [0, 0];
  const q = (x: number) => Math.round(x * 10000) / 10000;
  if (shift) { const w = Math.min(1 - r[0], Math.max(STEP, r[2] + d[0])), h = Math.min(1 - r[1], Math.max(STEP, r[3] + d[1])); return [r[0], r[1], q(w), q(h)]; }
  const x = Math.min(1 - r[2], Math.max(0, r[0] + d[0])), y = Math.min(1 - r[3], Math.max(0, r[1] + d[1]));
  return [q(x), q(y), r[2], r[3]];
}

/** Point mode (the chat's Point): a box dragged on the picture, or placed with the keys, becomes the frame the next message points at. It names the exact
 *  picture on screen (frame.ts settledFrame): while a newer one is on its way (a seek, a drag's light picture, a new revision) the box waits for it, so the
 *  agent is never sent a frame the person did not see. */
function Pointer() {
  useChannel("frame"); useChannel("t");
  const [drag, setDrag] = useState<{ id: number; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [kb, setKb] = useState<Region>([0.25, 0.25, 0.5, 0.5]);
  const set = st.S!.timeline.settings, stage = $("stage").getBoundingClientRect(), pic = drawnBox($("frame"), set.width, set.height), seen = settledFrame();
  // a box drawn while another picture replaced the one it started on names neither: it is dropped, and the person draws it again on the picture now shown
  if (drag && drag.id !== seen?.id) setDrag(null);
  /** id: the picture the gesture started on (a drag's mouse-down); the point is taken only while that same decoded exact picture is on screen */
  const pick = (region: Region, id?: number) => {
    const f = settledFrame();
    if (!f || (id !== undefined && f.id !== id)) { setDrag(null); return; } // not the playhead's exact picture, or not the one the drag started on: the hint says so
    st.chat.point = { t: f.t, revision: f.revision, region };
    st.chat.consent = false; st.chat.pointing = false; setDrag(null); changed();
    requestAnimationFrame(() => $("cconsent")?.focus()); // the sharing box is drawn by this change: the person's next step
  };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); st.chat.pointing = false; changed(); $("cpoint")?.focus(); } };
    document.addEventListener("keydown", esc, true);
    return () => document.removeEventListener("keydown", esc, true);
  }, []);
  const key = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); pick(kb); return; }
    if (!/^Arrow/.test(e.key)) return;
    e.preventDefault(); e.stopPropagation(); // the page's own arrow keys step the playhead: here they place the box
    setKb(keyRegion(kb, e.key, e.shiftKey));
  };
  return (
    <div id="vpoint" ref={ref} tabIndex={0} role="application" aria-label={t("pointKeys")} aria-describedby="vpointhint" onKeyDown={key}
      onMouseDown={(e) => { e.preventDefault(); if (seen) setDrag({ id: seen.id, x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY }); }}
      onMouseMove={(e) => { if (drag) setDrag({ ...drag, x1: e.clientX, y1: e.clientY }); }}
      onMouseUp={(e) => { if (drag) pick(regionOf(pic, drag.x0, drag.y0, e.clientX, e.clientY), drag.id); }}>
      <span id="vpointhint" className="vpointhint" role="status">{seen ? t("pointHint") : t("pointWait")}</span>
      {drag ? <div className="vbox" style={{ left: Math.min(drag.x0, drag.x1) - stage.left + "px", top: Math.min(drag.y0, drag.y1) - stage.top + "px", width: Math.abs(drag.x1 - drag.x0) + "px", height: Math.abs(drag.y1 - drag.y0) + "px" }} />
        : <div id="vkbox" className="vbox kb" style={boxStyle(pic, stage, kb)} />}
    </div>
  );
}
const boxStyle = (b: { left: number; top: number; width: number; height: number }, stage: DOMRect, r: Region) =>
  ({ left: b.left - stage.left + r[0] * b.width + "px", top: b.top - stage.top + r[1] * b.height + "px", width: r[2] * b.width + "px", height: r[3] * b.height + "px" });
/** the pointed region, drawn on the picture only while the picture on screen is the one it names (its time and revision): a seek or a new revision hides it */
function Pointed() {
  useChannel("frame"); useChannel("t");
  const p = st.chat.point, f = settledFrame();
  if (!p || st.playing || !st.S || !f || f.revision !== p.revision || f.t !== p.t) return null;
  const set = st.S.timeline.settings, stage = $("stage").getBoundingClientRect();
  return <div id="vpointed" className="vbox" aria-hidden="true" style={boxStyle(drawnBox($("frame"), set.width, set.height), stage, p.region)} />;
}

/** the playhead's time, as the timecode and as seconds: redrawn with the playhead alone */
function TimeCode({ fps }: { fps: number }) {
  useChannel("t");
  return <span className="vtime mono" aria-hidden="true"><b>{clock(st.t, fps)}</b><span className="mut"> / {clock(total(), fps)}</span></span>;
}
function Seconds() { useChannel("t"); return <span id="time" className="mono mut">{st.t.toFixed(2) + " s"}</span>; }

const playLabel = () => (st.playing || st.reverse ? t("stop") : !st.play ? t("play") : st.play.pct === null ? t("preparing") : t("preparingPct", st.play.pct));
const prepLabel = () => (st.prep === "starting" ? t("preparing") : st.prep ? prepareText(st.prep) : t("prepare"));
export const step = (n: number) => { if (st.S) seek(st.t + n / st.S.timeline.settings.fps); };
export const fullScreen = () => { const s = $("stage"); if (document.fullscreenElement) document.exitFullscreen(); else s.requestFullscreen?.().catch(() => {}); };

export function Viewer() {
  useChannel("jobs"); // the Play and Prepare labels follow their jobs
  const set = st.S?.timeline.settings, empty = !!st.S && !(total() > 0), fps = set ? set.fps : 30;
  return (
    <section id="viewer">
      <div className="vhead"><span>{t("player")}</span><span className="mono vset">{set ? set.width + "×" + set.height + " · " + set.fps + " fps" : ""}</span><span className="grow" /><LayoutControls /></div>
      <div id="stage">
        <img id="frame" className="none" alt="preview" style={{ display: st.playing ? "none" : "", aspectRatio: set ? set.width + "/" + set.height : "" }} />
        <video id="video" controls style={{ display: st.playing ? "" : "none" }}
          onLoadedData={videoShown} onError={(e) => videoFailed(e.currentTarget)} onEnded={stopPlay}
          onWaiting={() => videoStarved(true)} onPlaying={() => videoStarved(false)} />
        {empty && <div className="vempty"><b>{t("emptyTitle")}</b><span>{t("emptyHint")}</span></div>}
        {st.playing && <div className="mut" id="vlevel">{t("previewLevel")}</div>}
        {st.playing && st.starved && <div id="vbuf" role="status">{t("previewStarved")}</div>}
        {(st.reverse > 0 || ((st.playing || !!st.play) && st.rate !== 1)) && <div id="vrate" role="status">{st.reverse ? t("rateBack", st.reverse) : t("rateFwd", st.rate)}</div>}
        <div className="mut" id="vstat"></div>
        {st.chat.pointing && !!st.S && <Pointer />}
        <Pointed />
      </div>
      <div id="vbar">
        <TimeCode fps={fps} />
        <span className="vctl">
          <IconButton size="sm" variant="ghost" label={t("prevFrame")} tooltip={t("prevFrame")} icon={ico(StepBack)} isDisabled={empty} onClick={() => step(-1)} />
          <Button id="play" size="sm" variant={st.playing || st.reverse ? "secondary" : "primary"} icon={ico(st.playing || st.reverse ? Pause : Play)} label={playLabel()} isDisabled={empty} onClick={togglePlay} />
          <IconButton size="sm" variant="ghost" label={t("nextFrame")} tooltip={t("nextFrame")} icon={ico(StepForward)} isDisabled={empty} onClick={() => step(1)} />
        </span>
        <span className="vright">
          <Button id="prepare" size="sm" icon={ico(Sparkles)} label={prepLabel()} style={{ display: st.needPrepare || st.prep ? "" : "none" }} isDisabled={!!st.prep} onClick={() => startPrepare()} />
          <Seconds />
          <IconButton size="sm" variant="ghost" label={t("fullScreen")} tooltip={t("fullScreen")} icon={ico(Maximize)} onClick={fullScreen} />
        </span>
      </div>
    </section>
  );
}
