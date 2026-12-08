import type { Rect } from "../zoom-keys.ts";

export type Point = [number, number];
export type Grip = readonly [number, number];
export const MIN_RECT = 0.01;
export const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));

export function dragRect(rect: Rect, start: Point, end: Point, mode: "draw" | "move" | Grip): Rect {
  const [x, y, w, h] = rect;
  const dx = end[0] - start[0], dy = end[1] - start[1];
  if (mode === "draw") {
    if (Math.abs(dx) < MIN_RECT || Math.abs(dy) < MIN_RECT) return rect;
    return [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.abs(dx), Math.abs(dy)];
  }
  if (mode === "move") return [clamp(x + dx, 0, 1 - w), clamp(y + dy, 0, 1 - h), w, h];
  const [gx, gy] = mode;
  const l = gx < 0 ? clamp(x + dx, 0, x + w - Math.min(MIN_RECT, w)) : x;
  const t = gy < 0 ? clamp(y + dy, 0, y + h - Math.min(MIN_RECT, h)) : y;
  const r = gx > 0 ? clamp(x + w + dx, x + Math.min(MIN_RECT, w)) : x + w;
  const b = gy > 0 ? clamp(y + h + dy, y + Math.min(MIN_RECT, h)) : y + h;
  return [l, t, r - l, b - t];
}
