// Scores the rough cut (src/rough-cut.ts) on the labelled lines of rough-cases.ts: each line becomes words with times and the measured sound that goes with
// them, seeded so a run repeats, and every proposed cut is judged against the labels. Run alone: bun --no-install tests/rough-score.ts [dev|held]
import { planRoughCut, stretches } from "../src/rough-cut.ts";
import { DEV, HELD, type RoughCase } from "./rough-cases.ts";

export const SEED = 20261231;
const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

type Label = { first: number; last: number };
/** the words, the sound and the labels a line stands for; rough: the word before a pause is timed after it, as whisper.cpp does */
export function build(line: string, rough: boolean, seed: number) {
  const random = rng(seed), words: { text: string; start: number; end: number }[] = [], truth: [number, number][] = [], speech: number[][] = [];
  const fillers: number[] = [], takes: Label[] = [], pauses: { from: number; to: number; cut: boolean; after: number }[] = [];
  const tokens = line.replace(/([{}])/g, " $1 ").split(/\s+/).filter(Boolean);
  let t = /^[|!]/.test(tokens[0]) ? 0 : 0.1, open = 0, run = t, sounding = false;
  for (const tok of tokens) {
    if (tok === "{") { open = words.length; continue; }
    if (tok === "}") { takes.push({ first: open, last: words.length - 1 }); continue; }
    const pause = /^([|!])([\d.]*)$/.exec(tok);
    if (pause) {
      if (sounding) speech.push([run, t]);
      const len = (Number(pause[2]) || 0.5) + (random() - 0.5) * 0.06;
      pauses.push({ from: t, to: t + len, cut: pause[1] === "!", after: words.length });
      t += len; run = t; sounding = false;
      continue;
    }
    const filler = /^[[(](.*)[\])]$/.exec(tok), text = filler ? filler[1] : tok, len = filler ? 0.25 + random() * 0.2 : 0.18 + random() * 0.22;
    if (tok.startsWith("[")) fillers.push(words.length);
    words.push({ text, start: t, end: t + len }); truth.push([t, t + len]); t += len; sounding = true;
  }
  if (sounding) { speech.push([run, t]); t += 0.1; }
  if (rough) for (const p of pauses) {
    const i = p.after - 1;
    if (i > 0 && p.after < words.length) { words[i] = { ...words[i], start: p.to + 0.02, end: p.to + 0.14 }; words[i + 1] = { ...words[i + 1], start: p.to + 0.14, end: Math.max(words[i + 1].end, p.to + 0.2) }; }
  }
  return { words, truth, speech, duration: t, fillers, takes, pauses };
}

export function plan(c: ReturnType<typeof build>, language: string, o = {}) {
  const clip = { id: "c", type: "video", asset: "a", start: 0, duration: c.duration, in: 0 };
  return planRoughCut([clip], clip, c.words, c.speech, language, o);
}

const tally = () => ({ planted: 0, found: 0, missed: [] as string[], proposed: 0, false: [] as string[], seconds: 0 });
export function score(cases: RoughCase[], rough: boolean, seed = SEED) {
  const kinds = { filler: tally(), silence: tally(), take: tally() };
  const clipped: string[] = [], clashes: string[] = [];
  let kept = 0, saved = 0;
  cases.forEach(([language, line], n) => {
    const c = build(line, rough, seed + n), got = plan(c, language).cuts;
    const gone = new Set([...c.fillers, ...c.takes.flatMap((x) => Array.from({ length: x.last - x.first + 1 }, (_, k) => x.first + k))]);
    const span = (x: (typeof got)[number]) => [x.parts[0].from, x.parts[x.parts.length - 1].to];
    const covered = new Set(got.flatMap((x) => x.words));
    for (const x of got) {
      const k = kinds[x.kind], [a, b] = span(x);
      k.proposed++;
      if (x.within === undefined) k.seconds += x.saves;
      const right = x.kind === "filler" ? x.words.length > 0 && x.words.every((i) => c.fillers.includes(i))
        : x.kind === "take" ? c.takes.some((t) => same(t, x.words))
        : c.pauses.some((p) => p.cut && a >= p.from - 0.02 && b <= p.to + 0.02);
      if (!right) k.false.push(line);
      if (c.truth.some(([s, e], i) => !gone.has(i) && Math.min(e, b) - Math.max(s, a) > 0.03)) clipped.push(line);
    }
    for (const i of c.fillers) { kinds.filler.planted++; if (covered.has(i)) kinds.filler.found++; else kinds.filler.missed.push(line); }
    for (const t of c.takes) { kinds.take.planted++; if (got.some((x) => x.kind === "take" && same(t, x.words))) kinds.take.found++; else kinds.take.missed.push(line); }
    for (const p of c.pauses.filter((x) => x.cut)) {
      kinds.silence.planted++;
      // shortened: by a cut of its own, or gone with the take it follows
      if (got.some((x) => { const [a, b] = span(x); return (x.kind === "silence" && a >= p.from - 0.02 && b <= p.to + 0.02) || (x.kind === "take" && a <= p.from + 0.02 && b >= p.to - 0.2); })) kinds.silence.found++;
      else kinds.silence.missed.push(line);
    }
    const all = stretches(got, new Set(got.map((x) => x.cut)));
    saved += all.reduce((s, x) => s + x.to - x.from, 0);
    kept += c.duration;
    if (got.some((x, i) => got.some((y, j) => i < j && x.within === undefined && y.within === undefined && Math.min(span(x)[1], span(y)[1]) - Math.max(span(x)[0], span(y)[0]) > 1e-6))) clashes.push(line);
  });
  return { ...kinds, clipped, clashes, seconds: +kept.toFixed(1), saved: +saved.toFixed(1) };
}
/** a proposed take is a labelled one when they share four fifths of their words */
const same = (t: Label, words: number[]) => { const inside = words.filter((i) => i >= t.first && i <= t.last).length; return inside / Math.max(t.last - t.first + 1, words.length) >= 0.8; };

export function report(s: ReturnType<typeof score>) {
  const row = (name: string, k: ReturnType<typeof tally>) => `${name}: ${k.found}/${k.planted} found, ${k.false.length} false of ${k.proposed} proposed, ${k.seconds.toFixed(1)} s saved`;
  return [row("filler", s.filler), row("silence", s.silence), row("take", s.take), `kept speech cut: ${s.clipped.length}; overlapping cuts: ${s.clashes.length}; ${s.saved} s of ${s.seconds} s saved`].join("\n");
}

if (import.meta.main) {
  const which = process.argv[2] === "held" ? HELD : DEV;
  for (const rough of [false, true]) {
    const s = score(which, rough);
    console.log(rough ? "word times moved past pauses" : "exact word times");
    console.log(report(s));
    console.log(JSON.stringify({ filler: [s.filler.missed, s.filler.false], silence: [s.silence.missed, s.silence.false], take: [s.take.missed, s.take.false], clipped: s.clipped, clashes: s.clashes }, null, 1));
  }
}
