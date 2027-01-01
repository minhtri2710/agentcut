// Motion blur of what the edit moves: a clip's picture is drawn once, then averaged with moved copies of itself, each pass doubling the number
// of instants in the average (n instants of the shutter for log2(n) passes). Footage is never decoded again, so movement inside it is not blurred.
import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { animationDuration, enterExitOf, parseKfs } from "./anim.ts";
import type { Clip } from "./schema.ts";

/** The shutter is open for half a frame (180 degrees), centred on the frame's time. */
export const SHUTTER_FRAMES = 0.5;
/** A movement shorter than this within the shutter (output px) is drawn sharp. */
const STILL_PX = 2;
/** Output px between two instants of a movement, and the most instants: a faster movement spreads them further apart. */
const SPACING_PX = 2, MOST = 32;

/** How many instants to average for a movement of `travel` output px: 1 (sharp) or a power of two. */
export const instants = (travel: number) => (travel < STILL_PX ? 1 : Math.min(MOST, 2 ** Math.ceil(Math.log2(Math.ceil(travel / SPACING_PX) + 1))));

const PLACED = ["x", "y", "scale", "scale_x", "scale_y", "rotation", "focus_x", "focus_y", "zoom", "corners"];

/** A clip-local time where a picture jumps: it shows the new place from `at` on, or (`after`: two keyframes at one time) only past it. */
export interface Jump { at: number; after: boolean }

/** The times where the clip's picture jumps instead of moving: a hold keyframe, two keyframes at one time, an animation on the hold curve. */
export function jumps(c: Clip, dur: number): Jump[] {
  const out: Jump[] = [];
  for (const prop of PLACED) {
    if (!c.keyframes?.[prop]) continue;
    const pts = parseKfs(c.keyframes[prop]);
    for (let i = 1; i < pts.length; i++) {
      if (pts[i][0] - pts[i - 1][0] <= 1e-9) out.push({ at: pts[i][0], after: true });
      else if (pts[i][2] === "hold") out.push({ at: pts[i][0], after: false });
    }
  }
  for (const key of ["enter", "exit"] as const) {
    const spec = enterExitOf(c, key);
    if (spec?.ease !== "hold") continue;
    const d = animationDuration(c, key, dur, spec);
    out.push(key === "enter" ? { at: d, after: false } : { at: dur - d, after: true });
  }
  return out;
}

/** The part of the shutter around clip-local time t that shows one continuous movement: inside [from, to] and on t's side of every jump. */
export function shutterSpan(t: number, shutter: number, from: number, to: number, breaks: Jump[]): [number, number] {
  let a = Math.max(from, t - shutter / 2), b = Math.min(to - 1e-6, t + shutter / 2);
  for (const { at, after } of breaks) {
    if (after ? t > at : t >= at) a = Math.max(a, after ? at + 1e-6 : at);
    else b = Math.min(b, after ? at : at - 1e-6);
  }
  return [a, b];
}

/** canvas px <- layer px, as [a, b, c, d, e, f] of a 2D context's transform */
export type Matrix = [number, number, number, number, number, number];
export const placing = (sx: number, sy: number, cx: number, cy: number, degrees: number): Matrix => {
  const r = (degrees * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r);
  return [cos * sx, sin * sx, -sin * sy, cos * sy, cx, cy];
};
export const area = (m: Matrix) => Math.abs(m[0] * m[3] - m[1] * m[2]);
export const moved = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
/** the canvas movement that takes what `from` draws to where `to` draws it */
export function movementBetween(from: Matrix, to: Matrix): Matrix {
  const det = from[0] * from[3] - from[1] * from[2];
  const a = from[3] / det, b = -from[1] / det, c = -from[2] / det, d = from[0] / det;
  const e = -(a * from[4] + c * from[5]), f = -(b * from[4] + d * from[5]);
  return [to[0] * a + to[2] * b, to[1] * a + to[3] * b, to[0] * c + to[2] * d, to[1] * c + to[3] * d, to[0] * e + to[2] * f + to[4], to[1] * e + to[3] * f + to[5]];
}

/** The instants in an order the passes can fit, given where a point of the picture is at each: along a path that turns back, steps in time cancel
 *  each other, so those instants are taken by their place along the path. The average over them does not depend on their order. */
export function inOrder<T>(items: T[], point: (item: T) => [number, number]): T[] {
  const p = items.map(point), step = (i: number) => [p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]];
  let turns = false, last = [0, 0];
  for (let i = 0; i + 1 < p.length && !turns; i++) {
    const [x, y] = step(i);
    if (Math.hypot(x, y) < 1e-6) continue; // the two sides of a peak sit at one place
    turns = x * last[0] + y * last[1] < 0;
    last = [x, y];
  }
  if (!turns) return items;
  const from = (q: [number, number], o: [number, number]) => Math.hypot(q[0] - o[0], q[1] - o[1]);
  const farthest = (o: [number, number]) => p.reduce((best, q) => (from(q, o) > from(best, o) ? q : best), o);
  const u = farthest(p[0]), v = farthest(u), along = (i: number) => p[i][0] * (v[0] - u[0]) + p[i][1] * (v[1] - u[1]);
  return items.map((item, i) => ({ item, at: along(i) })).sort((a, b) => a.at - b.at).map((x) => x.item);
}

/** The movement of each pass of average() over the instants drawn at `at` (a power of two of them): the k-th pass stands for going 2^k instants further,
 *  so it is the mean of those movements. Exact for a steady slide, turn or growth; a curving path is fitted. */
export function passes(at: Matrix[]): Matrix[] {
  const out: Matrix[] = [];
  for (let step = 1; step < at.length; step *= 2) {
    const sum: Matrix = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < at.length; i++) if (!(i & step)) movementBetween(at[i], at[i + step]).forEach((v, j) => (sum[j] += v));
    out.push(sum.map((v) => v / (at.length / 2)) as Matrix);
  }
  return out;
}

/** Average the w x h picture in `from` with itself moved by each of `steps` (canvas movements, the k-th by 2^k instants), its origin at canvas (x0, y0).
 *  `spare` is a second canvas at least as large; returns the canvas that holds the result. Both are premultiplied, so transparency averages right.
 *  The passes take the nearest pixel: smoothing them costs several times more, to place an edge at most a pixel differently. */
export function average(from: Canvas, spare: Canvas, w: number, h: number, x0: number, y0: number, steps: Matrix[]): Canvas {
  let src = from, dst = spare;
  for (const [a, b, c, d, e, f] of steps) {
    const x: SKRSContext2D = dst.getContext("2d");
    x.save();
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, dst.width, dst.height);
    x.beginPath(); x.rect(0, 0, w, h); x.clip();
    x.imageSmoothingEnabled = false;
    x.globalAlpha = 0.5;
    x.drawImage(src, 0, 0, w, h, 0, 0, w, h);
    x.globalCompositeOperation = "lighter";
    x.setTransform(a, b, c, d, e + a * x0 + c * y0 - x0, f + b * x0 + d * y0 - y0);
    x.drawImage(src, 0, 0, w, h, 0, 0, w, h);
    x.restore();
    [src, dst] = [dst, src];
  }
  return src;
}
