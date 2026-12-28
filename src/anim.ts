// Easing, keyframes and animation presets (enter/exit, transitions, motion).
import type { Clip, EnterExit, Motion, Transition } from "./schema.ts";
import { normAnim, parseTime } from "./parse.ts";
import { own } from "./own.ts";
import { type Easing, ease } from "./ease.ts";
import { kfPoint } from "./time-parse.ts";

type KF = [number, number, Easing | undefined];
const kfCache = new WeakMap<object, KF[]>();
export function parseKfs(kfs: any[]): KF[] {
  let pts = kfCache.get(kfs);
  if (!pts) {
    pts = kfs.map((k) => kfPoint(k, parseTime))
      .sort((a, b) => a[0] - b[0]);
    kfCache.set(kfs, pts);
  }
  return pts;
}

export function kfValue(kfs: any[], t: number): number {
  const pts = parseKfs(kfs);
  if (t <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [t0, v0] = pts[i - 1], [t1, v1, e] = pts[i];
    if (t <= t1) return t1 - t0 <= 1e-9 ? v1 : v0 + (v1 - v0) * ease(e || "linear", (t - t0) / (t1 - t0));
  }
  return pts[pts.length - 1][1];
}

/** Integral of a keyframed speed curve from 0..t (source seconds consumed), numerically. */
export function speedIntegral(kfs: any[], t: number, step = 1 / 240): number {
  let acc = 0;
  for (let x = 0; x < t; x += step) acc += kfValue(kfs, Math.min(t, x + step / 2)) * Math.min(step, t - x);
  return acc;
}

/** speedIntegral(kfs, t) for many t at once, in any order: each step is integrated once, as far as the latest t asked for, then a query is O(1) (the picture and the sound of a ramped clip sample it at every frame). */
export function speedSampler(kfs: any[], step = 1 / 240): (t: number) => number {
  const cum = [0]; // cum[k]: the integral from 0 to k * step
  return (t) => {
    if (!(t > 0)) return 0;
    const k = Math.floor(t / step + 1e-9), x = k * step;
    while (cum.length <= k) cum.push(cum[cum.length - 1] + kfValue(kfs, (cum.length - 0.5) * step) * step);
    return cum[k] + (t > x ? kfValue(kfs, Math.min(t, x + step / 2)) * (t - x) : 0);
  };
}

/** The `reveal` field of a text clip: its units (graphemes or words) appear one after another, each rising into place. */
export interface RevealSpec { unit?: "grapheme" | "word"; stagger?: number; duration?: number; ease?: Easing; rise?: number }
export const REVEAL_DEFAULTS = { unit: "grapheme", stagger: 0.05, duration: 0.45, ease: "spring_out", rise: 24 } as const;
/** How far each of n units has come at clip time t: opacity a (0..1) and a lift dy (px, 0 once it has landed). Both are rounded (a to 1/64, dy to 1/4 px) so the picture is a function of t and the drawn canvas can be cached by them. */
export function revealStates(spec: RevealSpec, t: number, n: number): { a: number; dy: number }[] {
  const s = { ...REVEAL_DEFAULTS, ...spec };
  return Array.from({ length: n }, (_, i) => {
    const p = ease(s.ease, (t - i * s.stagger) / s.duration);
    return { a: Math.round(Math.min(1, Math.max(0, p * 2)) * 64) / 64, dy: Math.round((1 - p) * s.rise * 4) / 4 + 0 };
  });
}

export class Mods {
  opacity = 1; dx = 0; dy = 0; scale = 1; sx = 1; sy = 1; rotation = 0; blur = 0;
  masks: any[] = [];
  chars: number | null = null; words: number | null = null;
  fx: { type: string; p: number }[] = []; // transient transition effects (glitch, zoom_blur)
  cut?: "from" | "to"; // only this side shows under the incoming transition
}

const DEFAULT_EASE: Record<string, string> = { pop: "back_out", drop: "bounce_out", bounce: "elastic_out", typewriter: "linear", words: "linear" };

function applyAnim(kind: EnterExit, p: number, m: Mods, W: number, H: number) {
  const q = 1 - p, mn = Math.min(W, H);
  switch (kind) {
    case "fade": m.opacity *= p; break;
    case "slide_up": m.dy += q * 0.08 * H; m.opacity *= Math.min(1, p * 1.5); break;
    case "slide_down": m.dy -= q * 0.08 * H; m.opacity *= Math.min(1, p * 1.5); break;
    case "slide_left": m.dx += q * 0.1 * W; m.opacity *= Math.min(1, p * 1.5); break;
    case "slide_right": m.dx -= q * 0.1 * W; m.opacity *= Math.min(1, p * 1.5); break;
    case "pop": m.scale *= Math.max(0, 0.3 + 0.7 * p); m.opacity *= Math.min(1, Math.max(0, p) * 3); break;
    case "bounce": m.scale *= Math.max(0, p); break;
    case "zoom_in": m.scale *= 1.3 - 0.3 * p; m.opacity *= p; break;
    case "zoom_out": m.scale *= 0.7 + 0.3 * p; m.opacity *= p; break;
    case "blur": m.blur += q * 0.03 * mn; m.opacity *= p; break;
    case "drop": m.dy -= q * 0.3 * H; m.opacity *= Math.min(1, p * 4); break;
    case "spin": m.rotation -= q * 120; m.scale *= 0.5 + 0.5 * p; m.opacity *= p; break;
    case "flip": m.sx *= Math.max(0.001, Math.abs(Math.cos((q * Math.PI) / 2))); m.opacity *= Math.min(1, p * 2); break;
    case "typewriter": m.chars = p; break;
    case "words": m.words = p; break;
    case "wipe_left": case "wipe_right": case "wipe_up": case "wipe_down": m.masks.push({ kind: "wipe", dir: kind.slice(5), p }); break;
    default: kind satisfies never; // validate refuses other names
  }
}

/** An enter or exit animation's length when its spec names none, seconds (a transition's is pair.ts TRANSITION_SECONDS). */
export const ENTER_EXIT_SECONDS = 0.5;
/** The enter or exit animation of `c`, its length defaulted, or null. */
export const enterExitOf = (c: Clip, key: "enter" | "exit") => normAnim(c[key], ENTER_EXIT_SECONDS);

export function animationDuration(c: Clip, key: "enter" | "exit", D: number, spec = enterExitOf(c, key)) {
  if (!spec) return 0;
  const auto = (spec.type === "typewriter" || spec.type === "words") && !(typeof c[key] === "object" && "duration" in c[key]);
  return Math.max(1e-3, Math.min(auto ? Math.min(1.5, D * 0.6) : spec.duration, D));
}

export function enterExit(c: Clip, tl: number, D: number, m: Mods, W: number, H: number) {
  for (const key of ["enter", "exit"] as const) {
    const spec = enterExitOf(c, key);
    if (!spec) continue;
    const kind = spec.type as EnterExit;
    const d = animationDuration(c, key, D, spec);
    const e = spec.ease || own(DEFAULT_EASE, kind) || "ease_out";
    if (key === "enter" && tl < d) applyAnim(kind, ease(e, tl / d), m, W, H);
    else if (key === "exit" && tl > D - d) applyAnim(kind, ease(["back_out", "bounce_out", "elastic_out"].includes(e as string) ? "ease_in_out" : e, (D - tl) / d), m, W, H);
  }
}

export const OPACITY_EPS = 0.001;
export const transitionProgress = (curve: Easing | undefined, elapsed: number, duration: number) => ease(curve || "ease_in_out", elapsed / duration);

/** Modify incoming B and outgoing A at eased progress p. */
export function transitionMods(kind: Transition, p: number, mB: Mods, mA: Mods | null, W: number, H: number): [[number, number, number], number] | null {
  const q = 1 - p, mn = Math.min(W, H);
  switch (kind) {
    case "crossfade": mB.opacity *= p; break;
    case "dip_black": case "dip_white": case "flash": case "glitch": {
      mB.cut = p < 0.5 ? "from" : "to";
      const hidden = mB.cut === "from" ? mB : mA, shown = mB.cut === "from" ? mA : mB;
      if (hidden) hidden.opacity = 0;
      const distance = Math.abs(2 * p - 1);
      if (kind === "glitch") { shown?.fx.push({ type: "glitch", p: 1 - distance }); break; }
      if (kind === "flash") return [[255, 255, 255], Math.max(0, 1 - distance * 1.6)];
      return [kind === "dip_black" ? [0, 0, 0] : [255, 255, 255], 1 - distance];
    }
    case "slide_left": case "slide_right": case "slide_up": case "slide_down":
    case "push_left": case "push_right": case "push_up": case "push_down": {
      const d = kind.split("_")[1];
      const [vx, vy] = ({ left: [W, 0], right: [-W, 0], up: [0, H], down: [0, -H] } as Record<string, number[]>)[d];
      mB.dx += q * vx; mB.dy += q * vy;
      if (kind.startsWith("push_") && mA) { mA.dx -= p * vx; mA.dy -= p * vy; }
      break;
    }
    case "wipe_left": case "wipe_right": case "wipe_up": case "wipe_down": mB.masks.push({ kind: "wipe", dir: kind.slice(5), p }); break;
    case "zoom": mB.scale *= 1.25 - 0.25 * p; mB.opacity *= p; if (mA) mA.scale *= 1 + 0.15 * p; break;
    case "circle": mB.masks.push({ kind: "circle", p }); break;
    case "blur": mB.blur += q * 0.04 * mn; mB.opacity *= p; if (mA) mA.blur += p * 0.04 * mn; break;
    case "spin": mB.rotation += q * 180; mB.scale *= 0.3 + 0.7 * p; mB.opacity *= Math.min(1, p * 2); if (mA) { mA.rotation -= p * 180; mA.scale *= 1 - 0.7 * p; } break;
    case "zoom_blur":
      mB.opacity *= p; mB.fx.push({ type: "zoom_blur", p: q }); mB.scale *= 1 + 0.2 * q;
      if (mA) { mA.fx.push({ type: "zoom_blur", p }); mA.scale *= 1 + 0.2 * p; }
      break;
    default: kind satisfies never; // validate refuses other names
  }
  return null;
}

export function motionMods(c: Clip, tl: number, D: number, m: Mods, W: number, H: number) {
  let spec: any = c.motion;
  if (!spec) return;
  if (typeof spec === "string") spec = { type: spec };
  const kind = spec.type as Motion, a = Number(spec.amount ?? 1);
  const u = D > 0 ? Math.min(1, Math.max(0, tl / D)) : 0;
  const ue = ease("ease_in_out", u);
  switch (kind) {
    case "ken_burns": m.scale *= 1 + 0.12 * a * ue; break;
    case "ken_burns_out": m.scale *= 1 + 0.12 * a * (1 - ue); break;
    case "zoom_slow": m.scale *= 1 + 0.05 * a * u; break;
    case "pan_left": case "pan_right": case "pan_up": case "pan_down": {
      m.scale *= 1 + 0.12 * a;
      const off = 0.05 * a * (1 - 2 * ue);
      if (kind === "pan_left") m.dx += off * W; else if (kind === "pan_right") m.dx -= off * W;
      else if (kind === "pan_up") m.dy += off * H; else m.dy -= off * H;
      break;
    }
    case "pulse": m.scale *= 1 + 0.04 * a * (0.5 - 0.5 * Math.cos(2 * Math.PI * Number(spec.freq ?? 1) * tl)); break;
    case "float": m.dy += 0.012 * H * a * Math.sin(2 * Math.PI * Number(spec.freq ?? 0.4) * tl); break;
    case "sway": m.rotation += 3 * a * Math.sin(2 * Math.PI * Number(spec.freq ?? 0.5) * tl); break;
    case "shake": {
      const amp = 0.008 * Math.min(W, H) * a;
      m.dx += amp * (Math.sin(tl * 37.1) + 0.6 * Math.sin(tl * 71.3 + 1.3));
      m.dy += amp * (Math.sin(tl * 43.7 + 0.7) + 0.6 * Math.sin(tl * 59.9 + 2.1));
      m.rotation += 0.4 * a * Math.sin(tl * 29.3);
      break;
    }
    default: kind satisfies never; // validate refuses other names
  }
}
