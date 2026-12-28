// Easing curves: a leaf module (only own.ts), so the page can sample a keyframe curve as the renderer does.
import { own } from "./own.ts";

const backOut = (t: number, s = 1.70158) => { t -= 1; return t * t * ((s + 1) * t + s) + 1; };
function bounceOut(t: number) {
  const n = 7.5625, d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) { t -= 1.5 / d; return n * t * t + 0.75; }
  if (t < 2.5 / d) { t -= 2.25 / d; return n * t * t + 0.9375; }
  t -= 2.625 / d; return n * t * t + 0.984375;
}
const elasticOut = (t: number) => (t === 0 || t === 1 ? t : 2 ** (-10 * t) * Math.sin(((t * 10 - 0.75) * 2 * Math.PI) / 3) + 1);

/** A damped spring that lands on 1: two swings, about 17% over the target at the first peak; scaled so that t = 1 is exactly 1. */
const SPRING_SETTLE = 1 - Math.exp(-7);
const springOut = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : (1 - Math.exp(-7 * t) * Math.cos(4 * Math.PI * t)) / SPRING_SETTLE);

export const EASE: Record<string, (t: number) => number> = {
  linear: (t) => t,
  ease_in: (t) => t ** 3,
  ease_out: (t) => 1 - (1 - t) ** 3,
  ease_in_out: (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
  back_out: backOut, bounce_out: bounceOut, elastic_out: elasticOut, spring_out: springOut,
  hold: (t) => (t < 1 ? 0 : 1),
};
/** A custom curve is a cubic Bezier [x1, y1, x2, y2] from (0, 0) to (1, 1), as CSS cubic-bezier: x1 and x2 are times (0..1, so the curve has one value at every time),
 *  y1 and y2 are progress and may leave 0..1 to overshoot, within BEZIER_Y. */
export type Bezier = [number, number, number, number];
export type Easing = string | Bezier;
export const BEZIER_Y = [-1, 2] as const;
export const EASING_SPELLING = `a name (${Object.keys(EASE).join(", ")}) or a cubic Bezier [x1, y1, x2, y2] with x1, x2 in 0..1 and y1, y2 in ${BEZIER_Y[0]}..${BEZIER_Y[1]}`;

/** why `v` is no easing (a message naming the fault), or null */
export function easingIssue(v: unknown): string | null {
  if (typeof v === "string") return own(EASE, v) ? null : `unknown easing '${v}'`;
  if (!Array.isArray(v) || v.length !== 4 || !v.every((n) => typeof n === "number" && Number.isFinite(n))) return `easing ${JSON.stringify(v)} is neither a name nor four numbers [x1, y1, x2, y2]`;
  const [x1, y1, x2, y2] = v, [lo, hi] = BEZIER_Y;
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return `easing [${v}]: x1 and x2 of [x1, y1, x2, y2] must be 0..1`;
  if (y1 < lo || y1 > hi || y2 < lo || y2 > hi) return `easing [${v}]: y1 and y2 of [x1, y1, x2, y2] must be ${lo}..${hi}`;
  return null;
}

/** one coordinate of the Bezier at parameter s, for its two inner control values */
const bez = (p1: number, p2: number, s: number) => (((1 + 3 * p1 - 3 * p2) * s + (3 * p2 - 6 * p1)) * s + 3 * p1) * s;
function bezier([x1, y1, x2, y2]: Bezier, x: number) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // the s with x(s) = x: x(s) never falls, so Newton's step is kept inside the bracket and halves it where the slope is too flat to use
  let lo = 0, hi = 1, s = x;
  for (let i = 0; i < 64; i++) {
    const d = bez(x1, x2, s) - x;
    if (Math.abs(d) < 1e-15) break;
    if (d > 0) hi = s; else lo = s;
    const next = s - d / ((3 * (1 + 3 * x1 - 3 * x2) * s + 2 * (3 * x2 - 6 * x1)) * s + 3 * x1);
    s = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  return bez(y1, y2, s);
}

export function ease(e: Easing | undefined, t: number): number {
  const x = Math.min(1, Math.max(0, t));
  if (Array.isArray(e)) return easingIssue(e) ? x : bezier(e, x); // a hand-edited curve validate refuses moves linearly, as an unknown name does
  return (own(EASE, e || "linear") ?? EASE.linear)(x);
}

const ranges = new Map<string, [number, number]>();
/** the lowest and highest progress the curve reaches (0 and 1 unless it overshoots) */
export function easeRange(e: Easing): [number, number] {
  const key = String(e);
  let r = ranges.get(key);
  if (!r) {
    const at: number[] = [0, 1];
    if (Array.isArray(e)) { // y(s) is a cubic: its turning points are the roots of its derivative
      const [, y1, , y2] = e, a = 3 * (1 + 3 * y1 - 3 * y2), b = 2 * (3 * y2 - 6 * y1), c = 3 * y1, d = Math.sqrt(b * b - 4 * a * c);
      for (const s of Math.abs(a) < 1e-12 ? [-c / b] : [(-b + d) / (2 * a), (-b - d) / (2 * a)]) if (s > 0 && s < 1) at.push(bez(y1, y2, s));
    } else for (let j = 0; j <= 20000; j++) at.push(ease(e, j / 20000));
    r = at.reduce<[number, number]>(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [0, 1]);
    ranges.set(key, r);
  }
  return r;
}
