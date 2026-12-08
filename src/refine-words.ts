import type { TranscriptWord } from "./transcript.ts";

const WINDOW = 0.01;

export function refineWords(words: TranscriptWord[], pcm: Float32Array, rate: number, searchMs: number, noiseDb: number): TranscriptWord[] {
  const step = Math.round(rate * WINDOW), gate = 10 ** (noiseDb / 10), count = Math.ceil(pcm.length / step);
  const voiced = new Uint8Array(count);
  for (let i = 0, p = 0; i < count; i++) {
    const end = Math.min(p + step, pcm.length), n = end - p;
    let energy = 0;
    while (p < end) { const v = pcm[p++]; energy += v * v; }
    voiced[i] = Number(energy > n * gate);
  }
  const radius = searchMs / 1000;
  const snap = (time: number, lo: number, hi: number, to: number) => {
    let best = time, delta = Infinity;
    const first = Math.max(2, Math.ceil(Math.max(time - radius, lo) / WINDOW - 1e-8));
    const last = Math.min(count - 2, Math.floor(Math.min(time + radius, hi) / WINDOW + 1e-8));
    for (let i = first; i <= last; i++) {
      const t = i / 100, d = Math.abs(t - time);
      if (voiced[i - 2] === 1 - to && voiced[i - 1] === 1 - to && voiced[i] === to && voiced[i + 1] === to && d < delta - 1e-8) {
        best = t; delta = d;
      }
    }
    return best;
  };
  return words.map((w, i) => {
    const prev = words[i - 1], next = words[i + 1], mid = (w.start + w.end) / 2;
    const lo = !prev ? 0 : prev.end <= w.start ? (prev.end + w.start) / 2 : w.start;
    const hi = !next ? pcm.length / rate : w.end <= next.start ? (w.end + next.start) / 2 : w.end;
    const start = snap(w.start, lo, mid, 1), end = snap(w.end, mid, hi, 0);
    return end > start && (start !== w.start || end !== w.end) ? { ...w, start, end } : w;
  });
}
