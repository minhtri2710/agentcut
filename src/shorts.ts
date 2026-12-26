// Which stretches of a long recording could stand alone as shorts. rankStretches works on saved measures only (the transcript words and the moment
// catalog), so it needs no ffmpeg; suggestShorts reads them for one source asset. A cut is placed in measured quiet, never on a word's time alone:
// engines misplace words (see fillers.ts). Word times only say which pause belongs to which sentence break.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve as presolve } from "node:path";
import { currentWords, supply } from "./analyze.ts";
import { catalogFile, clamp01, pictureFaults, readCatalog, readWords, sampleQuality, transcriptFile, type Samples } from "./catalog.ts";
import { loadCanvas } from "./canvas.ts";
import { withHashes } from "./file-hash.ts";
import { safeName } from "./ingest.ts";
import { allClips, type Dict, EditError, parseTime, resolve as resolveTimes } from "./model.ts";
import { applyOps } from "./ops.ts";
import { subjectJob } from "./ops-vision.ts";
import { outsideProject, staged } from "./portable.ts";
import { missingFor } from "./prepare.ts";
import { CAPTION_DEFAULT, CAPTION_PRESETS } from "./presets.ts";
import { Project } from "./project.ts";
import { copyFile, ensureDir, ensureRoot, lexists, writeFileWhenFree } from "./safe-write.ts";
import { presetSize } from "./schema.ts";
import { compute, FACE_MODEL, modelCached, visionEngine } from "./vision.ts";
import { ENV } from "./sound.ts";

/** longest: a short is far under this, and it bounds how many stretches are weighed */
export const SUGGEST = { min: 15, max: 60, longest: 600, limit: 10, maxLimit: 50 };

/** Seconds. A quiet run shorter than PAUSE is no pause to cut in; a cut keeps a bin away from each edge of its run (the edge bin can hold the end of a
 *  word), and leaves up to LEAD of quiet before speech and TAIL after it. A pause of SENTENCE_PAUSE ends a sentence in words with no punctuation,
 *  LONG_PAUSE in punctuated words (a shorter one there is a pause inside a sentence). SLACK: how far off its sound a word's time may be. DEAD: a pause
 *  this long is dead air. */
const PAUSE = 3 * ENV, LEAD = 0.25, TAIL = 0.3, SENTENCE_PAUSE = 0.45, LONG_PAUSE = 1, SLACK = 0.3, DEAD = 1;
/** dB. A file whose loud parts (95th percentile of its levels) are less than SPAN over its floor (5th) has no measurable pause. Quiet is UNDER the
 *  loud parts, or ABOVE the floor when the floor is higher than that (room noise). */
const SPAN = 10, UNDER = 28, ABOVE = 6;
/** a candidate with this share of its runs of three words already in the better ones says nothing new */
const SAME = 0.5;
/** a shot change this close inside a stretch's start or end shows another shot for a moment */
const SLIVER = 0.5;
const TEXT_MAX = 2000, OPENING_WORDS = 12;
const SENTENCE_END = /[.!?…]["'”’)\]]*$/u;

const r3 = (x: number) => Math.round(x * 1000) / 1000;

type Word = { text: string; start: number; end: number };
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
    if (from >= 0 && (i - from) * ENV >= PAUSE - 1e-9) runs.push({ a: from * ENV, b: i === env.length ? duration : Math.min(duration, i * ENV) });
    from = -1;
  }
  return { level, loud, runs };
}
/** the part of a pause a cut may lie in (the file's own edges need no margin) */
const inside = (r: Pause, duration: number): [number, number] => [r.a <= 0 ? 0 : r.a + ENV, r.b >= duration ? duration : r.b - ENV];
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
const intoSound = (which: "start" | "end", shot: number, sound: number) => {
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
const sliverWarnings = (s: { start: number | null; end: number | null }) => [
  ...(s.start === null ? [] : [`the source changes shot ${s.start.toFixed(2)} s after the start: the shot before shows first`]),
  ...(s.end === null ? [] : [`the source changes shot ${s.end.toFixed(2)} s before the end: the next shot shows`])];

const intoWarning = (which: "start" | "end", into: number) => which === "start"
  ? `the start is ${into.toFixed(2)} s into measured sound, to leave out the shot before: the first word may lose its beginning`
  : `the end is ${into.toFixed(2)} s before the measured sound stops, to leave out the next shot: the last word may lose its ending`;

interface Cut { t: number; measured: boolean; into?: number | null }
/** words[from..to] with where a stretch would cut before and after them */
interface Sentence { from: number; to: number; start: Cut; end: Cut }

function sentencesOf(words: readonly Word[], p: Pauses, duration: number): Sentence[] {
  const n = words.length, mid = (i: number) => (words[i].start + words[i].end) / 2, claimed = new Set<number>(), breaks = new Map<number, Pause | null>();
  /** the unclaimed pause that reaches into [lo, hi] nearest to t (the longer of two as near); runs are in order, so the first is found by bisection */
  const pauseIn = (lo: number, hi: number, t: number) => {
    const away = (r: Pause) => Math.max(0, r.a - t, t - r.b);
    let l = 0, h = p.runs.length;
    while (l < h) { const m = (l + h) >> 1; if (p.runs[m].b <= lo) l = m + 1; else h = m; }
    let best = -1;
    for (let k = l; k < p.runs.length && p.runs[k].a < hi; k++) if (!claimed.has(k) && (best < 0 || (away(p.runs[k]) - away(p.runs[best]) || p.runs[best].b - p.runs[best].a - (p.runs[k].b - p.runs[k].a)) < 0)) best = k;
    if (best < 0) return null;
    claimed.add(best);
    return p.runs[best];
  };
  const ends = words.map((w) => SENTENCE_END.test(w.text)), punctuated = ends.filter(Boolean).length * 25 >= n;
  for (let i = 0; i + 1 < n; i++) if (ends[i]) breaks.set(i, pauseIn(mid(i) - SLACK, mid(i + 1) + SLACK, (words[i].end + words[i + 1].start) / 2));
  const need = punctuated ? LONG_PAUSE : SENTENCE_PAUSE;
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

/** sums of v over [0, i), so a stretch is measured in one subtraction */
const sums = (n: number, v: (i: number) => number) => { const s = new Float64Array(n + 1); for (let i = 0; i < n; i++) s[i + 1] = s[i] + v(i); return s; };

export interface Measures { words: readonly Word[]; env: readonly number[]; duration: number; pictures?: { samples: Samples; step: number } | null; shots?: Shots | null }

/** Ranked, non-overlapping stretches of whole sentences, each between min and max seconds. A heuristic over measures: it knows nothing of meaning. */
export function rankStretches(o: Measures & { min: number; max: number; limit: number }) {
  const words = o.words.map((w) => ({ text: w.text.trim(), start: w.start, end: w.end })).filter((w) => w.text).sort((a, b) => a.start - b.start);
  const warnings: string[] = [], p = pausesOf(o.env, o.duration);
  if (p.level === null) warnings.push("no pause is measurable in this sound (music, noise or nonstop speech): cuts follow word times and may clip a word; listen to each one");
  const S = words.length ? sentencesOf(words, p, o.duration) : [];
  const shots = o.shots ?? { cuts: [], frame: 0 };
  // each sentence's edges leave out a shot change beside them; lengths and measures are of the moved edges
  for (const x of S) {
    const quiet = (t: number) => p.runs.find((r) => t >= r.a && t <= r.b);
    x.start = { ...x.start, ...offShot("start", x.start.t, quiet(x.start.t)?.b ?? words[x.from].start, shots) };
    x.end = { ...x.end, ...offShot("end", x.end.t, quiet(x.end.t)?.a ?? words[x.to].end, shots) };
  }

  const bins = o.env.length, level = p.level ?? p.loud - UNDER;
  const loudN = sums(bins, (i) => (o.env[i] >= level ? 1 : 0)), loudDb = sums(bins, (i) => (o.env[i] >= level ? o.env[i] : 0));
  const isDead = new Uint8Array(bins);
  for (const r of p.runs) if (r.b - r.a >= DEAD) isDead.fill(1, Math.round(r.a / ENV), Math.min(bins, Math.round(r.b / ENV)));
  const dead = sums(bins, (i) => isDead[i]);
  const s = o.pictures?.samples, step = o.pictures?.step ?? 1, frames = s?.luma.length ?? 0;
  const quality = sums(frames, (i) => sampleQuality({ sharp: s!.sharp[i], luma: s!.luma[i], contrast: s!.contrast[i], motion: s!.motion[i] }));
  const faultNames = ["dark", "overexposed", "flat", "blurry"] as const;
  const faultsAt = Array.from({ length: frames }, (_, i) => pictureFaults({ luma: s!.luma[i], contrast: s!.contrast[i], sharp: s!.sharp[i] }).map((f) => f.reason));
  const faults = faultNames.map((name) => sums(frames, (i) => (faultsAt[i].includes(name) ? 1 : 0)));
  const opens = S.map((x) => { const t = words.slice(x.from, x.to + 1).map((w) => w.text).join(" "); return /\?/.test(t) ? "question" : /\d/.test(t) ? "number" : null; });

  const measure = (i: number, j: number) => {
    const a = S[i].start, b = S[j].end, len = b.t - a.t;
    const lo = Math.min(bins, Math.round(a.t / ENV)), hi = Math.min(bins, Math.max(lo, Math.round(b.t / ENV)));
    const f0 = Math.min(frames, Math.floor(a.t / step)), f1 = Math.min(frames, Math.max(f0, Math.ceil(b.t / step)));
    const n = loudN[hi] - loudN[lo], share = (x: Float64Array) => (f1 > f0 ? (x[f1] - x[f0]) / (f1 - f0) : 0);
    const bad = faultNames.map((name, k) => ({ name, share: share(faults[k]) })).filter((x) => x.share >= 0.2);
    const signals = {
      words_per_second: r3((S[j].to - S[i].from + 1) / len),
      speech_db: n ? r3((loudDb[hi] - loudDb[lo]) / n) : null,
      dead_air: r3(hi > lo ? (dead[hi] - dead[lo]) / (hi - lo) : 0),
      picture_quality: f1 > f0 ? r3(share(quality)) : null,
    };
    const unmeasured = (a.measured ? 0 : 1) + (b.measured ? 0 : 1);
    const score = 0.3 * Math.min(1, signals.words_per_second / 2.5) + (opens[i] ? 0.25 : 0) + 0.25 * (signals.picture_quality ?? 0)
      + 0.2 * (signals.speech_db === null ? 0 : clamp01((signals.speech_db - p.loud + 12) / 12))
      - 0.5 * signals.dead_air - 0.1 * unmeasured - 0.3 * Math.max(0, ...bad.map((x) => x.share));
    return { i, j, a, b, score: r3(score), signals, bad };
  };
  const all: ReturnType<typeof measure>[] = [];
  for (let i = 0; i < S.length; i++) for (let j = i; j < S.length; j++) {
    const len = S[j].end.t - S[i].start.t;
    if (len > o.max + 1e-6) break;
    if (len >= o.min - 1e-6) all.push(measure(i, j));
  }
  all.sort((x, y) => y.score - x.score || x.a.t - y.a.t || x.b.t - y.b.t);

  const key = (t: string) => t.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
  /** each sentence's runs of three words (a shorter sentence is one run); counted by sums, so a candidate is checked at once whatever its length */
  const runs = S.map((x) => {
    const w = words.slice(x.from, x.to + 1).map((v) => key(v.text));
    return w.length < 3 ? [w.join(" ")] : w.slice(2).map((v, k) => `${w[k]} ${w[k + 1]} ${v}`);
  });
  const total = sums(S.length, (i) => runs[i].length), said = new Set<string>(), picked: typeof all = [];
  let old = sums(S.length, () => 0);
  for (const c of all) {
    if (picked.length >= o.limit) break;
    if (picked.some((x) => c.i <= x.j && x.i <= c.j) || old[c.j + 1] - old[c.i] >= SAME * (total[c.j + 1] - total[c.i])) continue;
    picked.push(c);
    for (let i = c.i; i <= c.j; i++) for (const v of runs[i]) said.add(v);
    old = sums(S.length, (i) => runs[i].reduce((n, v) => n + (said.has(v) ? 1 : 0), 0));
  }
  if (!picked.length) warnings.push(`no run of whole sentences is ${o.min}-${o.max} s long: change min and max`);

  const candidates = picked.map((c, k) => {
    const said = words.slice(S[c.i].from, S[c.j].to + 1).map((w) => w.text), text = said.join(" "), count = c.j - c.i + 1;
    const reasons = [`${count} whole sentence${count > 1 ? "s" : ""}`, `${c.signals.words_per_second} words per second`,
      ...(opens[c.i] ? [`opens with a ${opens[c.i]}`] : []),
      ...(c.a.measured && c.b.measured && !c.a.into && !c.b.into ? ["both cuts lie in a measured pause"] : []),
      ...(c.signals.picture_quality === null ? [] : [`picture quality ${c.signals.picture_quality} of 1`]),
      ...(c.signals.dead_air > 0 ? [`pauses of ${DEAD} s or more: ${Math.round(c.signals.dead_air * 100)}% of it (lowers the rank)`] : [])];
    const warn = [...(c.a.measured ? [] : ["start is not in a measured pause: it may clip a word"]), ...(c.b.measured ? [] : ["end is not in a measured pause: it may clip a word"]),
      ...(c.a.into ? [intoWarning("start", c.a.into)] : []), ...(c.b.into ? [intoWarning("end", c.b.into)] : []),
      ...sliverWarnings(slivers(c.a.t, c.b.t, shots)),
      ...c.bad.map((x) => `picture ${x.name} in ${Math.round(x.share * 100)}% of it`)];
    return { rank: k + 1, start: c.a.t, end: c.b.t, duration: r3(c.b.t - c.a.t), opening: said.slice(0, OPENING_WORDS).join(" "),
      text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text, sentences: count, score: c.score, reasons, warnings: warn,
      signals: { ...c.signals, opens: opens[c.i], start_in_pause: c.a.measured && !c.a.into, end_in_pause: c.b.measured && !c.b.into, other_shot: slivers(c.a.t, c.b.t, shots), faults: c.bad } };
  });
  return { candidates, warnings };
}

export interface SuggestOpts { asset?: string; min?: number; max?: number; limit?: number }

/** The video asset the shorts come from, with its file. */
function videoAsset(p: Project, asset: string | undefined) {
  const tl = p.load(), videos = Object.keys(tl.assets).filter((id) => tl.assets[id].kind === "video");
  if (asset === undefined && videos.length !== 1) {
    throw new EditError(videos.length ? `the project has ${videos.length} video assets: name one` : "the project has no video asset", videos.length ? "ambiguous_asset" : "not_found",
      videos.length ? `asset: one of ${videos.join(", ")}` : "import the long video first (import_files)");
  }
  const id = asset ?? videos[0];
  if (!Object.hasOwn(tl.assets, id)) throw new EditError(`asset '${id}' not found`, "not_found", `video assets: ${videos.join(", ") || "none"}`);
  const a = tl.assets[id];
  if (a.kind !== "video") throw new EditError(`asset '${id}' is ${a.kind}, not video`, "bad_type", `video assets: ${videos.join(", ") || "none"}`);
  const abs = p.abs(a.path);
  if (!existsSync(abs)) throw new EditError(`the file of asset '${id}' is missing: ${abs}`, "missing_media", "relink_asset to where it is now");
  return { tl, id, a, abs };
}

/** one frame of the source in seconds (30 fps when the file does not say) */
const frameOf = (fps: unknown) => 1 / (Number(fps) > 0 ? Number(fps) : 30);

/** suggest_shorts: ranked candidates of one video asset of the project, from its saved catalog and words. Nothing is analysed or changed here. */
export function suggestShorts(p: Project, o: SuggestOpts = {}) {
  const min = o.min ?? SUGGEST.min, max = o.max ?? SUGGEST.max, limit = o.limit ?? SUGGEST.limit;
  if (!(Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min && max <= SUGGEST.longest)) throw new EditError(`lengths must be seconds with 0 < min <= max <= ${SUGGEST.longest}, got min ${min}, max ${max}`, "bad_value", `e.g. min ${SUGGEST.min}, max ${SUGGEST.max}`);
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= SUGGEST.maxLimit)) throw new EditError(`limit must be a whole number 1..${SUGGEST.maxLimit}`, "bad_value");
  const { tl, id, a, abs } = videoAsset(p, o.asset);
  const ownPicks = "choose stretches yourself: find_moments to look, then make_shorts with your picks";
  if (a.has_audio !== true) throw new EditError(`asset '${id}' has no sound, so no spoken words to suggest from`, "no_speech", ownPicks);
  const cat = readCatalog(p.root, abs), saved = readWords(p.root, abs), index = `run index_moments words=true assets=["${id}"] (CLI: moments index --words --ids ${id}), then ask again`;
  if (!cat?.audio) throw new EditError(`asset '${id}' is not indexed as the file is now`, "not_indexed", index);
  if (!saved) throw new EditError(`asset '${id}' has no saved transcript`, "no_transcript", index);
  if (!saved.words.some((w) => /[\p{L}\p{N}]/u.test(w.text))) throw new EditError(`no spoken words were heard in asset '${id}'`, "no_speech", ownPicks);
  const r = rankStretches({ words: saved.words, env: cat.audio.env, duration: cat.duration, pictures: { samples: cat.samples, step: cat.step }, shots: { cuts: cat.cuts, frame: frameOf(a.fps) }, min, max, limit });
  const labels = (a.moments ?? []) as { start: number; end: number; label: string; by?: string }[];
  return { asset: id, file: basename(a.path), revision: tl.revision, duration: cat.duration, language: saved.language, min, max,
    candidates: r.candidates.map((c) => ({ ...c, labels: labels.filter((m) => m.end > c.start && m.start < c.end) })), warnings: r.warnings,
    ranking: "heuristic over measures only (speech rate and level, an opening question or digit, picture quality; dead air, unmeasured cuts and picture faults lower it); it does not judge meaning, so read the text. Source seconds of the file: timeline edits are not applied",
    next: "make_shorts with the picks you choose as [{start, end, title}] (these candidates or your own stretches)" };
}

// ---------------------------------------------------------------- make: one project per pick

/** maxPicks: as many as suggest can list. length: no shorter than this. window: how far an end is moved to reach a pause. name: folder name bytes. */
export const MAKE = { preset: "shorts", maxPicks: SUGGEST.maxLimit, length: 0.1, window: 1, name: 100 };
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** A title as a folder name every system accepts, "" when nothing of it is left. */
function folderName(title: string) {
  let n = "";
  for (const ch of safeName(title)) { if (Buffer.byteLength(n + ch) > MAKE.name) break; n += ch; }
  n = n.replace(/[. ]+$/, "");
  return DEVICE.test(n) ? `_${n}` : n;
}
const nameKey = (n: string) => n.normalize("NFC").toLowerCase();

export interface Pick { start: number | string; end: number | string; title?: string }
export interface MakeOpts { asset?: string; picks: Pick[]; out: string; preset?: string; captions?: string; signal?: AbortSignal; progress?: (done: number, total: number) => void }
interface Span { start: number; end: number }
interface Planned { title: string; name: string; asked: Span }

function plan(picks: unknown, duration: number): Planned[] {
  if (!Array.isArray(picks) || !picks.length || picks.length > MAKE.maxPicks) throw new EditError(`picks must be a list of 1..${MAKE.maxPicks} stretches`, "bad_value", 'picks: [{"start": 12.5, "end": 47, "title": "..."}] in seconds of the source video');
  const taken = new Set<string>();
  return picks.map((pick: any, i) => {
    const at = `picks[${i}]`;
    if (!pick || typeof pick !== "object" || Array.isArray(pick)) throw new EditError(`${at} must be {start, end, title?}`, "bad_value");
    const unknown = Object.keys(pick).filter((k) => !["start", "end", "title"].includes(k));
    if (unknown.length) throw new EditError(`${at} has unknown field ${unknown.join(", ")}`, "bad_value", "a pick is {start, end, title?}");
    const start = parseTime(pick.start, `${at}.start`), end = parseTime(pick.end, `${at}.end`);
    if (!(start >= 0 && end - start >= MAKE.length - 1e-9 && end <= duration + 1e-3)) throw new EditError(`${at}: ${start}-${end} s is not a stretch of the source (0-${r3(duration)} s, at least ${MAKE.length} s long)`, "bad_value");
    if (pick.title !== undefined && (typeof pick.title !== "string" || !pick.title.trim())) throw new EditError(`${at}.title must be text`, "bad_value", "leave title out to have the folder named by number");
    const title = pick.title?.trim() ?? `short ${i + 1}`, base = folderName(title) || `short ${i + 1}`;
    let name = base;
    for (let n = 2; taken.has(nameKey(name)); n++) name = `${base} ${n}`;
    taken.add(nameKey(name));
    return { title, name, asked: { start, end: Math.min(end, duration) } };
  });
}

/** The asked stretch with each end that would cut into sound moved into the nearest measured pause within MAKE.window (startCut/endCut, the cuts
 *  suggest_shorts makes). An end already in a pause, at a shot change (where suggest_shorts puts one) or at the edge of the file stays. What could not be checked or moved is a warning.
 *  pauses: a string says why nothing could be checked; null, that there is no sound to cut into. */
function settle(asked: Span, pauses: Pauses | string | null, duration: number, shots: Shots): { used: Span; warnings: string[] } {
  if (pauses === null) return { used: asked, warnings: [] };
  if (typeof pauses === "string") return { used: asked, warnings: [pauses] };
  const warnings: string[] = [];
  const move = (which: "start" | "end") => {
    const t = asked[which], cutOf = which === "start" ? startCut : endCut;
    if (which === "start" ? t <= 1e-3 : t >= duration - 1e-3) return t;
    if (pauses.runs.some((r) => { const [lo, hi] = inside(r, duration); return t >= lo - 1e-3 && t <= hi + 1e-3; })) return t;
    const shot = shots.cuts.find(([c]) => (which === "start" ? t - c >= 0 && t - c <= 0.002 : c - t >= 0 && c - t <= shots.frame))?.[0];
    if (shot !== undefined) {
      const pause = pauses.runs.find((r) => (which === "start" ? shot >= r.a && shot <= r.b + ENV : shot >= r.a - ENV && shot <= r.b));
      const into = pause && intoSound(which, shot, which === "start" ? pause.b : pause.a);
      if (!pause) warnings.push(`${which} is at a shot change but not in a measured pause: it may clip a word`);
      else if (into) warnings.push(intoWarning(which, into));
      return t;
    }
    let best: number | null = null;
    for (const r of pauses.runs) { const c = cutOf(r, duration); if (Math.abs(c - t) <= MAKE.window && (best === null || Math.abs(c - t) < Math.abs(best - t))) best = c; }
    if (best === null) warnings.push(`${which} is not in a measured pause and none is within ${MAKE.window} s: it may clip a word`);
    return best ?? t;
  };
  const used = { start: move("start"), end: move("end") };
  if (used.end - used.start < MAKE.length) return { used: asked, warnings: ["the pauses near its ends would leave nothing of it: the times are as asked and may clip a word"] };
  return { used, warnings };
}

type Framing = { mode: "source" | "follow" | "blur"; why: string; subject?: string };
/** place: what was changed from the preset to keep the captions clear; unchecked: why the faces below were not looked at */
type Captions = { preset: string; words: number; place?: Dict; unchecked?: string } | { off: string };
export interface Short { title: string; folder: string; asked: Span; used: Span; duration: number; framing: Framing; captions: Captions; warnings: string[] }

/** make_shorts: one new project per pick in the folder `out`, each playing that stretch of the source file where it is. Each is built whole or not at
 *  all (portable.ts staged); the source project is only read, nothing is transcribed and nothing is rendered. */
export async function makeShorts(p: Project, o: MakeOpts) {
  o.signal?.throwIfAborted();
  const { tl, id, a, abs } = videoAsset(p, o.asset);
  const length = Number(a.video_duration ?? a.duration);
  const planned = plan(o.picks, length);
  const preset = o.preset ?? MAKE.preset, [width, height] = presetSize(preset);
  const captions = o.captions ?? CAPTION_DEFAULT;
  if (captions !== "off" && !Object.hasOwn(CAPTION_PRESETS, captions)) throw new EditError(`unknown caption preset '${captions}'`, "bad_value", `captions: ${Object.keys(CAPTION_PRESETS).join(", ")}, or off`);
  if (typeof o.out !== "string" || !o.out.trim()) throw new EditError("make_shorts needs the folder to write the shorts into", "bad_value", "e.g. /path/to/shorts");
  const out = presolve(o.out);
  outsideProject(p, out, "the shorts");
  const there = lexists(out) ? statSync(out, { throwIfNoEntry: false }) : undefined;
  if (lexists(out) && !there?.isDirectory()) throw new EditError(`${out} is not a folder`, "bad_value", "name a folder for the shorts");
  const existing = new Set(there ? readdirSync(out).map(nameKey) : []), clash = planned.filter((x) => existing.has(nameKey(x.name))).map((x) => x.name);
  if (clash.length) throw new EditError(`${out} already has ${clash.join(", ")}`, "exists", "retitle those picks, or name another folder: nothing is ever overwritten");
  ensureRoot(out); // the last check: makes the folder, or says it cannot be written

  const cat = readCatalog(p.root, abs), words = currentWords(p.root, abs);
  const measured = () => { const m = pausesOf(cat!.audio!.env, cat!.duration); return m.level === null ? "no pause is measurable in this sound: the ends were not moved and may clip a word" : m; };
  const pauses = a.has_audio !== true ? null
    : cat?.audio ? measured()
    : `the ends were not checked against sound: the source is not indexed (index_moments assets=["${id}"], then make the short again, or listen to them)`;
  const noWords = captions === "off" ? "captions off" : a.has_audio !== true ? "the source has no sound"
    : words ? null : `no saved words to caption from${readWords(p.root, abs) ? " that the current transcription engine made" : ""}: run index_moments words=true, then make the short again, or add_captions in it`;
  const rate = Number(a.fps), fps = rate > 0 ? Math.min(rate, 60) : 30;
  const follow = !visionEngine().available ? "uv, which runs the subject detection, is not installed"
    : !modelCached(FACE_MODEL.name) ? "the face model is not downloaded (prepare with allow_download=true gets it)" : null;

  const build = async (x: Planned, folder: string, midway: () => void) => {
    const shots = { cuts: cat?.cuts ?? [], frame: frameOf(a.fps) };
    const { used, warnings } = settle(x.asked, pauses, cat?.duration ?? length, shots);
    warnings.push(...sliverWarnings(slivers(used.start, used.end, shots)));
    let framing: Framing = { mode: "source", why: "the source already has the target shape" }, captioned: Captions = { off: noWords ?? "" };
    await staged(folder, async (tmp) => {
      const q = Project.create(tmp, { width, height, fps, name: x.title });
      q.signal = o.signal;
      midway();
      o.signal?.throwIfAborted();
      // what the source already measured and heard of this file: the short never measures or transcribes it again
      for (const [from, to, has] of [[catalogFile(p.root, abs), catalogFile(q.root, abs), !!cat], [transcriptFile(p.root, abs), transcriptFile(q.root, abs), !!words]] as const) {
        if (!has) continue;
        ensureDir(q.root, dirname(to));
        copyFile(from, to, q.root);
      }
      let next = q.load();
      const apply = async (ops: Dict[]) => { let results: Dict[]; [next, results] = await applyOps(q, next, ops); return results; };
      await apply([{ op: "import_media", path: abs, id }]);
      if (a.moments) next.assets[id].moments = a.moments;
      const same = Math.abs(a.width! / a.height! - width / height) < 0.01;
      await apply([{ op: "add_clip", track: "main", asset: id, in: used.start, duration: r3(used.end - used.start), ...(same ? {} : { fit: follow ? "blur" : "cover" }) }]);
      const clip = [...allClips(next.tracks)].find((c) => c.type === "video")!.id;
      if (!same && follow) framing = { mode: "blur", why: follow };
      else if (!same) {
        const plain = next;
        try {
          await apply([{ op: "auto_reframe", id: clip }]);
          const { jobs } = await withHashes(() => missingFor(q, next), o.signal);
          for (const d of jobs) await compute(d, undefined, o.signal, false, undefined, true); // nothing is fetched: packages uv does not have make this fit blur
          const [result] = await apply([{ op: "auto_reframe", id: clip }]);
          framing = { mode: "follow", why: "the vision engine and face model are here", subject: result.subject };
          warnings.push(...(result.warnings ?? []));
        } catch (e) {
          if (!(e instanceof EditError) || o.signal?.aborted) throw e;
          framing = { mode: "blur", why: `the subject could not be followed: ${e.message}` };
          next = plain;
          await apply([{ op: "update_clip", id: clip, set: { fit: "blur" } }]);
        }
      }
      if (!noWords) {
        supply(q, { kind: "transcribe", path: q.abs(next.assets[id].path), language: undefined, range: undefined }, words!);
        try {
          await apply([{ op: "add_captions", transcribe: id, preset: captions }]);
          const made = [...allClips(next.tracks)].find((c) => c.type === "captions")!;
          // the preset's place knows nothing of the picture: move the captions off the face below and out from under the app UI
          let unchecked: string | undefined;
          if (framing.mode === "source") {
            if (follow) unchecked = follow;
            else {
              try {
                const shown = q.absolutized(resolveTimes(next)), under = [...allClips(shown.tracks)].find((c) => c.id === clip)!;
                await compute(await withHashes(() => subjectJob(null, shown, under, 6, q.root), o.signal), undefined, o.signal, false, undefined, true);
              } catch (e) {
                if (!(e instanceof EditError) || o.signal?.aborted) throw e;
                unchecked = e.message;
              }
            }
          } else if (framing.mode === "blur") unchecked = framing.why;
          await loadCanvas();
          const { clearCaptions } = await import("./compose.ts");
          const placed = await clearCaptions(q.absolutized(resolveTimes(next)), q.root, made.id, o.signal);
          if (placed.set) await apply([{ op: "update_clip", id: made.id, set: placed.set }]);
          if (placed.problems.length) warnings.push(`no place keeps the captions clear: ${placed.problems.join("; ")} (look with preview_frame, then move or restyle them)`);
          captioned = { preset: captions, words: made.words.length, ...(placed.set && { place: placed.set }), ...(unchecked && { unchecked }) };
        } catch (e) {
          if (!(e instanceof EditError) || e.code !== "no_words") throw e;
          captioned = { off: "no saved word falls in this stretch" };
        }
      }
      q.requireValid(next);
      o.signal?.throwIfAborted();
      await writeFileWhenFree(join(q.root, "project.json"), JSON.stringify(next, null, 2), q.root, o.signal);
    });
    return { title: x.title, folder, asked: x.asked, used, duration: r3(used.end - used.start), framing, captions: captioned, warnings } satisfies Short;
  };

  const shorts: Short[] = [], failed: { title: string; asked: Span; error: Dict }[] = [], n = planned.length;
  for (let i = 0; i < n; i++) {
    const x = planned[i];
    try {
      o.signal?.throwIfAborted();
      shorts.push(await build(x, join(out, x.name), () => o.progress?.(i + 0.5, n)));
    } catch (e: any) {
      if (o.signal?.aborted) {
        const unfinished = planned.slice(i).map((v) => v.title);
        throw new EditError(`cancelled: ${shorts.length} of ${n} shorts are finished and kept, ${unfinished.length} were not made`, "aborted", `the finished ones are in ${out}`, undefined, { shorts, failed, unfinished });
      }
      failed.push({ title: x.title, asked: x.asked, error: e instanceof EditError ? e.toJSON() : { code: "internal", message: String(e?.message ?? e) } });
    }
    o.progress?.(i + 1, n);
  }
  if (!shorts.length) throw new EditError(`none of the ${n} shorts could be made: ${failed[0].error.message}`, String(failed[0].error.code), failed[0].error.hint as string | undefined, undefined, { failed });
  return { asset: id, file: basename(a.path), revision: tl.revision, output: out, preset, shorts, failed,
    next: "open each folder as a project (contact_sheet to look, render draft=true to hear it); each is edited on its own and the source project is unchanged" };
}
