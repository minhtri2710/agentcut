import type { Easing } from "./ease.ts";
const TIME_RE = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/;

export function timeValue(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  const s = v.trim().toLowerCase();
  if (s.endsWith("ms")) return parseFloat(s) / 1000;
  if (s.endsWith("s")) return parseFloat(s);
  const m = TIME_RE.exec(s);
  return m ? (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3] : Number(s);
}

// keyframes.corners holds four points a key: only pin.ts reads them; every other reader of a key list moves them by time and writes them back as they are
const kfValueOf = (v: unknown) => (Array.isArray(v) ? v : Number(v)) as number;
export const kfPoint = (k: any, time: (v: unknown) => number): [number, number, Easing | undefined] =>
  Array.isArray(k) ? [time(k[0]), kfValueOf(k[1]), k[2]] : [time(k.t ?? 0), kfValueOf(k.v ?? k.value ?? 0), k.ease];
