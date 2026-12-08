import { timeValue } from "./time-parse.ts";

export type TranscriptWord = { text: string; start: number; end: number };
type ClipTime = { id: string; start?: unknown; duration?: unknown; in?: unknown; speed?: unknown };
export type TlWord = { text: string; t0: number; t1: number; on: boolean };

export function clipWords(c: ClipTime, words: TranscriptWord[]): TlWord[] {
  const s = timeValue(c.start || 0), d = timeValue(c.duration || 0), cin = timeValue(c.in || 0), sp = Number(c.speed || 1) || 1;
  return words.map((w) => {
    const t0 = s + (w.start - cin) / sp, t1 = s + (w.end - cin) / sp;
    return { text: w.text, t0, t1, on: t1 > s + 1e-3 && t0 < s + d - 1e-3 };
  });
}

export function cutWords(c: ClipTime, ws: TlWord[], i: number, j: number, precision = 3) {
  const a = Math.min(i, j), b = Math.max(i, j), s = timeValue(c.start || 0), e = s + timeValue(c.duration || 0);
  return { op: "remove_range", id: c.id, start: +Math.max(s, ws[a].t0).toFixed(precision), end: +Math.min(e, ws[b].t1).toFixed(precision) };
}
