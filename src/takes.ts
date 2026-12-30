// A transcript's words as the sound has them, where they fall on the timeline, where they can be cut, and which of them are takes said again. The ops
// words and cut_words and the page's Transcript panel share it, so it imports only modules that import nothing of Node.
import { headOf, type Places, run } from "./joins.ts";
import { timeValue } from "./time-parse.ts";

export type Word = { text: string; start: number; end: number };
export type Reason = "restart" | "repeat" | "correction" | "stutter";
type Speech = readonly (readonly number[])[];

/** The form words are compared in: composed (NFC), lower case, without the punctuation around it. */
const key = (t: string) => t.normalize("NFC").toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");
const unmarked = (t: string) => key(t).normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
const ENDS = /[.!?…]["'”’)]*$/u, COMMA = /[,;:—–-]["'”’)]*$/u;
/** Seconds. A silence from MIN_PAUSE up is a pause; it belongs to a word boundary no further than NEAR from it; a cut in a pause stops LEAD before the next sound. */
const MIN_PAUSE = 0.15, NEAR = 0.35, LEAD = 0.1, SHORTEST = 0.02;
/** Words and seconds: the fewest matched words of a take (more for a whole sentence, which is repeated on purpose), its most words, and the longest wait for the next. */
const MIN_WORDS = 3, MIN_FINISHED = 4, MAX_TAKE = 30, MAX_GAP = 10;
const phrases = (list: string[]) => list.map((c) => c.split(" "));
const CUES = phrases(["à nhầm", "nhầm", "xin lỗi", "à quên", "nói lại", "làm lại", "sorry", "i mean", "scratch that", "let me rephrase", "let me start again", "wait no", "no wait"]);
// words and pairs nobody says twice on purpose, per language (Vietnamese "to to" and "là là" are words)
const DOUBLED: Record<string, string[][]> = {
  en: phrases(["the", "a", "an", "to", "of", "and", "i", "we", "i am", "we are", "it is", "in the", "of the", "and the", "on the"]),
  vi: phrases(["thì", "và", "của", "chúng ta", "chúng tôi"]),
};

/** word boundary i (before word i) -> the pause [end of the sound before, start of the sound after] that belongs to it: after a full stop, else a comma, else the nearest */
function boundaries(words: readonly Word[], speech: Speech) {
  const at = new Map<number, [number, number]>();
  let last = 0;
  for (let k = 1; k < speech.length; k++) {
    const p0 = speech[k - 1][1], p1 = speech[k][0];
    if (p1 - p0 < MIN_PAUSE) continue;
    let best: { i: number; rank: number; dist: number; off: number } | null = null;
    for (let i = last + 1; i < words.length; i++) {
      const lo = Math.min(words[i - 1].end, words[i].start), hi = Math.max(words[i - 1].end, words[i].start), dist = Math.max(0, p0 - hi, lo - p1);
      if (lo > p1 + NEAR) break; // words come in time order: none further on is near
      if (dist > NEAR) continue;
      const rank = ENDS.test(words[i - 1].text) ? 2 : COMMA.test(words[i - 1].text) ? 1 : 0, off = Math.abs((lo + hi) / 2 - (p0 + p1) / 2);
      if (!best || rank > best.rank || (rank === best.rank && (dist < best.dist || (dist === best.dist && off < best.off)))) best = { i, rank, dist, off };
    }
    if (best) { at.set(best.i, [p0, p1]); last = best.i; }
  }
  return at;
}

/** The words with the times the sound allows: an engine times a word beside a pause on the wrong side of it, or past the next word. */
export function settle<W extends Word>(words: readonly W[], speech: Speech): W[] {
  const out = words.map((w) => ({ ...w }));
  for (const [i, [p0, p1]] of boundaries(words, speech)) {
    const a = out[i - 1], b = out[i];
    a.end = Math.min(a.end, p0); a.start = Math.min(a.start, a.end - SHORTEST);
    b.start = Math.max(b.start, p1); b.end = Math.max(b.end, b.start + SHORTEST);
  }
  out.forEach((w, i) => { const next = out[i + 1]; if (next && next.start > w.start) w.end = Math.max(w.start + SHORTEST, Math.min(w.end, next.start)); });
  return out;
}

/** Where words first..last can be cut out of the media, seconds. An edge in a pause stops just before the next sound; one with no pause beside it
 *  falls on the word's own time, and the cut is then approximate. */
export function cutter(words: readonly Word[], speech: Speech) {
  const at = boundaries(words, speech), said = settle(words, speech), n = words.length;
  const inPause = ([p0, p1]: readonly [number, number]) => p1 - Math.min(LEAD, (p1 - p0) / 2);
  const edge = (i: number, own: number): { t: number; clean: boolean } => {
    const p = at.get(i);
    if (p) return { t: inPause(p), clean: true };
    if (i === 0) { const run = speech.find(([a]) => Math.abs(a - own) <= NEAR); if (run) return { t: Math.max(0, run[0] - LEAD), clean: true }; }
    if (i === n) { const run = speech.find(([, b]) => Math.abs(b - own) <= NEAR); if (run) return { t: run[1] + LEAD, clean: true }; }
    return { t: own, clean: false };
  };
  return (first: number, last: number) => {
    const from = edge(first, said[first].start), to = edge(last + 1, said[last].end);
    return { from: +from.t.toFixed(3), to: +to.t.toFixed(3), clean: from.clean && to.clean };
  };
}

/** a word on the timeline: its media times mapped through clip c (start + (media - in) / speed), and whether c plays it */
export type TlWord = { text: string; t0: number; t1: number; on: boolean };
/** a clip as far as its place goes: start, duration, in and speed are read */
type Placed = { [k: string]: any };
export function clipWords(c: Placed, words: readonly Word[]): TlWord[] {
  const s = timeValue(c.start || 0), d = timeValue(c.duration || 0), cin = timeValue(c.in || 0), sp = Number(c.speed || 1) || 1;
  return words.map((w) => {
    const t0 = s + (w.start - cin) / sp, t1 = s + (w.end - cin) / sp;
    return { text: w.text, t0, t1, on: t1 > s + 1e-3 && t0 < s + d - 1e-3 };
  });
}

/** 0 the same word, 1 the same word heard a little differently (marks only, or a few letters; never a number), null another word */
function alike(a: string, b: string): 0 | 1 | null {
  if (key(a) === key(b)) return 0;
  const x = unmarked(a), y = unmarked(b);
  if (/\d/.test(x + y) || Math.min(x.length, y.length) < 2) return null;
  let row = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= y.length; j++) { const cur = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1)); prev = cur; }
  }
  const d = row[y.length], long = Math.max(x.length, y.length);
  return d === 0 || (long >= 4 && d / long <= 0.3) ? 1 : null;
}

/** words[a..b) said again from word c: all of them against the start of what follows, a few errors allowed, the last word among the matched ones */
function again(words: readonly Word[], a: number, b: number, c: number) {
  const max = Math.floor((b - a) / 4);
  let best: { matched: number; errors: number; used: number } | null = null;
  const walk = (i: number, j: number, matched: number, errors: number) => {
    if (errors > max) return;
    if (i === b) { if (!best || errors < best.errors || (errors === best.errors && matched > best.matched)) best = { matched, errors, used: j - c }; return; }
    if (j >= words.length) return;
    const m = alike(words[i].text, words[j].text);
    if (m !== null) walk(i + 1, j + 1, matched + 1, errors + m);
    // the last word of the first attempt is said again: a list or a parallel sentence differs exactly there
    if (i > a) { walk(i, j + 1, matched, errors + 1); if (i < b - 1) walk(i + 1, j, matched, errors + 1); }
  };
  walk(a, c, 0, 0);
  return best as { matched: number; errors: number; used: number } | null;
}

/** words[from..to) are spoiled by what follows them; words[keepFrom..keepTo) is the attempt that follows */
export type Take = { from: number; to: number; keepFrom: number; keepTo: number; reason: Reason; matched: number; errors: number; pause: boolean; confidence: "high" | "medium" | "low"; clean: boolean; cut: [number, number] };

export function findTakes(words: readonly Word[], speech: Speech, language: string | null): Take[] {
  const at = boundaries(words, speech), cutOf = cutter(words, speech), n = words.length;
  const edge = (i: number) => i === 0 || i === n || at.has(i) || ENDS.test(words[i - 1].text) || COMMA.test(words[i - 1].text);
  const phraseEnd = (i: number) => { let j = i + 1; while (j < n && !edge(j)) j++; return j; };
  const out: Take[] = [];
  const push = (from: number, to: number, keepTo: number, reason: Reason, matched: number, errors: number, pause: boolean) => {
    const c = cutOf(from, to - 1);
    const confidence = !c.clean ? "low" : errors === 0 && matched >= 5 && pause ? "high" : "medium";
    out.push({ from, to, keepFrom: to, keepTo, reason, matched, errors, pause, confidence, clean: c.clean, cut: [c.from, c.to] });
  };
  let done = 0; // words before this are already in a take that goes
  for (let b = 1; b < n; b++) {
    const cue = CUES.find((c) => c.every((w, k) => words[b + k] && key(words[b + k].text) === w));
    const pause = at.has(b);
    if (cue && edge(b)) {
      let a = b - 1; while (a > done && !at.has(a) && !ENDS.test(words[a - 1].text)) a--;
      const c = b + cue.length;
      let m = 0; while (a + m < b && c + m < n && alike(words[a + m].text, words[c + m].text) !== null) m++;
      if (m >= 2 && words[b].start - words[b - 1].end <= MAX_GAP) { const to = at.has(c) ? c : b; push(a, to, phraseEnd(c), "correction", m, 0, pause); done = to; continue; }
    }
    if (words[b].start - words[b - 1].end > MAX_GAP) { done = b; continue; }
    // the earliest start that matches wins (the longest take), a phrase start before a word inside a phrase
    const starts: number[] = [];
    for (let a = Math.max(done, b - MAX_TAKE); a <= b - MIN_WORDS; a++) starts.push(a);
    starts.sort((x, y) => Number(edge(y)) - Number(edge(x)) || x - y);
    let found = false;
    for (const a of starts) {
      if (words.slice(a, b - 1).some((w) => ENDS.test(w.text))) continue; // one sentence at most
      const finished = ENDS.test(words[b - 1].text);
      if (!edge(a) && finished) continue;
      const m = again(words, a, b, b);
      if (!m || m.matched < (finished ? MIN_FINISHED : MIN_WORDS)) continue;
      if (!edge(b) && (m.errors > 0 || m.used !== b - a)) continue; // inside a phrase only words said twice exactly
      // the same words said again a little further on, from a boundary to a boundary, are the take: this window only reaches into the phrase before it
      if (!(edge(a) && edge(b)) && Array.from({ length: Math.min(b - a, n - b) - 1 }, (_, k) => k + 1).some((k) => edge(a + k) && edge(b + k) && (again(words, a + k, b + k, b + k)?.matched ?? 0) >= MIN_WORDS)) continue;
      const end = phraseEnd(b);
      push(a, b, Math.max(end, b + m.used), !edge(b) ? "stutter" : end - b === m.used ? "repeat" : "restart", m.matched, m.errors, pause);
      done = b; found = true; break;
    }
    if (found) continue;
    for (const d of DOUBLED[language ?? ""] ?? []) {
      const k = d.length;
      if (b - k >= done && b + k <= n && d.every((w, x) => key(words[b - k + x].text) === w && key(words[b + x].text) === w)) { push(b - k, b, phraseEnd(b), "stutter", k, 0, pause); done = b; break; }
    }
  }
  return out;
}

/** The attempts of one sentence: takes that follow one another, then the last attempt, each as first and last word. */
export type Attempt = { first: number; last: number; take: Take | null };
export function takeGroups(words: readonly Word[], speech: Speech, language: string | null): Attempt[][] {
  const out: Attempt[][] = [];
  let open: Take | undefined;
  for (const t of findTakes(words, speech, language)) {
    const own = { first: t.from, last: t.to - 1, take: t }, kept = { first: t.keepFrom, last: t.keepTo - 1, take: null };
    if (open && open.to === t.from) out[out.length - 1].splice(-1, 1, own, kept);
    else out.push([own, kept]);
    open = t;
  }
  return out;
}

/** The settled words, where they cut and the sentences said again, kept per transcript: the page reads them at every move of the playhead. */
const heard = new WeakMap<readonly Word[], { speech: Speech; language: string | null; said: Word[]; cutOf: ReturnType<typeof cutter>; groups: Attempt[][] }>();
function hear(words: readonly Word[], speech: Speech, language: string | null) {
  let h = heard.get(words);
  if (!h || h.speech !== speech || h.language !== language) heard.set(words, h = { speech, language, said: settle(words, speech), cutOf: cutter(words, speech), groups: takeGroups(words, speech, language) });
  return h;
}

const PLACES: Places<Placed> = { start: (c) => timeValue(c.start || 0), dur: (c) => timeValue(c.duration || 0), src: (c) => timeValue(c.in || 0) };

/** A clip's words: `c` among the clips of its track, read with the pieces of its file that go on into it and from it (what earlier cuts left of one clip).
 *  said: the settled words; by[i]: the piece that plays word i, `c` asked first (a word across a split is in both); at[i]: its place on the timeline;
 *  holder: the one piece that plays all of first..last; groups: the sentences said again, with the attempts the pieces still play in full (two or more). */
export function readClip<C extends Placed & { [k: string]: any }>(clips: C[], c: C, words: readonly Word[], speech: Speech, language: string | null) {
  const pieces = run(clips, headOf(clips, c, PLACES), PLACES), { said, cutOf, groups: all } = hear(words, speech, language);
  const order = [c, ...pieces.filter((p) => p !== c)], on = order.map((p) => clipWords(p, said));
  const by = said.map((_, i) => order.find((_p, k) => on[k][i].on) ?? null);
  const holder = (first: number, last: number) => order.find((_p, k) => on[k].slice(first, last + 1).every((w) => w.on)) ?? null;
  const at = by.map((p, i) => on[p ? order.indexOf(p) : 0][i]);
  const groups = all.map((g) => g.filter((a) => holder(a.first, a.last))).filter((g) => g.length > 1);
  return { pieces, said, cutOf, by, at, holder, groups };
}
