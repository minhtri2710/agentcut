// The rough cut of a talking clip: the filler words, the long silences and the takes said again, as one list of stretches to take out. What a filler is
// comes from fillers.ts, what a take is from takes.ts, and a pause is what lies between the measured speech runs; this module only reads them together and
// settles where they meet. suggest_cuts lists it and op rough_cut cuts the ones picked; it imports only modules that import nothing of Node.
import { planFillerCuts } from "./fillers.ts";
import { headOf, type Places, run } from "./joins.ts";
import { cutter, type Reason, settle, takeGroups, type Word } from "./takes.ts";
import { timeValue } from "./time-parse.ts";

/** Seconds as heard. A pause longer than min_silence is shortened to keep_silence, half beside each sound; a shorter one is how the person talks. */
export const MIN_SILENCE = 1, KEEP_SILENCE = 0.5;
/** Seconds: the least keep_silence (a cut take stops 0.1 s before the next sound, and half a kept pause must not reach into it), the least a cut of silence saves,
 *  and what stays beside a word when a filler's short pause is taken along with it, next to a long one. */
export const LEAST_KEEP = 0.2, LEAST_SAVED = 0.2, BESIDE = 0.1;

export type CutKind = "filler" | "silence" | "take";
/** a stretch of one piece's media, seconds */
export type Part = { piece: string; from: number; to: number };
export type Cut = {
  cut: number; kind: CutKind; parts: Part[];
  /** timeline seconds, and the seconds taking it out saves */
  start: number; end: number; saves: number;
  /** places in the transcript of the words it removes */
  words: number[];
  confidence: "high" | "medium" | "low";
  /** no pause separates it from the words around it: listen there */
  approximate?: boolean;
  /** the cut (a take) that holds this one: cutting that one takes this along */
  within?: number;
  reason?: Reason; pause?: number;
};
export type NotProposed = { kind: CutKind; start: number; end: number; words: number[]; code: "no_pause" | "words_in_quiet" | "whole_clip"; why: string };
export type RoughOptions = { minSilence?: number; keepSilence?: number; fillers?: readonly string[] };

type Placed = { [k: string]: any };
type Span = [number, number];
const PLACES: Places<Placed> = { start: (c) => timeValue(c.start || 0), dur: (c) => timeValue(c.duration || 0), src: (c) => timeValue(c.in || 0) };
const EPS = 1e-6;

/** The list for clip `c` among the clips of its track, read with the pieces that go on into it and from it. `speech` is the file's measured sound. */
export function planRoughCut<C extends Placed>(clips: C[], c: C, words: readonly Word[], speech: readonly (readonly number[])[], language: string | null, o: RoughOptions = {}) {
  const pieces = run(clips as Placed[], headOf(clips as Placed[], c, PLACES), PLACES) as C[];
  const speed = Number(c.speed ?? 1) || 1;
  // "heard" seconds: the media the pieces play, one after the other, so a pause that runs over a join (an earlier cut) is the one pause it sounds like
  let total = 0;
  const spans = pieces.map((p) => { const cin = timeValue(p.in || 0), len = timeValue(p.duration || 0) * speed, off = total; total += len; return { p, cin, cout: cin + len, off }; });
  type S = (typeof spans)[number];
  const heard = (s: S, t: number) => s.off + Math.min(s.cout, Math.max(s.cin, t)) - s.cin;
  /** where media second t is heard: in the first piece that reaches past it */
  const at = (t: number) => { const s = spans.find((x) => t < x.cout - EPS) ?? spans[spans.length - 1]; return heard(s, t); };
  const parts = ([a, b]: Span): Part[] => spans.flatMap((s) => {
    const from = Math.max(a, s.off), to = Math.min(b, s.off + s.cout - s.cin);
    return to - from > 1e-3 ? [{ piece: s.p.id as string, from: s.cin + from - s.off, to: s.cin + to - s.off }] : [];
  });
  const clock = (h: number) => { const s = [...spans].reverse().find((x) => h >= x.off - EPS) ?? spans[0]; return PLACES.start(s.p) + Math.max(0, h - s.off) / speed; };

  const said = settle(words, speech), cutOf = cutter(words, speech);
  /** the words the pieces play, each where it is heard */
  const placed = said.flatMap((w, i) => spans.flatMap((s) => (w.end > s.cin + 1e-3 && w.start < s.cout - 1e-3 ? [{ i, a: heard(s, w.start), b: heard(s, w.end) }] : [])));
  const inside = ([a, b]: Span) => [...new Set(placed.filter((w) => (w.a + w.b) / 2 > a && (w.a + w.b) / 2 < b).map((w) => w.i))];

  const sounds: Span[] = [];
  for (const s of spans) for (const [a, b] of speech) {
    if (Math.min(b, s.cout) - Math.max(a, s.cin) <= 1e-3) continue;
    const next: Span = [heard(s, a), heard(s, b)], last = sounds[sounds.length - 1];
    if (last && next[0] - last[1] <= 1e-3) last[1] = next[1]; else sounds.push(next);
  }
  const long = (o.minSilence ?? MIN_SILENCE) * speed, keep = (o.keepSilence ?? KEEP_SILENCE) * speed;

  type Found = { kind: CutKind; span: Span; words: number[]; confidence: Cut["confidence"]; approximate?: boolean; reason?: Reason; pause?: number; holder?: Found };
  const found: Found[] = [], not: { kind: CutKind; span: Span; words: number[]; code: NotProposed["code"]; why: string }[] = [];

  // takes: every attempt but the last of each sentence, among the attempts the pieces still play in full
  const played = new Set(placed.map((w) => w.i));
  for (const g of takeGroups(words, speech, language)) {
    const still = g.filter((a) => Array.from({ length: a.last - a.first + 1 }, (_, k) => a.first + k).every((i) => played.has(i)));
    for (const a of still.slice(0, -1)) {
      const cut = cutOf(a.first, a.last), span: Span = [at(cut.from), at(cut.to)];
      if (span[1] - span[0] <= 1e-3) continue;
      found.push({ kind: "take", span, words: Array.from({ length: a.last - a.first + 1 }, (_, k) => a.first + k), confidence: a.take?.confidence ?? "low", ...(!cut.clean && { approximate: true }), ...(a.take && { reason: a.take.reason }) });
    }
  }
  const takes = found.slice();

  // fillers: what remove_fillers would cut, piece by piece; runs with no sound between them are one cut
  const runs: { span: Span; index: number }[] = [], stuck = new Map<number, Span>();
  for (const s of spans) {
    const plan = planFillerCuts(words, speech, s.cin, s.cout, o.fillers);
    for (const w of plan.removed) runs.push({ span: [heard(s, w.start), heard(s, w.end)], index: w.index });
    for (const w of plan.left) stuck.set(w.index, [heard(s, w.start), heard(s, w.end)]);
  }
  const clusters: { core: Span; words: number[] }[] = [];
  for (const { span: [a, b], index } of runs.sort((x, y) => x.span[0] - y.span[0] || x.index - y.index)) {
    const last = clusters[clusters.length - 1], end = last?.core[1];
    if (last && !sounds.some(([x, y]) => x > end - EPS && y < a + EPS) && !placed.some((w) => (w.a + w.b) / 2 > end && (w.a + w.b) / 2 < a)) { last.core[1] = Math.max(end, b); if (!last.words.includes(index)) last.words.push(index); }
    else clusters.push({ core: [a, b], words: [index] });
  }
  for (const [index, span] of stuck) not.push({ kind: "filler", span, words: [index], code: "no_pause", why: "no pause separates it from the sound around it" });
  for (const { core, words: fillers } of clusters) {
    const holder = takes.find((t) => core[0] >= t.span[0] - 1e-3 && core[1] <= t.span[1] + 1e-3);
    // the pauses on both sides join when it goes: take the excess of the short ones along, so no long pause is left behind; a long one has its own cut
    const before = sounds.filter(([, y]) => y <= core[0] + 1e-3).pop()?.[1] ?? 0, after = sounds.find(([x]) => x >= core[1] - 1e-3)?.[0] ?? total;
    const a = Math.max(0, core[0] - before), z = Math.max(0, after - core[1]);
    let [keepA, keepZ] = [a, z];
    if (a <= long && z <= long && a + z > long) { keepA = Math.min(a, Math.max(keep / 2, keep - z)); keepZ = Math.min(z, keep - keepA); }
    else if (a > long && z <= long && keep + z > long) keepZ = Math.min(z, BESIDE);
    else if (z > long && a <= long && keep + a > long) keepA = Math.min(a, BESIDE);
    let span: Span = [core[0] - (a - keepA), core[1] + (z - keepZ)];
    // never into a take from outside it, nor out of the take that holds it
    for (const t of takes) if (t !== holder) span = [t.span[1] <= core[0] + EPS ? Math.max(span[0], t.span[1]) : span[0], t.span[0] >= core[1] - EPS ? Math.min(span[1], t.span[0]) : span[1]];
    if (holder) span = [Math.max(span[0], holder.span[0]), Math.min(span[1], holder.span[1])];
    found.push({ kind: "filler", span, words: fillers, confidence: "high", ...(holder && { holder }) });
  }

  // long silences: the excess of each pause between two sounds (or before the first, after the last)
  const pauses: Span[] = [];
  let quiet = 0;
  for (const [a, b] of [...sounds, [total, total] as Span]) { if (a - quiet > long + EPS) pauses.push([quiet, a]); quiet = b; }
  for (const [p0, p1] of pauses) {
    let span: Span = [p0 <= EPS ? 0 : p0 + keep / 2, p1 >= total - EPS ? total : p1 - keep / 2];
    if (p0 <= EPS && p1 >= total - EPS) continue; // no sound at all: nothing here says what a natural pause is
    if ((span[1] - span[0]) / speed < LEAST_SAVED) continue;
    const holder = takes.find((t) => span[0] >= t.span[0] - 1e-3 && span[1] <= t.span[1] + 1e-3);
    if (!holder) for (const t of takes) span = [t.span[0] <= span[0] ? Math.max(span[0], t.span[1]) : span[0], t.span[0] > span[0] ? Math.min(span[1], t.span[0]) : span[1]];
    if (span[1] - span[0] <= 1e-3) continue;
    const spoken = inside(span);
    if (spoken.length) not.push({ kind: "silence", span, words: spoken, code: "words_in_quiet", why: "quiet, but the transcript puts words in it" });
    else found.push({ kind: "silence", span, words: [], confidence: "high", pause: (p1 - p0) / speed, ...(holder && { holder }) });
  }

  // a cut that would take a whole piece away is a deletion, not a cut
  const whole = (f: Found) => spans.find((s) => f.span[0] <= s.off + 1e-3 && f.span[1] >= s.off + s.cout - s.cin - 1e-3);
  const kept = found.filter((f) => {
    const s = whole(f);
    if (s) not.push({ kind: f.kind, span: f.span, words: f.words, code: "whole_clip", why: `it takes all of clip '${s.p.id}': remove_clip does that` });
    return !s;
  }).sort((x, y) => x.span[0] - y.span[0] || y.span[1] - x.span[1]);

  const cuts: Cut[] = kept.map((f, k) => ({
    cut: k + 1, kind: f.kind, parts: parts(f.span), start: clock(f.span[0]), end: clock(f.span[1]), saves: (f.span[1] - f.span[0]) / speed, words: f.words, confidence: f.confidence,
    ...(f.approximate && { approximate: true }), ...(f.holder && kept.includes(f.holder) && { within: kept.indexOf(f.holder) + 1 }), ...(f.reason && { reason: f.reason }), ...(f.pause !== undefined && { pause: f.pause }),
  }));
  return { pieces, said, cuts, not: not.sort((x, y) => x.span[0] - y.span[0]).map(({ kind, span, words: w, code, why }): NotProposed => ({ kind, start: clock(span[0]), end: clock(span[1]), words: w, code, why })) };
}

/** The media stretches of the picked cuts, per piece, merged: what goes, whatever the order they were picked in. */
export function stretches(cuts: readonly Cut[], picked: ReadonlySet<number>): Part[] {
  const out: Part[] = [];
  for (const p of cuts.filter((c) => picked.has(c.cut)).flatMap((c) => c.parts).sort((x, y) => x.piece.localeCompare(y.piece) || x.from - y.from || x.to - y.to)) {
    const last = out[out.length - 1];
    if (last && last.piece === p.piece && p.from <= last.to + 1e-6) last.to = Math.max(last.to, p.to);
    else out.push({ ...p });
  }
  return out;
}
