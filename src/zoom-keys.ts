import { ease } from "./ease.ts";
import { kfPoint, timeValue } from "./time-parse.ts";

export type Rect = [number, number, number, number];
export type Region = { start: number; end: number; rect: Rect; score: number };
export type Camera = [scale: number, x: number, y: number];
export type ZoomMove = { at: number; duration: number; hold: number; rect: Rect };
export const CAMERA_PROPS = ["scale", "focus_x", "focus_y"] as const;
export const hasZoom = (keys?: any[]) => !!keys?.some((key) => key?.zoom_rect);
const movesCache = new WeakMap<any[], ZoomMove[]>();

export function zoomMoves(keys?: any[]): ZoomMove[] {
  if (!keys) return [];
  const cached = movesCache.get(keys);
  if (cached) return cached;
  const pts = hasZoom(keys) ? keys.map((key) => ({ key, t: kfPoint(key, timeValue)[0] })).sort((a, b) => a.t - b.t) : [];
  const moves = pts.flatMap(({ key, t }, i) => i && key.zoom_rect ? [{
    at: pts[i - 1].t, duration: t - pts[i - 1].t,
    hold: pts[i + 1]?.key?.zoom_hold ? pts[i + 1].t - t : 0, rect: key.zoom_rect,
  }] : []);
  movesCache.set(keys, moves);
  return moves;
}

// Interpolate the lens in log space, and the centre by the corresponding change in window size.
export function blendCamera(a: Camera, b: Camera, u: number): Camera {
  const p = ease("smootherstep", u);
  const delta = Math.log(b[0]) - Math.log(a[0]);
  const scale = a[0] * Math.exp(delta * p);
  const w = Math.abs(delta) < 1e-8 ? p : Math.expm1(-delta * p) / Math.expm1(-delta);
  return [scale, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w];
}
