import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { Slider } from "@astryxdesign/core/Slider";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Copy, Eye, EyeOff, Film, Lock, LockOpen, Magnet, Music, Scissors, Crosshair, Snowflake, Trash2, Type as TypeIcon, Volume2, VolumeX, ZoomIn, ZoomOut, Maximize2 } from "lucide-react";
import { ico } from "./kit.tsx";
import { ops } from "./api.ts";
import { drag, kfDrag } from "./drag.ts";
import { dropEdit } from "./edits.ts";
import { getLang, t, type Key, type Lang } from "./i18n.ts";
import { kfTimes, near, pts } from "./keyframes.ts";
import { applyLib, LIB_DRAG } from "./library.tsx";
import { ASSET_DRAG } from "./media.tsx";
import { $, changed, findClip, LABEL, LANE, MAIN_LANE, openPath, refreshView, S, select, st, total, panned, useChannel, V, wavesLoaded, zoomed } from "./state.ts";
import { dur, num, start } from "./time.ts";
import type { Clip, State, Track } from "./types.ts";
import type { View } from "./view.ts";
import { clipOrder, edgeZone, laneRows, PAIR, resolveRef, tickStep } from "./view.ts";
import { playsFrom, TRANSITION_SECONDS } from "../pair.ts";
import { isLibraryKind } from "../library-kinds.ts";
import { playsForward } from "../playback.ts";
import { seek } from "./viewer.tsx";

/** a clip's colour by type: the theme's hue palette (background, border), so the lanes read like the rest of the page */
const HUE: Record<string, string> = { video: "blue", image: "teal", text: "purple", captions: "orange", shape: "yellow", color: "pink", lottie: "cyan", audio: "green", gap: "gray", compound: "red" };

/** the node of the clip with this id in the shown timeline: ids are free text, so no CSS selector is built from one */
export const clipNode = (id: string): HTMLElement | undefined =>
  Array.prototype.find.call(document.querySelectorAll<HTMLElement>("#lanes .clip"), (n: HTMLElement) => n.dataset.id === id) as HTMLElement | undefined;

/** the clip that had the focus when this draw began (a lane change replaces its node) */
let kept: string | null = null;
/** the clip the keyboard moves the focus to, when it is not drawn yet: the next draw draws it and focuses it */
let want: string | null = null;

/** one clip is in the tab order: the focused one, else the selected one, else the first in time order */
const tabStop = (): string | null => { const order = clipOrder(V()), c = order.find((x) => x.id === (want || kept || st.sel)) || order[0]; return c ? c.id : null; };

/** the tab stop is set on the nodes after each draw, not as a prop: the arrow keys move it between draws */
function syncTabStop() {
  if (!st.S) return;
  const stop = tabStop(), wanted = want, focus = want || kept;
  want = null;
  document.querySelectorAll<HTMLElement>("#lanes .clip").forEach((n) => { const ti = n.dataset.id === stop ? 0 : -1; if (n.tabIndex !== ti) n.tabIndex = ti; });
  // a kept focus stays where the timeline is scrolled (focus() would scroll back to the clip); a clip the keyboard moved to is scrolled into view
  if (focus && (document.activeElement as HTMLElement | null)?.dataset?.id !== focus) clipNode(focus)?.focus({ preventScroll: !wanted });
}

/** move the keyboard focus to this clip, drawing it first when it is outside the drawn range */
export function focusClip(id: string) {
  const n = clipNode(id);
  if (n) { n.tabIndex = 0; n.focus(); return; }
  want = id; changed();
}

// Only the part of the timeline around what its box shows is drawn: one box width each side of it, in steps of half a box, so a scroll draws again
// once per half box. The selected, picked, focused, dragged and tab-stop clips are drawn wherever they are.
function drawnRange(): { a: number; b: number } {
  const sc = document.getElementById("scroll"), w = Math.max(400, sc && sc.clientWidth > 0 ? sc.clientWidth : window.innerWidth), x = zoomScroll ?? (sc ? sc.scrollLeft : 0), q = Math.round(w / 2);
  return { a: Math.max(0, Math.floor((x - w) / q) * q), b: Math.ceil((x + 2 * w) / q) * q };
}
let drawn = { a: 0, b: 0 };
/** the scroll a zoom is about to set, while it draws the new width that scroll needs */
let zoomScroll: number | null = null;
function onScroll() { const r = drawnRange(); if (r.a !== drawn.a || r.b !== drawn.b) { drawn = r; panned(); } }

/** the zoom's range in px per second: the low end fits a 20 minute timeline in about 1,200 px */
const ZMIN = 1, ZMAX = 400;
const clampZoom = (pps: number) => Math.max(ZMIN, Math.min(ZMAX, pps));
/** the lanes' width in px at this scale: the timeline and a little after it, and at least what the box shows */
const laneWidth = (pps: number, shown: number) => Math.max((total() + 5) * pps, 10 * pps, shown);
/** zoom to pps, keeping the time at `at` (px from the box's left edge) where it is. Without `at`: the playhead when it is in view, else the view's
 *  middle. Only the timeline draws again. */
function setZoom(pps: number, at?: number) {
  if (pps === st.pps) return;
  const sc = $("scroll"), width = sc.clientWidth, head = LABEL + st.t * st.pps - sc.scrollLeft;
  const x = at ?? (head >= LABEL && head <= width ? head : (LABEL + width) / 2);
  const left = Math.max(0, Math.min(((sc.scrollLeft + x - LABEL) / st.pps) * pps + LABEL - x, LABEL + laneWidth(pps, width - LABEL) - width));
  st.pps = pps;
  zoomScroll = left;
  flushSync(zoomed);
  zoomScroll = null;
  sc.scrollLeft = left;
}
/** zoom in (k > 1) or out, within the range */
export const zoomBy = (k: number) => setZoom(clampZoom(st.pps * k));
/** the whole timeline fills the visible lanes, from its start */
export function fitZoom() { const sc = $("scroll"); if (st.S && total() > 0) { setZoom(clampZoom((sc.clientWidth - LABEL - 24) / total())); sc.scrollLeft = 0; } }

/** the selected clip (at the top level) and where the playhead is on it: split needs it inside, a freeze also takes the first or last frame */
function atPlayhead() {
  const c = st.S && st.sel && !V().nested ? findClip(st.sel) : null, v = st.S ? V() : null;
  const at = +st.t.toFixed(3), a0 = c && v ? v.off + v.k * start(c) : 0, a1 = c && v ? v.off + v.k * (start(c) + dur(c)) : 0;
  return { c, at, inside: !!c && at > a0 + 1e-3 && at < a1 - 1e-3, on: !!c && at >= a0 - 1e-3 && at <= a1 + 1e-3 };
}
/** why S cannot split now, or null */
export const splitOff = (): Key | null => { const p = atPlayhead(); return !p.c ? "offNoClip" : p.inside ? null : "offNotInside"; };
export function splitAtPlayhead() { const { c, at } = atPlayhead(); ops([{ op: "split_clip", id: c!.id, at }], "split " + c!.id); }

/** why the selected clip's hit cannot be put on the playhead, or null (the server measures the sound and refuses one without a hit) */
export const alignOff = (): Key | null => { const { c } = atPlayhead(); return !c ? "offNoClip" : c.type === "audio" ? null : "offNotAudio"; };
export function alignAtPlayhead() { const { c, at } = atPlayhead(); ops([{ op: "align_sound", id: c!.id, to: at }], "align " + c!.id); }

/** CapCut's edit tools over the timeline, on the selected clip at the playhead: split, delete, duplicate, freeze, align a sound's hit */
function Tools() {
  useChannel("t"); // split and freeze act at the playhead
  const { c, at, inside, on } = atPlayhead();
  const tool = (id: string, label: string, icon: Parameters<typeof ico>[0], ok: boolean, run: () => void) =>
    <IconButton id={id} size="sm" variant="ghost" label={label} tooltip={label} icon={ico(icon)} isDisabled={!ok} onClick={run} />;
  return (
    <span className="row" id="tools">
      {tool("tsplit", t("toolSplit"), Scissors, inside, splitAtPlayhead)}
      {tool("tdel", t("deleteClip"), Trash2, !!c, () => ops([{ op: "remove_clip", id: c!.id }], "remove " + c!.id))}
      {tool("tdup", t("toolDuplicate"), Copy, !!c, () => ops([{ op: "duplicate_clip", id: c!.id }], "duplicate " + c!.id))}
      {tool("tfreeze", t("toolFreeze"), Snowflake, on && c!.type === "video", () => ops([{ op: "freeze_frame", id: c!.id, at }], "freeze " + c!.id))}
      {tool("talign", t("toolAlign"), Crosshair, c?.type === "audio", alignAtPlayhead)}
    </span>
  );
}

const EDGE = 32; // px: a ruler drag this close to an end of the visible lanes, or past it, scrolls the timeline
const TURN_MS = 200; // the view's turn after a playing playhead

/** a press on the ruler puts the playhead there; a click asks for the exact picture once, on release; a drag shows light pictures while it moves.
 *  A move is a drag from the first one that puts the playhead at another time than the press did: Chrome also sends a mousemove where the
 *  pointer rests (after a layout change), and one past the end lands where the press did. A drag held by an end of the view scrolls the timeline,
 *  faster the further out it is, and the playhead goes with it. The release or the window losing focus ends the drag. */
function rulerDown(ev: MouseEvent) {
  if (ev.button !== 0) return;
  const sc = $("scroll");
  let x = ev.clientX, frame = 0, last = 0, dragging = false;
  const view = () => { const left = sc.getBoundingClientRect().left; return { a: left + LABEL, b: left + sc.clientWidth }; };
  const at = (drag: boolean, picture = true) => { const { a, b } = view(); seek((Math.max(a, Math.min(b, x)) - $("ruler").getBoundingClientRect().left) / st.pps, drag, picture); };
  const past = () => { const { a, b } = view(); return x < a + EDGE ? x - a - EDGE : x > b - EDGE ? x - b + EDGE : 0; };
  const scroll = (now: number) => {
    const d = Math.max(-2 * EDGE, Math.min(2 * EDGE, past())), from = sc.scrollLeft;
    if (d) sc.scrollLeft = from + Math.sign(d) * Math.max(1, (Math.abs(d) * Math.min(32, now - last)) / 50);
    last = now;
    frame = sc.scrollLeft === from ? 0 : requestAnimationFrame(scroll);
    if (frame) at(true);
  };
  at(false, false);
  const t0 = st.t;
  const move = (e: MouseEvent) => {
    x = e.clientX;
    if (!dragging) { at(false, false); if (st.t === t0) return; dragging = true; }
    at(true);
    if (!frame && past()) { last = performance.now(); frame = requestAnimationFrame(scroll); }
  };
  const end = () => {
    cancelAnimationFrame(frame);
    document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); window.removeEventListener("blur", blur);
  };
  const up = (e: MouseEvent) => { x = e.clientX; end(); at(false); };
  const blur = () => { end(); seek(st.t); };
  document.addEventListener("mousemove", move); document.addEventListener("mouseup", up); window.addEventListener("blur", blur);
}

/** the zone under a press: the trim zones are the painted handles (inside the border) plus the border itself */
const edgeAt = (ev: MouseEvent, box: HTMLElement) => {
  // the zones are the handles as drawn: ClipBox sizes them from the width it sets, which padding and borders can make the box wider than
  const r = box.getBoundingClientRect();
  return edgeZone(ev.clientX, r.left, r.width, box.clientLeft, parseFloat(box.style.width) || r.width);
};

function clipDown(ev: MouseEvent, tr: Track, c: Clip) {
  const target = ev.target as HTMLElement;
  if (ev.shiftKey) {
    ev.preventDefault();
    if (!st.picked.length && st.sel && st.sel !== c.id) st.picked.push(st.sel);
    const at = st.picked.indexOf(c.id);
    if (at >= 0) st.picked.splice(at, 1); else st.picked.push(c.id);
    select(st.sel); return;
  }
  if (target.dataset.t !== undefined) return kfDrag(ev, c, +target.dataset.t);
  if (ev.detail === 2 && c.type === "compound") { ev.preventDefault(); openPath(st.path.concat([c.id])); return; }
  if (V().nested) { select(c.id); return; }
  drag(ev, tr, c, edgeAt(ev, target.closest<HTMLElement>(".clip")!));
}

/** an asset from the media pool dropped on a lane: one add_clip there (the shown tracks only: an opened compound is read-only) */
/** what was dropped on a lane: a media pool asset is a new clip there; a library item goes on the clip under the pointer, or a text preset is a new title there */
function laneDrop(e: DragEvent, lane: HTMLElement, tr: Track) {
  const dt = e.dataTransfer, id = dt?.getData(ASSET_DRAG), lib = dt?.getData(LIB_DRAG);
  if ((!id && !lib) || V().nested) return;
  e.preventDefault();
  const at = (e.clientX - lane.querySelector(".lclips")!.getBoundingClientRect().left) / st.pps;
  if (id) return ops([dropEdit(tr, { asset: id }, at)], "add " + id + " to " + tr.id);
  const [kind, name] = lib!.split("/"), on = (e.target as HTMLElement).closest<HTMLElement>(".clip");
  if (!isLibraryKind(kind)) return;
  if (!on && kind === "text") return ops([dropEdit(tr, { text: t("libTitle"), duration: 3, preset: name }, at)], "add " + name + " title to " + tr.id);
  applyLib(kind, name, on ? findClip(on.dataset.id!) : null);
}
const laneOver = (e: DragEvent) => { if (!V().nested && e.dataTransfer && [ASSET_DRAG, LIB_DRAG].some((k) => Array.prototype.includes.call(e.dataTransfer!.types, k))) e.preventDefault(); };

/** waveform peaks per asset (and file path: a relinked asset is another sound), fetched once per page */
const waves = new Map<string, { rate: number; peaks: number[] } | "loading" | "failed">();
function peaksOf(id: string, path: string) {
  const key = id + "|" + path, w = waves.get(key);
  if (w === undefined) {
    waves.set(key, "loading");
    fetch("/api/peaks/" + encodeURIComponent(id)).then((r) => r.json()).then((j) => { waves.set(key, j.ok ? { rate: j.rate, peaks: j.peaks } : "failed"); wavesLoaded(); }, () => { waves.set(key, "failed"); });
  }
  return w && w !== "loading" && w !== "failed" ? w : null;
}

/** an audio clip's sound as bars, one per 2 px: the loudest peak of the source stretch each bar covers ([in, in + duration * speed]).
 *  Only the bars in [va, vb] (px from the clip's left edge: the drawn part of the clip) are drawn. */
function Wave({ c, path, width, va, vb }: { c: Clip; path: string; width: number; va: number; vb: number }) {
  useChannel("waves");
  const w = peaksOf(c.asset, path);
  if (!w) return null;
  const sp = Number(c.speed || 1) || 1, in0 = num(c.in || 0), span = dur(c) * sp, bars = Math.max(1, Math.floor(width / 2));
  const b0 = Math.max(0, Math.floor(va / 2)), b1 = Math.min(bars, Math.ceil(vb / 2));
  if (b1 <= b0) return null;
  let d = "";
  for (let b = b0; b < b1; b++) {
    let m = 0;
    for (let k = Math.floor((in0 + (span * b) / bars) * w.rate), end = Math.min(w.peaks.length, Math.ceil((in0 + (span * (b + 1)) / bars) * w.rate)); k < end; k++) m = Math.max(m, w.peaks[k]);
    const h = Math.max(0.5, (m / 255) * 13);
    d += "M" + ((b - b0) * 2 + 1) + " " + (14 - h).toFixed(1) + "V" + (14 + h).toFixed(1);
  }
  return <svg className="wave" width={(b1 - b0) * 2} height="28" style={{ left: b0 * 2 + "px" }}><path d={d} /></svg>;
}

const TILE = 68; // px: one thumbnail of the strip (16:9 at the clip's height)
/** a video clip's thumbnail strip: one frame per tile, at the source time the tile's middle plays (rounded to 0.5 s, so zooming reuses frames).
 *  A clip whose source does not run forward at one speed (freeze, reverse, loop, speed ramp) shows its in-point frame. */
function thumbs(c: Clip, id: string, kind: string, width: number, k: number, pps: number) {
  const url = (t: number) => "/api/thumb/" + encodeURIComponent(id) + "?t=" + t.toFixed(2) + "&placeholder", in0 = num(c.in || 0);
  const single = kind === "image" || !playsForward(c);
  const sp = Number(c.speed || 1) || 1, n = Math.min(24, Math.max(1, Math.ceil(width / TILE)));
  return (
    <span className="clip-thumbs" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <img key={i} alt="" loading="lazy" fetchPriority="low" width={TILE}
          src={url(single ? in0 : Math.round((in0 + ((i * TILE + TILE / 2) / (k * pps)) * sp) * 2) / 2)} />
      ))}
    </span>
  );
}

type BoxProps = { tr: Track; c: Clip; i: number; v: View; pps: number; sel: boolean; pick: boolean; d: typeof st.drag; kd: typeof st.kfDrag; ready: boolean; lang: Lang; wa: number; wb: number };
/** one clip: drawn again only when one of its props changes (a selection redraws the two clips it concerns, a playhead move none).
 *  lang is a prop for that reason: its labels are in the page's language. [wa, wb] is the drawn range in lane px when it cuts this clip, else ±Infinity. */
const ClipBox = memo(function ClipBox({ tr, c, i, v, pps, sel, pick, d, kd, ready, wa, wb }: BoxProps) {
  const x0 = v.off + v.k * start(c), w = v.k * dur(c);
  let left = x0 * pps, width = Math.max(4, w * pps);
  if (d && d.mode === "l") { left += d.dx; width = Math.max(4, w * pps - d.dx); }
  else if (d && d.mode === "r") width = Math.max(4, w * pps + d.dx);
  const off = c.enabled === false || x0 + w <= v.lo + 1e-6 || x0 >= v.hi - 1e-6; // disabled, or outside the opened compound's window
  const a = c.asset && S().timeline.assets[c.asset];
  const strip = ready && a && (a.kind === "video" || a.kind === "image") && c.type !== "audio" ? thumbs(c, c.asset, a.kind, width, v.k, pps) : null;
  const label = c.text || c.name || (a ? (a.path || "").split("/").pop() : c.type);
  const trn = c.transition && playsFrom(tr, i, PAIR) ? c.transition : null; // the cue shows a transition that plays (pair.ts, as the renderer pairs)
  const va = Math.max(0, wa - left), vb = Math.min(width, wb - left); // the drawn part of the clip, px from its left edge
  return (
    <div className={"clip" + (sel ? " sel" : "") + (pick ? " pick" : "") + (off ? " off" : "")} data-id={c.id} role="button"
      aria-label={t("clipLabel", c.id, c.type, start(c).toFixed(2))} title={c.id + " " + c.type + "  " + start(c).toFixed(2) + "-" + (start(c) + dur(c)).toFixed(2) + "s"}
      style={{ left: left + "px", width: width + "px", ["--hue" as string]: "var(--color-background-" + (HUE[c.type] || "gray") + ")", ["--hue-line" as string]: "var(--color-border-" + (HUE[c.type] || "gray") + ")", transform: d && d.mode === "move" ? "translate(" + d.dx + "px,0px)" : "" }}
      onMouseDown={(ev) => clipDown(ev.nativeEvent, tr, c)}
      onMouseMove={v.nested ? undefined : (ev) => { const b = ev.currentTarget; b.style.cursor = edgeAt(ev.nativeEvent, b) === "move" ? "" : "ew-resize"; }}>
      {strip}
      {c.type === "audio" && a && ready && <Wave c={c} path={a.path || ""} width={width} va={va} vb={vb} />}
      <span className="clabel">{c.id + " · " + String(label).slice(0, 60)}</span>
      {c.effects && c.effects.length ? <span className="fx" title={c.effects.map((e: { type?: string }) => e.type).join(", ")}>fx</span> : null}
      {trn && <div className="tr" style={{ width: v.k * (typeof trn === "object" ? num(trn.duration || TRANSITION_SECONDS) : TRANSITION_SECONDS) * pps + "px" }} title={t("transition", trn.type || trn)} />}
      {/* the trim handles show the trim zones edgeZone hit-tests (8 px, at most a quarter of the clip each) */}
      {!v.nested && <div className="h l" data-edge="l" style={{ width: Math.min(8, width / 4) + "px" }} />}
      {!v.nested && <div className="h r" data-edge="r" style={{ width: Math.min(8, width / 4) + "px" }} />}
      {kfTimes(c).filter((kt) => kt >= -1e-6 && kt <= dur(c) + 1e-6 && v.k * kt * pps >= va - 8 && v.k * kt * pps <= vb + 8).map((kt) => ( // a split's right half keeps the curve's keys before its head
        <div key={kt} className="kf" data-t={String(kt)} style={{ left: v.k * kt * pps + (kd && near(kd.kt, kt) ? kd.dx : 0) + "px" }}
          title={t("keyframeAt", kt, Object.keys(c.keyframes).filter((p) => pts(c.keyframes[p]).some((q) => near(q[0], kt))).join(", "))} />
      ))}
    </div>
  );
});

function Crumbs() {
  const p = st.path;
  return (
    <span id="crumbs">
      {[t("timeline")].concat(p).map((name, i) => [
        i ? " › " : "",
        i === p.length ? <span key={i} className="cur">{name}</span> : <a key={i} href="#" onClick={(e) => { e.preventDefault(); openPath(p.slice(0, i)); }}>{name}</a>,
      ])}
      {p.length ? t("readOnly") : ""}
    </span>
  );
}

/** a track header's hide, mute or lock toggle: one update_track (the shown tracks are the timeline's: an opened compound's are read-only) */
function toggleTrack(tr: Track, field: "hidden" | "muted" | "locked") {
  ops([{ op: "update_track", id: tr.id, set: { [field]: !tr[field] } }], (tr[field] ? "un" : "") + { hidden: "hide ", muted: "mute ", locked: "lock " }[field] + tr.id);
}

/** a track header toggle: its icon shows the state (on: the track is hidden, muted or locked) */
function Toggle({ tr, field, on, off, label, ro }: { tr: Track; field: "hidden" | "muted" | "locked"; on: Parameters<typeof ico>[0]; off: Parameters<typeof ico>[0]; label: string; ro: boolean }) {
  return <ToggleButton data-toggle={field} size="sm" isIconOnly label={label} isPressed={!!tr[field]} isDisabled={ro} icon={ico(off)} pressedIcon={ico(on)} onPressedChange={() => toggleTrack(tr, field)} />;
}

/** a lane's height: the main (magnetic) track is taller, as CapCut's main track and Final Cut's primary storyline are */
const laneH = (tr: Track) => (tr.magnetic ? MAIN_LANE : LANE);
const TRACK_ICON = (tr: Track) => (tr.kind === "audio" ? Music : tr.id === "text" ? TypeIcon : tr.magnetic ? Magnet : Film);

/** the ruler's ticks and markers: drawn again only when the width, the zoom or the markers change */
const Ruler = memo(function Ruler({ W, pps, markers, a, b }: { W: number; pps: number; markers: State["timeline"]["markers"]; a: number; b: number }) {
  const step = tickStep(pps), n0 = Math.floor(a / pps / step), n1 = Math.min(Math.ceil(W / pps / step), Math.ceil(b / pps / step) + 1);
  return (
    <div id="ruler" style={{ width: W + "px", marginLeft: LABEL + "px" }} onMouseDown={(e) => rulerDown(e.nativeEvent)}>
      {Array.from({ length: Math.max(0, n1 - n0) }, (_, n) => (n0 + n) * step).map((x) => <div key={"t" + x} className="tick" style={{ left: x * pps + "px" }}>{x + "s"}</div>)}
      {(markers || []).map((m, n) => [m, n] as const).filter(([m]) => num(m.t) * pps >= a - 200 && num(m.t) * pps <= b).map(([m, n]) => <div key={"m" + n} className="marker" style={{ left: num(m.t) * pps + "px" }} title={m.t + "s " + (m.label || "")}>{m.label || ""}</div>)}
    </div>
  );
});

function Lanes({ W }: { W: number }) {
  useChannel("pan");
  const tl = S().timeline, v = V(), pps = st.pps, { a, b } = (drawn = drawnRange());
  const ae = document.activeElement as HTMLElement | null, focused = ae && ae.classList && ae.classList.contains("clip") ? ae.dataset.id : null;
  const always = new Set([st.sel, kept, focused, want, tabStop(), st.drag?.id, st.kfDrag?.id, ...st.picked].filter((x): x is string => !!x));
  const shown = (c: Clip) => { const x = (v.off + v.k * start(c)) * pps; return always.has(c.id) || (x < b && x + Math.max(4, v.k * dur(c) * pps) > a); };
  const cut = (c: Clip) => { const x = (v.off + v.k * start(c)) * pps; return x < a || x + v.k * dur(c) * pps > b; };
  const rows = laneRows(v.tracks), firstAudio = rows.findIndex((t) => t.kind === "audio");
  const laneOf: Record<string, number> = {}, top: number[] = [];
  let H = 0;
  rows.forEach((tr, i) => { top.push(H); H += laneH(tr); tr.clips.forEach((c) => { laneOf[c.id] = i; }); });
  const mid = (i: number) => top[i] + laneH(rows[i]) / 2;
  return [
    <Ruler key="ruler" W={W} pps={pps} markers={tl.markers} a={a} b={b} />,
    <InOut key="inout" pps={pps} />,
    <div key="lanes" id="lanes">
      {rows.map((tr, i) => (
        <div key={tr.id} className={"lane" + (tr.magnetic ? " main" : "") + (i === firstAudio && i > 0 ? " first-audio" : "") + (tr.locked ? " locked" : "") + (tr.hidden ? " hidden" : "") + (tr.muted ? " muted" : "")} data-track={tr.id} onDragOver={(e) => laneOver(e.nativeEvent)} onDrop={(e) => laneDrop(e.nativeEvent, e.currentTarget, tr)}>
          <div className="lname" title={[tr.kind || "video", tr.magnetic ? "magnetic" : ""].filter(Boolean).join(" ")}>
            <b>{ico(TRACK_ICON(tr))}{tr.id}</b>
            <div className="tbtns">
              {tr.kind !== "audio" && <Toggle tr={tr} field="hidden" on={EyeOff} off={Eye} label={t(tr.hidden ? "showTrack" : "hideTrack", tr.id)} ro={v.nested} />}
              <Toggle tr={tr} field="muted" on={VolumeX} off={Volume2} label={t(tr.muted ? "unmuteTrack" : "muteTrack", tr.id)} ro={v.nested} />
              <Toggle tr={tr} field="locked" on={Lock} off={LockOpen} label={t(tr.locked ? "unlockTrack" : "lockTrack", tr.id)} ro={v.nested} />
            </div>
          </div>
          <div className="lclips">{tr.clips.map((c, i) => shown(c) && <ClipBox key={c.id} tr={tr} c={c} i={i} v={v} pps={pps} sel={c.id === st.sel} pick={st.picked.includes(c.id)}
            d={st.drag && st.drag.id === c.id ? st.drag : null} kd={st.kfDrag && st.kfDrag.id === c.id && !v.nested ? st.kfDrag : null} ready={st.firstPictureReady} lang={getLang()}
            wa={cut(c) ? a : -Infinity} wb={cut(c) ? b : Infinity} />)}</div>
        </div>
      ))}
    </div>,
    <svg key="links" id="links" width={W} height={H} style={{ left: LABEL + "px" }}>
      {rows.flatMap((tr, i) => tr.clips.map((c) => {
        if (!c.attach_to) return null;
        const pid = resolveRef(v.tracks, c.attach_to);
        if (pid === null || laneOf[pid] === undefined) return null;
        const x = (v.off + v.k * start(c)) * pps, y1 = mid(i), y2 = mid(laneOf[pid]);
        if (x < a || x > b) return null;
        return [<path key={c.id + "l"} d={"M" + x + " " + y1 + " L" + x + " " + y2} stroke="var(--color-text-warning)" strokeDasharray="3 3" />, <circle key={c.id + "c"} cx={x} cy={y2} r="3" fill="var(--color-text-warning)" />];
      }))}
    </svg>,
    <Playhead key="ph" H={H} />,
    <Flash key="flash" rows={rows} top={top} H={H} pps={pps} nested={v.nested} />,
  ];
}

/** where the History's change is (a removed clip: where it was), over its track's lane; at the top level only, where the change times are */
function Flash({ rows, top, H, pps, nested }: { rows: Track[]; top: number[]; H: number; pps: number; nested: boolean }) {
  const f = st.flash;
  if (!f || nested) return null;
  const i = rows.findIndex((r) => r.id === f.track), y = i < 0 ? 0 : top[i], h = i < 0 ? H : laneH(rows[i]);
  return <div id="flash" data-id={f.id} data-kind={f.kind} aria-hidden="true" style={{ left: LABEL + f.t * pps + "px", width: Math.max(4, (f.end - f.t) * pps) + "px", top: 24 + y + "px", height: h + "px" }} />;
}

/** the in and out marks (I, O) over the ruler: the range Play and the export dialog use */
function InOut({ pps }: { pps: number }) {
  const { a, b } = st.range;
  if (a === null && b === null) return null;
  const x0 = (a ?? 0) * pps, x1 = (b ?? total()) * pps;
  return <div id="inout" aria-hidden="true" style={{ left: LABEL + x0 + "px", width: Math.max(0, x1 - x0) + "px" }} data-a={a ?? ""} data-b={b ?? ""} />;
}

/** the animation frame of the view's turn after the playhead */
let turning = 0;
const stopTurn = () => cancelAnimationFrame(turning);
/** move the view to this scroll, eased over TURN_MS (at once under reduced motion). Not the browser's smooth scrollTo: that one can swallow a wheel
 *  turned meanwhile. A scroll by anything else ends the turn. */
function turnTo(sc: HTMLElement, to: number) {
  stopTurn();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) { sc.scrollLeft = to; return; }
  const from = sc.scrollLeft, start = performance.now();
  let set = from;
  const step = (now: number) => {
    if (sc.scrollLeft !== set) return;
    const k = Math.max(0, Math.min(1, (now - start) / TURN_MS));
    sc.scrollLeft = from + (to - from) * (1 - (1 - k) ** 3);
    set = sc.scrollLeft;
    if (k < 1) turning = requestAnimationFrame(step);
  };
  turning = requestAnimationFrame(step);
}

/** the playhead line: redrawn with the playhead alone. While it plays (either way), the view turns when the playhead's own move takes it out, or when
 *  the Play starts outside it. Both places are read against the scroll as it is now, so a view scrolled by hand away from the playhead stays. */
function Playhead({ H }: { H: number }) {
  useChannel("t");
  const was = useRef<number | null>(null); // the playhead's time at the last draw of this Play
  useLayoutEffect(() => {
    if (!st.playing && !st.reverse) { was.current = null; return; }
    const sc = $("scroll"), view = sc.clientWidth - LABEL, x = st.t * st.pps - sc.scrollLeft;
    const before = was.current === null ? null : was.current * st.pps - sc.scrollLeft;
    was.current = st.t;
    const out = x < 0 || x > view, left = before === null || (before >= 0 && before <= view);
    if (out && left) turnTo(sc, st.t * st.pps - view * (st.reverse ? 0.9 : 0.1));
  });
  return <div id="ph" style={{ left: LABEL + st.t * st.pps + "px", height: H + 24 + "px" }} />;
}

export function Timeline() {
  useChannel("zoom");
  const scroll = useRef<HTMLDivElement>(null);
  const ae = document.activeElement as HTMLElement | null;
  kept = ae && ae.classList && ae.classList.contains("clip") ? ae.dataset.id ?? null : null;
  useLayoutEffect(syncTabStop);
  useEffect(() => {
    const sc = scroll.current!;
    // the wheel events of one frame are one zoom, around where the pointer is at the last of them
    let frame = 0, pps = 0, x = 0;
    const wheel = (e: WheelEvent) => {
      stopTurn(); // a hand on the timeline wins over a turn after the playhead
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      pps = clampZoom((frame ? pps : st.pps) * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
      x = Math.max(LABEL, e.clientX - sc.getBoundingClientRect().left);
      frame ||= requestAnimationFrame(() => { frame = 0; setZoom(pps, x); });
    };
    sc.addEventListener("wheel", wheel, { passive: false });
    sc.addEventListener("scroll", onScroll, { passive: true });
    sc.addEventListener("pointerdown", stopTurn);
    window.addEventListener("resize", onScroll);
    return () => { cancelAnimationFrame(frame); stopTurn(); sc.removeEventListener("pointerdown", stopTurn); sc.removeEventListener("wheel", wheel); sc.removeEventListener("scroll", onScroll); window.removeEventListener("resize", onScroll); };
  }, []);
  const shown = scroll.current ? scroll.current.clientWidth - LABEL : 0; // the lanes and the ruler fill the box at least
  const W = laneWidth(st.pps, shown);
  return (
    <section id="tl">
      <div id="tbar">
        <Tools />
        <Crumbs />
        <span className="grow" />
        <span className="mut mono" id="dur" title={t("tlHint")}>{st.S ? total().toFixed(2) + " s" : ""}</span>
        <span className="zoom">
          <IconButton size="sm" variant="ghost" label={t("zoomOut")} tooltip={t("zoomOut")} icon={ico(ZoomOut)} onClick={() => setZoom(clampZoom(st.pps / 1.5))} />
          <Slider id="zoom" label={t("zoom")} isLabelHidden valueDisplay="none" min={ZMIN} max={ZMAX} step={1} value={Math.round(st.pps)} onChange={(v: number) => setZoom(v)} width={120} />
          <IconButton size="sm" variant="ghost" label={t("zoomIn")} tooltip={t("zoomIn")} icon={ico(ZoomIn)} onClick={() => setZoom(clampZoom(st.pps * 1.5))} />
          <IconButton id="zfit" size="sm" variant="ghost" label={t("zoomFit")} tooltip={t("zoomFit")} icon={ico(Maximize2)} onClick={fitZoom} />
        </span>
      </div>
      <div id="scroll" ref={scroll} role="region" aria-label={t("timeline")} tabIndex={0}>
        <div id="inner" style={{ width: st.S ? W + LABEL + "px" : "" }}>
          {st.S ? <Lanes W={W} /> : [<div key="ruler" id="ruler" style={{ marginLeft: LABEL + "px" }} />, <div key="lanes" id="lanes" />, <svg key="links" id="links" />, <div key="ph" id="ph" />]}
        </div>
      </div>
    </section>
  );
}
