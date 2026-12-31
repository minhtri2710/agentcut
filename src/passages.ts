// The speech of a recording as numbered passages (read_speech) and picked ones put on the timeline by those numbers (op add_passages): an edit is chosen
// by what is said, with no seconds to work out. A passage is a sentence where one can be told, else a stretch between measured pauses (sentences.ts, which
// suggest_shorts shares). Numbers belong to one transcript of one version of a file, so a pick names what was read and anything else is refused.
// Reads saved measures only (index_moments words=true): no ffmpeg, and the read changes nothing.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readCatalog, readWords } from "./catalog.ts";
import { type Dict, EditError, type Timeline } from "./model.ts";
import { type Note, note } from "./notes.ts";
import type { OpHelpers } from "./ops.ts";
import { transcriptToken } from "./ops-words.ts";
import type { Project } from "./project.ts";
import type { Asset } from "./schema.ts";
import { endCut, fold, leaveOutShots, type Pauses, pausesOf, type Sentence, sentencesOf, type Shots, slivers, sliverWarnings, startCut, tidy, type Word } from "./sentences.ts";

export const READ = { limit: 50, maxLimit: 200, maxPicks: 100 };
/** seconds: a sentence longer than this (words with no punctuation run for minutes) is divided at its longest pause, or it would be too much to pick from */
const LONG_PASSAGE = 20;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** a refusal the page can say in its own language */
export const refuse = (why: Note, code: string, hint?: string) => new EditError(why.message, code, hint, undefined, { note: why });

/** The asset of one of `kinds` that is meant (the only one, when none is named), with its file. */
export function sourceAsset(p: Project, tl: Timeline, asset: unknown, kinds: readonly string[], none: Note) {
  const named = kinds.join(" or "), ids = Object.keys(tl.assets).filter((id) => kinds.includes(tl.assets[id].kind));
  if (asset === undefined && ids.length !== 1) {
    if (!ids.length) throw refuse(none, "not_found", "import the long recording first (import_files)");
    throw new EditError(`the project has ${ids.length} ${named} assets: name one`, "ambiguous_asset", `asset: one of ${ids.join(", ")}`);
  }
  const id = (asset ?? ids[0]) as string, list = `${named} assets: ${ids.join(", ") || "none"}`;
  if (typeof id !== "string" || !Object.hasOwn(tl.assets, id)) throw new EditError(`asset '${id}' not found`, "not_found", list);
  const a = tl.assets[id];
  if (!kinds.includes(a.kind)) throw new EditError(`asset '${id}' is ${a.kind}, not ${named}`, "bad_type", list);
  const abs = p.abs(a.path);
  if (!existsSync(abs)) throw refuse(note("asset_file_missing", id, abs), "missing_media", "relink_asset to where it is now");
  return { id, a, abs };
}

/** What index_moments saved of one asset's speech, or why there is none to read. without: what to do when the file has no words at all. */
export function savedSpeech(p: Project, id: string, a: Asset, abs: string, without?: string) {
  if (a.has_audio !== true) throw refuse(note("asset_silent", id), "no_speech", without);
  const cat = readCatalog(p.root, abs), saved = readWords(p.root, abs), index = `run index_moments words=true assets=["${id}"] (CLI: moments index --words --ids ${id}), then ask again`;
  if (!cat?.audio) throw refuse(note("not_indexed", id), "not_indexed", index);
  if (!saved) throw refuse(note("no_transcript", id), "no_transcript", index);
  if (!saved.words.some((w) => /[\p{L}\p{N}]/u.test(w.text))) throw refuse(note("no_speech", id), "no_speech", without);
  return { cat, audio: cat.audio, saved };
}

/** A sentence with no punctuation to end it can run for minutes: it is divided at a pause between two of its words, and each part again. The longest
 *  pause in its middle half, else the one nearest its middle, so that pauses all alike (levels come in steps of 1/16 s) still halve it. */
function divide(x: Sentence, words: readonly Word[], p: Pauses, duration: number): Sentence[] {
  const long = x.end.t - x.start.t;
  if (long <= LONG_PASSAGE) return [x];
  const mid = (i: number) => (words[i].start + words[i].end) / 2, centre = (x.start.t + x.end.t) / 2;
  let l = 0, h = p.runs.length;
  while (l < h) { const m = (l + h) >> 1; if ((p.runs[m].a + p.runs[m].b) / 2 < mid(x.from)) l = m + 1; else h = m; }
  let best: { at: number; a: number; b: number; central: boolean; off: number } | null = null;
  for (let i = x.from, k = l; i < x.to; i++) {
    while (k < p.runs.length && (p.runs[k].a + p.runs[k].b) / 2 < mid(i)) k++;
    for (; k < p.runs.length && (p.runs[k].a + p.runs[k].b) / 2 < mid(i + 1); k++) {
      const r = p.runs[k], off = Math.abs((r.a + r.b) / 2 - centre), central = off <= long / 4;
      const longer = best ? r.b - r.a - (best.b - best.a) : 0;
      if (!best || (central !== best.central ? central : central && Math.abs(longer) > 1e-9 ? longer > 0 : off < best.off)) best = { at: i, a: r.a, b: r.b, central, off };
    }
  }
  if (!best) return [x];
  return [...divide({ from: x.from, to: best.at, start: x.start, end: { t: endCut(best, duration), measured: true } }, words, p, duration),
    ...divide({ from: best.at + 1, to: x.to, start: { t: startCut(best, duration), measured: true }, end: x.end }, words, p, duration)];
}

export interface Passage { n: number; text: string; from: number; to: number; start: Sentence["start"]; end: Sentence["end"] }

/** The passages of a transcript over the file's level every 1/16 s. pauses false: none is measurable in this sound, so every edge follows word times. */
export function passagesOf(o: { words: readonly Word[]; env: readonly number[]; duration: number; shots?: Shots | null }) {
  const p = pausesOf(o.env, o.duration);
  const words = tidy(o.words);
  let S = words.length ? sentencesOf(words, p, o.duration) : [];
  S = S.flatMap((x) => divide(x, words, p, o.duration));
  leaveOutShots(S, words, p, o.shots ?? { cuts: [], frame: 0 });
  const passages: Passage[] = S.map((x, i) => ({ n: i + 1, text: words.slice(x.from, x.to + 1).map((w) => w.text).join(" "), ...x }));
  return { passages, pauses: p.level !== null };
}

/** The passages of one asset, with the name a pick of them must give. */
function speechOf(p: Project, tl: Timeline, asset: unknown) {
  const { id, a, abs } = sourceAsset(p, tl, asset, ["video", "audio"], note("no_spoken_asset"));
  const { cat, audio, saved } = savedSpeech(p, id, a, abs);
  const duration = cat.duration, shots = a.kind === "video" ? { cuts: cat.cuts, frame: 1 / (Number(a.fps) > 0 ? Number(a.fps) : 30) } : null;
  const read = passagesOf({ words: saved.words, env: audio.env, duration, shots });
  const transcript = createHash("sha256").update(JSON.stringify([transcriptToken(p.root, abs, saved.words), read.passages.map((x) => [x.from, x.to, x.start.t, x.end.t])])).digest("hex").slice(0, 16);
  return { id, a, duration, shots, transcript, language: saved.language ?? null, ...read };
}

const NOT_WORD = /[^\p{L}\p{M}\p{N}]+/u;
/** The passages a phrase of whole words lies in, one that runs over two of them included. A query typed with no accent finds accented words; one with
 *  accents finds only those. */
export function findPassages(passages: readonly Passage[], query: string): Passage[] {
  const exact = (s: string) => s.normalize("NFC").toLowerCase(), key = fold(query) === exact(query) ? fold : exact;
  const want = key(query).split(NOT_WORD).filter(Boolean);
  if (!want.length) throw new EditError("query has no word to look for", "bad_value", "leave query out to read every passage");
  const said = passages.flatMap((x) => key(x.text).split(NOT_WORD).filter(Boolean).map((w) => ({ w, x })));
  const found = new Set<Passage>();
  for (let i = 0; i + want.length <= said.length; i++) if (want.every((w, k) => said[i + k].w === w)) for (let k = 0; k < want.length; k++) found.add(said[i + k].x);
  return [...found];
}

export interface ReadOpts { asset?: string; query?: string; from?: number; limit?: number }

/** read_speech: a page of one asset's passages, or of those a query finds. Changes nothing. */
export function readSpeech(p: Project, o: ReadOpts = {}) {
  const tl = p.load();
  const count = (v: unknown, name: string, d: number, max: number) => {
    if (v === undefined) return d;
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max) throw new EditError(`${name} must be a whole number from 1 to ${max}`, "bad_value", `e.g. ${name}=${d}`);
    return v as number;
  };
  const from = count(o.from, "from", 1, Number.MAX_SAFE_INTEGER), limit = count(o.limit, "limit", READ.limit, READ.maxLimit);
  if (o.query !== undefined && typeof o.query !== "string") throw new EditError("query must be text", "bad_value");
  const s = speechOf(p, tl, o.asset);
  const all = o.query === undefined ? s.passages : findPassages(s.passages, o.query);
  const rest = all.filter((x) => x.n >= from), page = rest.slice(0, limit);
  return { project: p.root, revision: tl.revision, asset: s.id, transcript: s.transcript, language: s.language, passages_total: s.passages.length,
    ...(o.query !== undefined && { found: all.length }), ...(!s.pauses && { warnings: [note("no_pause_measurable")] }),
    passages: page.map((x) => {
      const unmeasured = (["start", "end"] as const).filter((k) => !x[k].measured);
      return { n: x.n, start: x.start.t, end: x.end.t, seconds: r3(x.end.t - x.start.t), text: x.text, ...(unmeasured.length && { unmeasured }) };
    }),
    next: rest.length > limit ? rest[limit].n : null };
}

interface Pick { first: number; last: number; title?: string; reason?: string }

function readPicks(picks: unknown, total: number): Pick[] {
  const bad = (why: string, hint = 'e.g. picks=[{"first": 4, "last": 6, "title": "...", "reason": "..."}], numbers as read_speech gives them') => new EditError(why, "bad_value", hint);
  if (!Array.isArray(picks) || !picks.length || picks.length > READ.maxPicks) throw bad(`picks must be a list of 1..${READ.maxPicks} passages`);
  const out = picks.map((pick: any, i) => {
    const at = `picks[${i}]`;
    if (!pick || typeof pick !== "object" || Array.isArray(pick)) throw bad(`${at} must be {first, last?, title?, reason?}`);
    const unknown = Object.keys(pick).filter((k) => !["first", "last", "title", "reason"].includes(k));
    if (unknown.length) throw bad(`${at} has unknown field ${unknown.join(", ")}`, "a pick is {first, last?, title?, reason?}");
    const first = pick.first, last = pick.last ?? first;
    if (!(Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last >= first && last <= total))
      throw bad(`${at}: first and last must be passage numbers from 1 to ${total}, first not after last, got ${JSON.stringify(pick.first)} to ${JSON.stringify(last)}`);
    for (const k of ["title", "reason"] as const) if (pick[k] !== undefined && (typeof pick[k] !== "string" || !pick[k].trim())) throw bad(`${at}.${k} must be text`, `leave ${k} out`);
    return { first, last, title: pick.title?.trim(), reason: pick.reason?.trim() } as Pick;
  });
  // said twice in one call is far more often a slip than a wish: the same words go in again with a second call
  out.forEach((x, i) => {
    const j = out.findIndex((y, k) => k < i && x.first <= y.last && y.first <= x.last);
    if (j >= 0) throw bad(`picks[${i}] repeats words of picks[${j}] (passages ${x.first}-${x.last} and ${out[j].first}-${out[j].last})`, "give each passage once; to use the same words twice, call add_passages again for the second time");
  });
  return out;
}

export function registerPassageOps(h: OpHelpers) {
  h.op("add_passages", "Put passages of a recording's speech on the timeline by their numbers, in the order given, in one undo step: read them first (CLI agentcut read-speech, MCP read_speech). A pick is {first, last?, title?, reason?}: the passages first..last as one clip, cut in the measured pauses around them; title and reason are kept in the clip's name and note. dry_run shows the clips, their text, lengths and warnings without saving. A warning *_unmeasured says an edge has no pause beside it and may clip a word. Refused: stale_transcript (the file or its words are not the ones read), picks that are empty, outside the list or share a passage.",
    { asset: "asset id, as read (not needed when there is one)", transcript: "the 'transcript' of the passages read", picks: "[{first, last?, title?, reason?}, ...] in play order", track: "default main (voice for an audio asset)" }, async (p, tl, a) => {
      const s = speechOf(p, tl, a.asset);
      if (a.transcript !== s.transcript)
        throw refuse(note("passages_stale", s.id), "stale_transcript", "read them again (agentcut read-speech / read_speech) and pick again");
      const picks = readPicks(a.picks, s.passages.length);
      const track = a.track ?? (s.a.kind === "audio" ? "voice" : "main");
      const warnings: (Note & { pick: number })[] = [], added: Dict[] = [];
      let total = 0;
      for (const [i, pick] of picks.entries()) {
        const { start } = s.passages[pick.first - 1], { end } = s.passages[pick.last - 1], seconds = r3(end.t - start.t);
        if (seconds < 0.1) throw new EditError(`picks[${i}]: passage ${pick.first} has no time of its own to place`, "bad_value", "take it together with the passage beside it");
        const warn = (w: Note) => warnings.push({ pick: i + 1, ...w });
        if (!start.measured) warn(note("start_unmeasured"));
        if (!end.measured) warn(note("end_unmeasured"));
        if (start.into) warn(note("start_into_sound", start.into.toFixed(2)));
        if (end.into) warn(note("end_into_sound", end.into.toFixed(2)));
        if (s.shots) sliverWarnings(slivers(start.t, end.t, s.shots)).forEach(warn);
        const clip = await h.call("add_clip", p, tl, { track, asset: s.id, in: start.t, duration: seconds, ...(pick.title && { name: pick.title }), ...(pick.reason && { note: pick.reason }) });
        total += seconds;
        added.push({ id: clip.id, first: pick.first, last: pick.last, in: start.t, start: clip.start, duration: seconds,
          text: s.passages.slice(pick.first - 1, pick.last).map((x) => x.text).join(" "), ...(pick.title && { title: pick.title }), ...(pick.reason && { reason: pick.reason }) });
      }
      return { asset: s.id, track, clips: added, total_seconds: r3(total), ...(warnings.length && { warnings }) };
    });
}
