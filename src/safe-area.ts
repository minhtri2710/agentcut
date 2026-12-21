// Safe areas for text, in canvas px, and a text box's ring. Pure (no Skia), so the edit path (templates) and the renderer (guides, review) share one definition.
import type { Dict } from "./parse.ts";

/** The title-safe rect's inset from each canvas edge, a fraction of the canvas. */
export const TITLE_INSET = 0.05;
/** title = TITLE_INSET inset rect; ui = social-app overlay zones on 9:16 (caption/buttons/top bar). */
export function safeZones(W: number, H: number) {
  const ui: [string, number, number, number, number][] = H > W
    ? [["top bar", 0, 0, W, H * 0.1], ["bottom caption/UI", 0, H * 0.8, W, H * 0.2], ["right-side buttons", W * 0.86, H * 0.45, W * 0.14, H * 0.35]] : [];
  return { title: [W * TITLE_INSET, H * TITLE_INSET, W * (1 - 2 * TITLE_INSET), H * (1 - 2 * TITLE_INSET)] as [number, number, number, number], ui };
}

export type Edge = "top" | "bottom" | "left" | "right";

/** The edges a `position` name is anchored to ("bottom_left": bottom, left; "center": none). */
export const edgesOf = (position?: string): Edge[] => (["top", "bottom", "left", "right"] as const).filter((e) => position?.includes(e));

/** Distance in px from `edge` that keeps a box inside the title area and clear of the full-width UI bars. */
function inset(W: number, H: number, edge: Edge): number {
  const z = safeZones(W, H), [x, y, w, h] = z.title;
  let v = { top: y, bottom: H - (y + h), left: x, right: W - (x + w) }[edge];
  for (const [, ux, uy, uw, uh] of z.ui) {
    if (uw < W) continue; // a side zone does not limit a margin
    if (edge === "top" && ux === 0 && uy === 0) v = Math.max(v, uh);
    if (edge === "bottom" && uy + uh >= H) v = Math.max(v, H - uy);
  }
  return v;
}

/** A `margin` for a text placed against `edges`: at least `min` (a percent of the short side) and never inside the safe-area limits. One value for edges of one axis, "x y" (left/right, top/bottom) for both. */
export function safeMargin(W: number, H: number, edges: Edge[], min = 0): string {
  const pct = (es: Edge[]) => `${Math.ceil(Math.max(min, ...es.map((e) => (inset(W, H, e) / Math.min(W, H)) * 100)) * 100) / 100}%`;
  const xs = edges.filter((e) => e === "left" || e === "right"), ys = edges.filter((e) => e === "top" || e === "bottom");
  return xs.length && ys.length ? `${pct(xs)} ${pct(ys)}` : pct(edges);
}

/** The x a text box must end before: the title area's right edge and, with `sides`, the side UI zones. */
export function safeRight(W: number, H: number, sides = true): number {
  const z = safeZones(W, H);
  return Math.min(z.title[0] + z.title[2], ...(sides ? z.ui.filter(([, , , uw]) => uw < W).map(([, ux]) => ux) : []));
}
/** The widest wrap width (px) of a horizontally centred text whose box carries `ring` px: its box ends at safeRight. */
export const safeCentredWidth = (W: number, H: number, ring: number, sides = true) => 2 * (safeRight(W, H, sides) - W / 2) - ring;

/** The scale review draws text at (and measures a box's ring at), so a width worked out here is the one review checks. */
export const reviewScale = (W: number) => Math.min(1, 540 / W);

/** The geometry of a text clip's box at scale k, from its fields (no fonts, so the edit path uses it too): font size, outline, background, shadow, glow.
 *  TextStyle (text.ts) is built from it; colours stay as given. */
export interface TextBox {
  k: number; size: number; strokeW: number; bg?: Dict;
  shadow?: { color?: string; x: number; y: number; blur: number }; glow?: { color?: string; blur: number };
}
/** A layer's drop shadow when a field is left out (`shadow: true` takes them all): the renderer draws it (render.ts), and a text box keeps its room */
export const SHADOW = { color: "#00000099", x: 0, y: 12, blur: 30 };
export function textBox(c: Dict, k: number, baseMin: number): TextBox {
  const size = Number(c.font_size ?? Math.round(0.065 * baseMin)) * k, b: TextBox = { k, size, strokeW: c.stroke ? Number(c.stroke.width ?? 0) * k : 0 };
  b.bg = typeof c.background === "string" ? { color: c.background } : c.background ?? undefined;
  const sh = c.shadow === true ? {} : c.shadow;
  if (sh) b.shadow = { color: sh.color, x: Number(sh.x ?? SHADOW.x) * k, y: Number(sh.y ?? SHADOW.y) * k, blur: Number(sh.blur ?? SHADOW.blur) * k };
  const gl = typeof c.glow === "string" ? { color: c.glow } : c.glow;
  if (gl) b.glow = { color: gl.color, blur: Number(gl.blur ?? 24) * k };
  return b;
}
/** px of background padding around the text */
export const bgPad = (b: TextBox) => (b.bg ? (b.bg.padding !== undefined ? Number(b.bg.padding) * b.k : 0.35 * b.size) : 0);
/** px between the wrapped text and the edge of its canvas: outline, background padding, shadow or glow, highlight pill */
export function textMargin(b: TextBox, highlightBg?: string): number {
  const sh = b.shadow, gl = b.glow;
  const fx = Math.max(sh ? Math.abs(sh.x) + Math.abs(sh.y) + sh.blur * 2 : 0, gl ? gl.blur * 2 : 0);
  return Math.ceil(b.strokeW + 2 + bgPad(b) + fx + (highlightBg ? b.size * 0.25 : 0));
}
/** Project px a text clip's box adds around its wrapped text on a W x H canvas, as review measures it (at reviewScale). */
export function ringPx(c: Dict, W: number, H: number, highlightBg?: string): number {
  const k = reviewScale(W);
  return (2 * textMargin(textBox(c, k, Math.min(W, H)), highlightBg) + 2) / k;
}

/** `max_width` (a percent of the width, rounded down) of a text that starts `left` px from the left edge and whose box carries `ring` px around the wrapped text: its box ends before the title area and the side UI zones. */
export const safeWidth = (W: number, H: number, left: number, ring: number): string => `${Math.floor(((safeRight(W, H) - left - ring) / W) * 1e4) / 100}%`;

/** A text box is over a face when their overlap is at least this share of the smaller box (a small label inside the face counts, and so does a wide
 *  band across its chin). review (text_over_face) and suggest_layout share it. */
export const FACE_COVER = 0.25;
type Rect = readonly [number, number, number, number];
/** px2 two [x, y, w, h] boxes share */
export function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}
/** the share of the face a text box covers when it counts as over it (FACE_COVER), else 0 */
export function overFace(text: Rect, face: Rect): number {
  const i = overlap(text, face);
  return i > 0 && i >= FACE_COVER * Math.min(text[2] * text[3], face[2] * face[3]) ? i / (face[2] * face[3]) : 0;
}
