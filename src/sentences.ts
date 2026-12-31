// Where the sentences of a transcript are and where a cut around them may lie: suggest_shorts and the passages of a recording (passages.ts) share it.
// A cut is placed in measured quiet, never on a word's time alone: engines misplace words (see fillers.ts). Word times only say which pause belongs to
// which sentence break. Works on saved measures only (words and the level every ENV seconds), so it needs no ffmpeg.
import { note } from "./notes.ts";
import { ENV } from "./sound.ts";

/** Seconds. A quiet run shorter than PAUSE is no pause to cut in; a cut keeps a bin away from each edge of its run (the edge bin can hold the end of a
 *  word), and leaves up to LEAD of quiet before speech and TAIL after it. A pause of SENTENCE_PAUSE ends a sentence in words with no punctuation,
 *  LONG_PAUSE in punctuated words (a shorter one there is a pause inside a sentence). SLACK: how far off its sound a word's time may be. */
export const PAUSE = 3 * ENV;
const LEAD = 0.25, TAIL = 0.3, SENTENCE_PAUSE = 0.45, LONG_PAUSE = 1, SLACK = 0.3;
/** dB. A file whose loud parts (95th percentile of its levels) are less than SPAN over its floor (5th) has no measurable pause. Quiet is UNDER the
 *  loud parts, or ABOVE the floor when the floor is higher than that (room noise). */
const SPAN = 10, ABOVE = 6;
export const UNDER = 28;
/** a shot change this close inside a stretch's start or end shows another shot for a moment */
const SLIVER = 0.5;
const SENTENCE_END = /[.!?…]["'”’)\]]*$/u;
/** whether the engine punctuated: fewer marks than one a sentence of 25 words says little of where sentences end */
const punctuated = (words: readonly Word[]) => words.filter((w) => SENTENCE_END.test(w.text)).length * 25 >= words.length;

const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** lower case, without accents (Vietnamese đ included): how words are searched */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "").replace(/đ/gi, "d").toLowerCase();
/** the words as they are read: trimmed, empty ones left out, in time order */
export const tidy = (words: readonly Word[]): Word[] => words.map((w) => ({ text: w.text.trim(), start: w.start, end: w.end })).filter((w) => w.text).sort((a, b) => a.start - b.start);

/** Each sentence's edges with a shot change beside them left out (offShot). */
export function leaveOutShots(S: readonly Sentence[], words: readonly Word[], p: Pauses, shots: Shots) {
  const quiet = (t: number) => p.runs.find((r) => t >= r.a && t <= r.b);
  for (const x of S) {
    x.start = { ...x.start, ...offShot("start", x.start.t, quiet(x.start.t)?.b ?? words[x.from].start, shots) };
    x.end = { ...x.end, ...offShot("end", x.end.t, quiet(x.end.t)?.a ?? words[x.to].end, shots) };
  }
}

export type Word = { text: string; start: number; end: number };
export interface Pause { a: number; b: number }
export interface Pauses { level: number | null; loud: number; runs: Pause[] }

/** The quiet runs of a file from its level every ENV seconds (catalog.audio.env), the level taken from the file's own sound. level null: the sound
 *  never falls far enough under its loud parts for a pause to be measured. */
export function pausesOf(env: readonly number[], duration: number): Pauses {
  const sorted = [...env].sort((x, y) => x - y), pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? -120;
  // the floor from the quietest 1%: a speaker may pause very little
  const floor = pct(0.01), loud = pct(0.95);
  if (loud - floor < SPAN) return { level: null, loud, runs: [] };
  const level = Math.min(loud - SPAN, Math.max(floor + ABOVE, loud - UNDER)), runs: Pause[] = [];
  for (let i = 0, from = -1; i <= env.length; i++) {
    if (i < env.length && env[i] < level) { if (from < 0) from = i; continue; }
    const last = i === env.length;
    // the levels end where the sound does: the time from there to the file's end has no sound, so it is quiet too, and joins a quiet run that ends there
    if (last && from < 0 && duration - i * ENV >= PAUSE - 1e-9) from = i;
    if (from >= 0 && (last ? Math.max(duration, i * ENV) : i * ENV) - from * ENV >= PAUSE - 1e-9) runs.push({ a: from * ENV, b: last ? duration : Math.min(duration, i * ENV) });
    from = -1;
  }
  return { level, loud, runs };
}
/** the part of a pause a cut may lie in (the file's own edges need no margin) */
export const inside = (r: Pause, duration: number): [number, number] => [r.a <= 0 ? 0 : r.a + ENV, r.b >= duration ? duration : r.b - ENV];
/** where a stretch that starts after pause r begins, and where one that ends before it ends; the two never cross */
export const startCut = (r: Pause, duration: number) => r3(Math.max(inside(r, duration)[0], r.b - LEAD, (r.a + r.b) / 2));
export const endCut = (r: Pause, duration: number) => r3(Math.min(inside(r, duration)[1], r.a + TAIL, (r.a + r.b) / 2));

/** The source's shot changes (the moment catalog's: the first frame of each new shot) and one frame of it in seconds. */
export interface Shots { cuts: readonly (readonly [number, number])[]; frame: number }

const floorMs = (t: number) => Math.floor(t * 1000 + 1e-6) / 1000;
/** A start or end with the shot change beside it left out. sound: where the measured speech of the stretch starts (start) or stops (end). A shot change
 *  between that and the edge, or within one level step of the sound (a source that cuts sound and picture together: a level is measured over a whole
 *  step), takes the edge: a start just after it, an end half a frame before it, so no frame of the other shot is drawn. into: the seconds of measured
 *  sound that shot change lies inside, which a word may lose (null: none). A shot change further inside the speech is left where it is. */
export function offShot(which: "start" | "end", t: number, sound: number, o: Shots): { t: number; into: number | null } {
  const near = o.cuts.map((c) => c[0]).filter((c) => (which === "start" ? c > t - 0.001 && c <= sound + ENV : c >= sound - ENV && c < t + o.frame / 2));
  if (!near.length) return { t, into: null };
  const c = which === "start" ? Math.max(...near) : Math.min(...near);
  return { t: which === "start" ? r3(c + 0.001) : floorMs(c - o.frame / 2), into: intoSound(which, c, sound) };
}
export const intoSound = (which: "start" | "end", shot: number, sound: number) => {
  const into = which === "start" ? shot - sound : sound - shot;
  return into > 0.001 ? r3(into) : null;
};

/** Seconds of another shot seen at the start and at the end of a stretch (null: none within SLIVER). */
export function slivers(start: number, end: number, o: Shots): { start: number | null; end: number | null } {
  // under half a frame no picture of the other shot is drawn
  const at = o.cuts.map((c) => c[0]).filter((c) => c > start + o.frame / 2 && c < end - o.frame / 2 + 0.001);
  const head = Math.max(-1, ...at.filter((c) => c - start < SLIVER)), tail = Math.min(Infinity, ...at.filter((c) => end - c < SLIVER));
  return { start: head < 0 ? null : r3(head - start), end: tail === Infinity ? null : r3(end - tail) };
}
export const sliverWarnings = (s: { start: number | null; end: number | null }) => [
  ...(s.start === null ? [] : [note("shot_after_start", s.start.toFixed(2))]), ...(s.end === null ? [] : [note("shot_before_end", s.end.toFixed(2))])];

export interface Cut { t: number; measured: boolean; into?: number | null }
/** words[from..to] with where a stretch would cut before and after them */
export interface Sentence { from: number; to: number; start: Cut; end: Cut }

export function sentencesOf(words: readonly Word[], p: Pauses, duration: number): Sentence[] {
  const n = words.length, mid = (i: number) => (words[i].start + words[i].end) / 2, claimed = new Set<number>(), breaks = new Map<number, Pause | null>();
  const away = (r: Pause, t: number) => Math.max(0, r.a - t, t - r.b);
  /** the pauses that reach into [lo, hi]; runs are in order, so the first is found by bisection */
  const reaching = (lo: number, hi: number) => {
    let l = 0, h = p.runs.length;
    while (l < h) { const m = (l + h) >> 1; if (p.runs[m].b <= lo) l = m + 1; else h = m; }
    const out: number[] = [];
    for (let k = l; k < p.runs.length && p.runs[k].a < hi; k++) out.push(k);
    return out;
  };
  /** the unclaimed pause that reaches into [lo, hi] nearest to t (the longer of two as near), and claim it */
  const pauseIn = (lo: number, hi: number, t: number) => {
    let best = -1;
    for (const k of reaching(lo, hi)) if (!claimed.has(k) && (best < 0 || (away(p.runs[k], t) - away(p.runs[best], t) || p.runs[best].b - p.runs[best].a - (p.runs[k].b - p.runs[k].a)) < 0)) best = k;
    if (best < 0) return null;
    claimed.add(best);
    return p.runs[best];
  };
  const ends = words.map((w) => SENTENCE_END.test(w.text));
  // each sentence end takes the pause between its words; a pause goes to the break nearest it, so that a one-word sentence with a pause only after it
  // does not lose that pause to the break before it, which would cut the word off
  const pairs: { i: number; k: number; away: number; long: number }[] = [];
  for (let i = 0; i + 1 < n; i++) {
    if (!ends[i]) continue;
    breaks.set(i, null);
    const t = (words[i].end + words[i + 1].start) / 2;
    for (const k of reaching(mid(i) - SLACK, mid(i + 1) + SLACK)) pairs.push({ i, k, away: away(p.runs[k], t), long: p.runs[k].b - p.runs[k].a });
  }
  for (const x of pairs.sort((a, b) => a.away - b.away || b.long - a.long || a.i - b.i)) if (!breaks.get(x.i) && !claimed.has(x.k)) { breaks.set(x.i, p.runs[x.k]); claimed.add(x.k); }
  const need = punctuated(words) ? LONG_PAUSE : SENTENCE_PAUSE;
  for (let k = 0, i = 0; k < p.runs.length; k++) {
    const r = p.runs[k];
    if (claimed.has(k) || r.b - r.a < need) continue;
    while (i < n && mid(i) < (r.a + r.b) / 2) i++;
    if (i > 0 && i < n && !breaks.has(i - 1)) { breaks.set(i - 1, r); claimed.add(k); }
  }
  if (p.level === null) for (let i = 0; i + 1 < n; i++) if (words[i + 1].start - words[i].end >= SENTENCE_PAUSE && !breaks.has(i)) breaks.set(i, null);

  // the edges of the speech: a pause next to it, else the file's own edge when the words reach it, else the word's time, unmeasured
  const lead = pauseIn(words[0].start - 1.5, mid(0) + SLACK, words[0].start), trail = pauseIn(mid(n - 1) - SLACK, words[n - 1].end + 1.5, words[n - 1].end);
  const first: Cut = lead ? { t: startCut(lead, duration), measured: true } : words[0].start <= 1 ? { t: 0, measured: true } : { t: r3(words[0].start - 0.1), measured: false };
  const last: Cut = trail ? { t: endCut(trail, duration), measured: true } : words[n - 1].end >= duration - 1 ? { t: r3(duration), measured: true } : { t: r3(words[n - 1].end + 0.1), measured: false };
  const out: Sentence[] = [];
  let from = 0, start = first, past = lead?.b ?? 0;
  for (const i of [...breaks.keys()].sort((x, y) => x - y)) {
    // a pause behind the one before it is not this break's: the cuts keep the order of the words
    const found = breaks.get(i)!, r = found && found.a >= past ? found : null;
    if (r) past = r.b;
    const t = r3(Math.min(duration, Math.max(start.t, (words[i].end + words[i + 1].start) / 2)));
    out.push({ from, to: i, start, end: r ? { t: endCut(r, duration), measured: true } : { t, measured: false } });
    from = i + 1;
    start = r ? { t: startCut(r, duration), measured: true } : { t, measured: false };
  }
  out.push({ from, to: n - 1, start, end: last });
  return out;
}
