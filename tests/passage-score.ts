// Scores the passages of a recording (src/passages.ts) on the labelled lines of passage-cases.ts: each line becomes words with times and a level every
// 1/16 s, seeded so a run repeats, and every passage, taken alone as a pick, is judged against the true word times. Made-up sound: it says nothing of
// how an engine times real speech beyond the two ways modelled here. Run alone: bun --no-install tests/passage-score.ts [dev|held]
// Set down before the held-out lines were first run:
//   a pick is one passage taken alone; it loses a word when more than 30 ms of one of its words is outside it, and brings one in the same way.
//   "a pause exists" means the line has a pause token at that edge, whether or not the sound lets it be measured; flagged: the result says unmeasured.
//   The figure that counts is the one with true word times. "rough" is a stress case (every word before a pause timed after it, all others off by up to
//   0.15 s): whisper.cpp on system voices reading the development lines did not time words that badly. Both are reported as they come out.
import { passagesOf } from "../src/passages.ts";
import { ENV } from "../src/sound.ts";
import { type Bed, DEV, HELD, type PassageCase } from "./passage-cases.ts";

export const SEED = 20261231;
const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** dB of what lies under the voice (the voice is about -18), and how far it wanders from one step to the next */
const BEDS: Record<Bed, [number, number]> = { clean: [-75, 1], noise: [-52, 2], loud_noise: [-37, 1.5], music: [-35, 4], loud_music: [-23, 4] };
/** a word lost or brought in: more than this many seconds of it */
const BIT = 0.03;

/** the words an engine would give, the sound, and the truth a line stands for. rough: word times off by up to 0.15 s, and the word before a pause timed
 *  after it, as whisper.cpp does */
export function build(bed: Bed, line: string, rough: boolean, seed: number) {
  const random = rng(seed), words: { text: string; start: number; end: number }[] = [], truth: [number, number][] = [];
  const pausedAfter = new Set<number>();
  let t = 0.3;
  for (const tok of line.split(/\s+/).filter(Boolean)) {
    if (tok === "/") continue;
    const pause = /^\|([\d.]*)$/.exec(tok);
    if (pause) { pausedAfter.add(words.length - 1); t += (Number(pause[1]) || 0.5) + (random() - 0.5) * 0.06; continue; }
    const len = 0.18 + random() * 0.22;
    words.push({ text: tok, start: t, end: t + len }); truth.push([t, t + len]); t += len;
  }
  const duration = t + 0.4;
  const [level, wander] = BEDS[bed];
  const env = Array.from({ length: Math.ceil(duration / ENV) }, (_, i) => {
    const at = (i + 0.5) * ENV, under = level + (random() - 0.5) * 2 * wander;
    const word = truth.find(([a, b]) => at >= a && at < b);
    // the voice over the bed; now and then one step of a word is a weak consonant
    return word ? Math.max(under, -18 + (random() - 0.5) * 8 - (random() < 0.08 ? 14 : 0)) : under;
  });
  if (rough) {
    for (const w of words) { const off = (random() - 0.5) * 0.3; w.start = Math.max(0, w.start + off); w.end = Math.max(w.start + 0.05, w.end + off); }
    for (const i of pausedAfter) {
      if (i < 1 || i + 1 >= words.length) continue;
      const next = truth[i + 1][0];
      words[i] = { ...words[i], start: next + 0.02, end: next + 0.14 };
      words[i + 1] = { ...words[i + 1], start: next + 0.14, end: Math.max(words[i + 1].end, next + 0.2) };
    }
  }
  return { words, truth, env, duration, pausedAfter };
}

/** where: beside which edge of which line. pause: a pause is there in the line. flagged: the passage says that edge is unmeasured. by: seconds */
export interface Fault { line: number; passage: number; edge: "start" | "end"; kind: "lost" | "brought"; pause: boolean; flagged: boolean; by: number; text: string }

export function score(cases: readonly PassageCase[], rough: boolean, seed: number) {
  const faults: Fault[] = [], bad = { lost: new Set<string>(), lostAtPause: new Set<string>(), unflagged: new Set<string>(), brought: new Set<string>(), any: new Set<string>() };
  let picks = 0, unmeasured = 0;
  for (const [line, [, bed, said]] of cases.entries()) {
    const c = build(bed, said, rough, seed + line);
    for (const x of passagesOf({ words: c.words, env: c.env, duration: c.duration }).passages) {
      picks++;
      if (!x.start.measured || !x.end.measured) unmeasured++;
      const key = `${line}/${x.n}`;
      const judge = (edge: "start" | "end", kind: Fault["kind"], by: number, between: number) => {
        if (by <= BIT) return;
        const e = x[edge], f: Fault = { line, passage: x.n, edge, kind, pause: between < 0 || between >= c.words.length - 1 || c.pausedAfter.has(between), flagged: !e.measured, by: Math.round(by * 1000) / 1000, text: x.text };
        faults.push(f);
        bad.any.add(key); bad[kind].add(key);
        if (kind === "lost" && f.pause) bad.lostAtPause.add(key);
        if (!f.flagged) bad.unflagged.add(key);
      };
      judge("start", "lost", x.start.t - c.truth[x.from][0], x.from - 1);
      judge("end", "lost", c.truth[x.to][1] - x.end.t, x.to);
      if (x.from > 0) judge("start", "brought", c.truth[x.from - 1][1] - x.start.t, x.from - 1);
      if (x.to + 1 < c.words.length) judge("end", "brought", x.end.t - c.truth[x.to + 1][0], x.to);
    }
  }
  return { picks, unmeasured, lost: bad.lost.size, lost_at_pause: bad.lostAtPause.size, brought: bad.brought.size, any: bad.any.size, unflagged: bad.unflagged.size, faults };
}

if ((import.meta as { main?: boolean }).main) {
  const cases = process.argv[2] === "held" ? HELD : DEV;
  for (const rough of [false, true]) {
    const s = score(cases, rough, SEED);
    console.log(rough ? "rough word times" : "true word times", JSON.stringify({ ...s, faults: undefined }));
    for (const f of s.faults) console.log(`  ${cases[f.line][1]} line ${f.line} passage ${f.passage} ${f.edge} ${f.kind} ${f.by} s${f.pause ? " (pause there)" : ""}${f.flagged ? " [said unmeasured]" : ""}: ${f.text}`);
  }
}
