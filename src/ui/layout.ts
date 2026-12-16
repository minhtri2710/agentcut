// The workspace's arrangement: the tools panel's and the inspector's widths, the timeline's height, which of them are shown, and a focus mode.
// Kept by this browser only (localStorage), never in the project. Drawn as CSS variables and data attributes on #app, so a divider drag redraws
// no component but the dividers (the "layout" channel); the page redraws once when the drag ends (the viewer's frame scale and the timeline's
// drawn range follow the new sizes).
import { requestFrame } from "./frame.ts";
import { changed, layoutChanged } from "./state.ts";

export type Size = "lw" | "rw" | "th"; // the tools panel's width (the rail not included), the inspector's width, the timeline's height
export type Focus = "viewer" | "timeline" | null;
type Layout = Record<Size, number> & { left: boolean; right: boolean; tl: boolean };
const OPEN: Record<Size, "left" | "right" | "tl"> = { lw: "left", rw: "right", th: "tl" };

export const DEFAULT: Layout = { lw: 280, rw: 320, th: 310, left: true, right: true, tl: true };
/** px: each size's range, and the size under which a drag or a key step closes the panel */
export const LIMIT: Record<Size, [number, number]> = { lw: [200, 520], rw: [260, 560], th: [120, 900] };
export const COLLAPSE: Record<Size, number> = { lw: 120, rw: 160, th: 80 };
/** the viewer keeps this much room whatever the panels ask for; at or under NARROW px the tools panel floats over the viewer instead */
const VIEWER_W = 400, VIEWER_H = 200, RAIL = 60, HEADER = 44, NARROW = 1100, STORE = "agentcut.layout";

const ls = (globalThis as { localStorage?: Storage }).localStorage;
const clampTo = (k: Size, v: number) => Math.round(Math.max(LIMIT[k][0], Math.min(LIMIT[k][1], v)));

/** the stored arrangement, each value checked: anything unreadable is the default */
function load(): Layout {
  let j: Record<string, unknown> = {};
  try { const v = JSON.parse(ls?.getItem(STORE) || "{}"); if (v && typeof v === "object") j = v; } catch { /* unreadable: the defaults */ }
  const n = (k: Size) => (typeof j[k] === "number" && Number.isFinite(j[k]) ? clampTo(k, j[k] as number) : DEFAULT[k]);
  const b = (k: "left" | "right" | "tl") => (typeof j[k] === "boolean" ? (j[k] as boolean) : DEFAULT[k]);
  return { lw: n("lw"), rw: n("rw"), th: n("th"), left: b("left"), right: b("right"), tl: b("tl") };
}
function save() { try { ls?.setItem(STORE, JSON.stringify(L)); } catch { /* not kept: the arrangement lasts for this page */ } }

let L = load(), focus: Focus = null;
export const focusMode = (): Focus => focus;
export const narrow = () => window.innerWidth <= NARROW;

/** whether a panel is shown now (a focus mode hides some without changing what is stored) */
export function isOpen(k: Size): boolean {
  if (focus === "viewer") return false;
  if (k === "lw" && narrow()) return true; // narrow: the tools panel is the rail's overlay, opened from its toggle
  return L[OPEN[k]];
}

/** the sizes as drawn in this window, and how far each divider may go: the viewer keeps VIEWER_W x VIEWER_H, the side panels give way in proportion */
export function shown() {
  const w = window.innerWidth, h = window.innerHeight;
  const room = w - VIEWER_W - RAIL - 2, lw = isOpen("lw") && !narrow() ? L.lw : 0, rw = isOpen("rw") ? L.rw : 0;
  let elw = lw, erw = rw;
  if (lw + rw > room && lw + rw > 0) { const k = Math.max(0, room) / (lw + rw); elw = lw && Math.max(LIMIT.lw[0], lw * k); erw = rw && Math.max(LIMIT.rw[0], rw * k); }
  const thMax = Math.max(LIMIT.th[0], h - HEADER - VIEWER_H - 1);
  const th = focus === "timeline" ? thMax : Math.min(L.th, thMax);
  return {
    lw: Math.round(elw), rw: Math.round(erw), th: Math.round(th),
    max: { lw: Math.max(LIMIT.lw[0], Math.min(LIMIT.lw[1], room - erw)), rw: Math.max(LIMIT.rw[0], Math.min(LIMIT.rw[1], room - elw)), th: Math.min(LIMIT.th[1], thMax) } as Record<Size, number>,
  };
}

/** draw the arrangement on #app: the columns of #main, the timeline's height, and data-left/right/tl/focus for the CSS */
export function applyLayout() {
  const app = document.getElementById("app");
  if (!app) return;
  const s = shown(), n = narrow(), left = isOpen("lw"), right = isOpen("rw"), tl = focus === "timeline" || isOpen("th");
  app.style.setProperty("--main-cols", RAIL + (left && !n ? s.lw : 0) + "px auto minmax(" + (n ? 270 : 0) + "px,1fr) auto " + (right ? s.rw : 0) + "px");
  app.style.setProperty("--tl-h", tl ? s.th + "px" : "auto");
  app.dataset.left = left ? "open" : "closed";
  app.dataset.right = right ? "open" : "closed";
  app.dataset.tl = tl ? "open" : "closed";
  if (focus) app.dataset.focus = focus; else delete app.dataset.focus;
  if (n) app.dataset.narrow = ""; else delete app.dataset.narrow;
}

/** after a change: drawn now; settle redraws the page (the viewer's frame scale, the timeline's drawn range) */
function after(settle: boolean) { applyLayout(); layoutChanged(); if (settle) { changed(); requestFrame(); } }

// A divider's drag: the size at its start, and each move from there. Below COLLAPSE the panel closes; dragged back out it opens at the size dragged to.
let base = 0, before = L;
export function resizeStart(k: Size) {
  if (focus) { focus = null; applyLayout(); }
  base = isOpen(k) ? shown()[k] : 0; before = L;
}
export function resizeMove(k: Size, delta: number) {
  const v = base + delta, open = v >= COLLAPSE[k];
  L = { ...L, [OPEN[k]]: open, ...(open ? { [k]: clampTo(k, Math.min(v, shown().max[k])) } : {}) };
  after(false);
}
export function resizeEnd() { save(); after(true); }
/** a drag the browser took away (pointercancel, a lost capture): the arrangement from before it */
export function resizeCancel() { L = before; after(true); }

/** a divider's double-click: that size back to its default, its panel shown */
export function resetSize(k: Size) { focus = null; L = { ...L, [k]: DEFAULT[k], [OPEN[k]]: true }; save(); after(true); }
/** show or hide a panel at its last size; a focus mode ends */
export function toggle(k: Size) { const was = isOpen(k); focus = null; L = { ...L, [OPEN[k]]: !was }; save(); after(true); }
/** a focus mode on, or off when it is the one on */
export function setFocus(f: Focus) { focus = focus === f ? null : f; after(true); }
/** Escape: the focus mode ends; false when there was none */
export function exitFocus() { if (!focus) return false; focus = null; after(true); return true; }
/** every size and panel back to the defaults, and this browser's arrangement forgotten */
export function resetLayout() { focus = null; L = { ...DEFAULT }; try { ls?.removeItem(STORE); } catch { /* nothing was kept */ } after(true); }
