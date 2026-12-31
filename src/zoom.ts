// Zoom inside a clip's box (keyframes.zoom with focus_x / focus_y): the list of zooms those keys hold, and the op add_zoom that writes them.
// The renderer draws the part of the covered picture that is 1/zoom of the view, around the focus. It interpolates that part's size, not the zoom, so
// a point of the picture moves in a straight line while zooming: nothing drifts, and two zooms chain into one move.
import { type Clip, clipDur, clipStart, EditError, findClip, parseTime, resolve, round6, type Timeline } from "./model.ts";
import type { OpHelpers } from "./ops.ts";
import { parseLen } from "./schema.ts";

export const ZOOM_MAX = 8;
/** add_zoom's largest magnification: beyond it a screen recording's text is mush */
const PART_MAX = 4;
export const RAMP = 0.6;
/** holds whose moves would leave less than this at rest go from one to the next without zooming out in between */
const CHAIN = 1;
const MOVE_MIN = 0.2, HOLD_MIN = 0.2;
const EASE = [0.65, 0, 0.35, 1];
export const ZOOM_PROPS = ["zoom", "focus_x", "focus_y"] as const;

export interface State { zoom: number; fx: number; fy: number }
/** Held from a to b (clip-local seconds). It is reached by a move of rin seconds; rout is the move back to rest, null where the next zoom is moved to instead. */
export interface Hold extends State { a: number; b: number; rin: number; rout: number | null }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The fractions of the clip's picture (after crop) its box shows at zoom 1: fit cover cuts one axis. */
export function visible(tl: Timeline, c: Clip): [number, number] {
  const a = tl.assets[c.asset], crop = c.crop ?? {}, W = tl.settings.width, H = tl.settings.height;
  const cw = a.width! * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), ch = a.height! * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0));
  const bw = c.size ? parseLen(c.size[0], W) : W, bh = c.size ? parseLen(c.size[1], H) : H, s = Math.max(bw / cw, bh / ch);
  return [Math.min(1, bw / (cw * s)), Math.min(1, bh / (ch * s))];
}

/** what the clip shows outside every zoom */
export function restState(tl: Timeline, c: Clip): State {
  const [ax, ay] = visible(tl, c), f = c.focus ?? [0.5, 0.5];
  return { zoom: 1, fx: +clamp(Number(f[0]), ax / 2, 1 - ax / 2).toFixed(5), fy: +clamp(Number(f[1]), ay / 2, 1 - ay / 2).toFixed(5) };
}

/** the view's state that shows `region` ([x, y, w, h], fractions of the picture) in full and as large as it can */
export function stateFor(tl: Timeline, c: Clip, [x, y, w, h]: number[], max = PART_MAX): State {
  const [ax, ay] = visible(tl, c), zoom = +clamp(Math.min(ax / w, ay / h), 1, max).toFixed(4);
  return { zoom, fx: +clamp(x + w / 2, ax / (2 * zoom), 1 - ax / (2 * zoom)).toFixed(5), fy: +clamp(y + h / 2, ay / (2 * zoom), 1 - ay / (2 * zoom)).toFixed(5) };
}

/** the part of the picture ([x, y, w, h], fractions) a state shows */
export function shown(tl: Timeline, c: Clip, s: State): [number, number, number, number] {
  const [ax, ay] = visible(tl, c), w = ax / s.zoom, h = ay / s.zoom;
  return [clamp(s.fx - w / 2, 0, 1 - w), clamp(s.fy - h / 2, 0, 1 - h), w, h];
}

export const same = (a: State, b: State) => Math.abs(a.zoom - b.zoom) < 2e-3 && Math.abs(a.fx - b.fx) < 2e-4 && Math.abs(a.fy - b.fy) < 2e-4;

type Point = State & { t: number };

function points(holds: Hold[], rest: State): Point[] {
  const out: Point[] = [];
  holds.forEach((h, i) => {
    const s = { zoom: h.zoom, fx: h.fx, fy: h.fy };
    if (i === 0 || holds[i - 1].rout !== null) out.push({ ...rest, t: round6(h.a - h.rin) });
    out.push({ ...s, t: round6(h.a) }, { ...s, t: round6(h.b) });
    if (h.rout !== null) out.push({ ...rest, t: round6(h.b + h.rout) });
  });
  return out;
}

const clear = (id: string) => `to start over, set_keyframes id=${id} prop=zoom keyframes=null, then the same for focus_x and focus_y`;

/** The zooms a clip's keyframes hold. Keys made or changed by hand, or by auto_reframe, are refused rather than rewritten. */
export function zoomsOf(tl: Timeline, c: Clip): Hold[] {
  const kf = c.keyframes ?? {};
  if (!ZOOM_PROPS.some((p) => kf[p])) return [];
  const refuse = (why: string): never => { throw new EditError(`'${c.id}' has ${why}`, "zoom_conflict", clear(c.id)); };
  if (!ZOOM_PROPS.every((p) => Array.isArray(kf[p]))) refuse(`${ZOOM_PROPS.filter((p) => kf[p]).join(" and ")} keyframes that add_zoom did not make`);
  const lists = ZOOM_PROPS.map((p) => (kf[p] as any[]).map((k) => (Array.isArray(k) ? [parseTime(k[0]), Number(k[1])] : [parseTime(k.t ?? 0), Number(k.v ?? k.value)])));
  const [z, x, y] = lists, byHand = "zoom keyframes that were changed by hand";
  if (x.length !== z.length || y.length !== z.length) refuse(byHand);
  const got: Point[] = z.map(([t, zoom], i) => {
    if (Math.abs(x[i][0] - t) > 1e-4 || Math.abs(y[i][0] - t) > 1e-4) refuse(byHand);
    return { t, zoom, fx: x[i][1], fy: y[i][1] };
  });
  const rest = restState(tl, c), holds: Hold[] = [];
  let i = 0, out: number | null = 0; // where the move into the next hold starts
  while (i < got.length) {
    const chained: boolean = holds.length > 0 && holds[holds.length - 1].rout === null;
    if (!chained) { if (!same(got[i], rest)) refuse(byHand); out = got[i].t; i++; }
    const p = got[i], q = got[i + 1];
    if (!p || !q || !same(p, q) || same(p, rest)) refuse(byHand);
    const next = got[i + 2], back = !!next && same(next, rest);
    holds.push({ zoom: p.zoom, fx: p.fx, fy: p.fy, a: p.t, b: q.t, rin: round6(p.t - (chained ? holds[holds.length - 1].b : out!)), rout: back ? round6(next.t - q.t) : null });
    i += back ? 3 : 2;
  }
  const made = points(holds, rest);
  if (holds.at(-1)?.rout === null || made.length !== got.length || made.some((m, j) => Math.abs(m.t - got[j].t) > 1e-4 || !same(m, got[j]))) refuse(byHand);
  return holds;
}

function write(c: Clip, holds: Hold[], rest: State) {
  const pts = points(holds, rest), kf = (c.keyframes ??= {});
  kf.zoom = pts.map((p) => [p.t, p.zoom, EASE]);
  kf.focus_x = pts.map((p) => [p.t, p.fx, EASE]);
  kf.focus_y = pts.map((p) => [p.t, p.fy, EASE]);
}

/** `holds` with a zoom from clip-local start to end added; chained to a neighbour that is close. */
export function insert(holds: Hold[], s: State, start: number, end: number, ramp: number): Hold[] {
  const out = holds.map((h) => ({ ...h })), n: Hold = { ...s, a: round6(start + ramp), b: round6(end - ramp), rin: ramp, rout: ramp };
  const at = out.findIndex((h) => h.a > n.a), i = at < 0 ? out.length : at, prev = out[i - 1], next = out[i];
  const clash = prev && n.a < prev.b + MOVE_MIN - 1e-6 ? prev : next && n.b > next.a - MOVE_MIN + 1e-6 ? next : null;
  if (clash) throw new EditError(`a zoom is already there (held ${+clash.a.toFixed(2)}..${+clash.b.toFixed(2)} s of the clip)`, "zoom_conflict", `leave ${MOVE_MIN} s between the holds; undo, or ${clear("<the clip>")}`);
  if (prev && n.a - prev.b < (prev.rout ?? 0) + ramp + CHAIN) {
    prev.b = round6(Math.max(prev.b, n.a - ramp));
    prev.rout = null;
    n.rin = round6(n.a - prev.b);
  }
  if (next && next.a - n.b < ramp + next.rin + CHAIN) {
    n.b = round6(Math.max(n.b, next.a - ramp));
    n.rout = null;
    next.rin = round6(next.a - n.b);
  }
  out.splice(i, 0, n);
  return out;
}

/** [x, y, w, h] in px of the clip's picture (after its crop) or "%", as fractions of it */
function fractions(tl: Timeline, c: Clip, region: unknown): number[] {
  const bad = (m: string): never => { throw new EditError(m, "bad_value", 'region: [x, y, w, h] of the picture, e.g. ["10%","20%","40%","40%"]'); };
  if (!Array.isArray(region) || region.length !== 4) return bad("region must be [x, y, w, h]");
  const a = tl.assets[c.asset], crop = c.crop ?? {};
  const W = a.width! * (1 - Number(crop.left ?? 0) - Number(crop.right ?? 0)), H = a.height! * (1 - Number(crop.top ?? 0) - Number(crop.bottom ?? 0));
  const [x, y, w, h] = region.map((v, i) => parseLen(v, i % 2 ? H : W) / (i % 2 ? H : W));
  if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 + 1e-6 && y + h <= 1 + 1e-6)) return bad(`region ${JSON.stringify(region)} is not inside the ${Math.round(W)}x${Math.round(H)} picture of '${c.id}'`);
  return [x, y, w, h];
}

/** why this clip cannot be zoomed, or nothing */
export function zoomTarget(c: Clip) {
  if (c.type !== "video" && c.type !== "image") throw new EditError(`add_zoom needs a video or image clip; '${c.id}' is ${c.type}`, "bad_type", c.type === "compound" ? `expand_compound id=${c.id}, then zoom a clip inside it` : "pick a video or image clip");
  if ((c.fit ?? "cover") !== "cover") throw new EditError(`'${c.id}' has fit '${c.fit}'; a zoom needs fit 'cover'`, "unsupported", `update_clip id=${c.id} set={fit:'cover'} first`);
  if (c.pending?.auto_reframe) throw new EditError(`'${c.id}' waits for auto_reframe, which writes its focus`, "zoom_conflict", "run prepare first, or remove the request");
}

export function registerZoomOps(h: OpHelpers) {
  h.op("add_zoom", "Zoom into a part of a video or image clip's picture and back (screen recordings: a click, typing, a menu): moves in, holds, moves out, inside the clip's box. " +
    "Writes keyframes.zoom, focus_x and focus_y. Zooms close together go from one to the next without zooming out. Refused (zoom_conflict) on top of another zoom, and on focus or zoom keyframes made by hand or by auto_reframe. suggest_zooms proposes them for a screen recording.",
    { id: "video or image clip (fit cover)", region: "[x,y,w,h] to show, of the clip's picture after crop, px or \"%\"; shown in full, at most 4x", start: "timeline time the move in begins", end: "timeline time it is back", ramp: `seconds of each move (${RAMP})` }, (_p, tl, a) => {
      resolve(tl);
      const [tr, , c] = findClip(tl, a.id);
      if (tr.locked) throw new EditError(`track '${tr.id}' is locked`, "locked", "unlock it with update_track first");
      zoomTarget(c);
      for (const k of ["region", "start", "end"]) if ((a as Record<string, unknown>)[k] === undefined) throw new EditError(`add_zoom needs ${k}`, "missing_arg", "e.g. {op:'add_zoom', id:'vid1', region:['10%','20%','40%','40%'], start:3, end:7}");
      const ramp = a.ramp === undefined ? RAMP : parseTime(a.ramp, "ramp"), cs = clipStart(c), d = clipDur(c);
      if (!(ramp >= 0.1 && ramp <= 3)) throw new EditError("ramp must be 0.1..3 s", "bad_value");
      const start = round6(parseTime(a.start, "start") - cs), end = round6(parseTime(a.end, "end") - cs);
      if (!(start >= -1e-3 && end <= d + 1e-3 && end - start >= 2 * ramp + HOLD_MIN - 1e-6))
        throw new EditError(`add_zoom needs start < end inside '${c.id}' (${round6(cs)}..${round6(cs + d)} s), at least ${round6(2 * ramp + HOLD_MIN)} s apart`, "bad_value", "widen start..end, or give a shorter ramp");
      const region = fractions(tl, c, a.region), rest = restState(tl, c), s = stateFor(tl, c, region), [, , w, h] = shown(tl, c, s), [ax, ay] = visible(tl, c);
      if (region[2] > w + 1e-4 || region[3] > h + 1e-4)
        throw new EditError(`the region is larger than what '${c.id}' can show: at most ${Math.floor(ax * 100)}% of the width and ${Math.floor(ay * 100)}% of the height`, "bad_value", "give a smaller region, or zoom in parts");
      if (same(s, rest)) throw new EditError("that region is what the clip already shows", "bad_value", "give a smaller region");
      write(c, insert(zoomsOf(tl, c), s, Math.max(0, start), Math.min(d, end), ramp), rest);
      return { id: c.id, zoom: s.zoom, shows: shown(tl, c, s).map((v) => `${+(v * 100).toFixed(2)}%`), keyframes: c.keyframes };
    });
}
