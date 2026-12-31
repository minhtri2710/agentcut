// Which stretches of a long recording could stand alone as shorts. rankStretches works on saved measures only (the transcript words and the moment
// catalog), so it needs no ffmpeg; suggestShorts reads them for one source asset. A cut is placed in measured quiet, never on a word's time alone:
// engines misplace words (see fillers.ts). Word times only say which pause belongs to which sentence break.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve as presolve } from "node:path";
import { currentWords, supply } from "./analyze.ts";
import { catalogFile, clamp01, pictureFaults, readCatalog, readWords, sampleQuality, transcriptFile, type Samples } from "./catalog.ts";
import { withHashes } from "./file-hash.ts";
import { safeName } from "./ingest.ts";
import { refuse, savedSpeech, sourceAsset } from "./passages.ts";
import { allClips, type Dict, EditError, parseTime, resolve as resolveTimes } from "./model.ts";
import { type Note, note } from "./notes.ts";
import { applyOps } from "./ops.ts";
import { subjectJob, warningNotes } from "./ops-vision.ts";
import { outsideProject, staged } from "./portable.ts";
import { missingFor } from "./prepare.ts";
import { CAPTION_DEFAULT, CAPTION_PRESETS } from "./presets.ts";
import { Project } from "./project.ts";
import { copyFile, ensureDir, ensureRoot, lexists, writeFileWhenFree } from "./safe-write.ts";
import { presetSize } from "./schema.ts";
import { endCut, inside, intoSound, leaveOutShots, type Pauses, pausesOf, type Shots, slivers, sliverWarnings, sentencesOf, startCut, tidy, UNDER, type Word } from "./sentences.ts";
import { compute, FACE_MODEL, modelCached, visionEngine } from "./vision.ts";
import { ENV } from "./sound.ts";

/** longest: a short is far under this, and it bounds how many stretches are weighed */
export const SUGGEST = { min: 15, max: 60, longest: 600, limit: 10, maxLimit: 50 };

/** Seconds: a pause this long is dead air. */
const DEAD = 1;
/** a candidate with this share of its runs of three words already in the better ones says nothing new */
const SAME = 0.5;
const TEXT_MAX = 2000, OPENING_WORDS = 12;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** sums of v over [0, i), so a stretch is measured in one subtraction */
const sums = (n: number, v: (i: number) => number) => { const s = new Float64Array(n + 1); for (let i = 0; i < n; i++) s[i + 1] = s[i] + v(i); return s; };

export interface Measures { words: readonly Word[]; env: readonly number[]; duration: number; pictures?: { samples: Samples; step: number } | null; shots?: Shots | null }

/** Ranked, non-overlapping stretches of whole sentences, each between min and max seconds. A heuristic over measures: it knows nothing of meaning. */
export function rankStretches(o: Measures & { min: number; max: number; limit: number }) {
  const words = tidy(o.words);
  const warnings: Note[] = [], p = pausesOf(o.env, o.duration);
  if (p.level === null) warnings.push(note("no_pause_measurable"));
  const S = words.length ? sentencesOf(words, p, o.duration) : [];
  const shots = o.shots ?? { cuts: [], frame: 0 };
  leaveOutShots(S, words, p, shots); // lengths and measures are of the moved edges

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
  if (!picked.length) warnings.push(note("no_run", o.min, o.max));

  const candidates = picked.map((c, k) => {
    const said = words.slice(S[c.i].from, S[c.j].to + 1).map((w) => w.text), text = said.join(" "), count = c.j - c.i + 1;
    const reasons = [`${count} whole sentence${count > 1 ? "s" : ""}`, `${c.signals.words_per_second} words per second`,
      ...(opens[c.i] ? [`opens with a ${opens[c.i]}`] : []),
      ...(c.a.measured && c.b.measured && !c.a.into && !c.b.into ? ["both cuts lie in a measured pause"] : []),
      ...(c.signals.picture_quality === null ? [] : [`picture quality ${c.signals.picture_quality} of 1`]),
      ...(c.signals.dead_air > 0 ? [`pauses of ${DEAD} s or more: ${Math.round(c.signals.dead_air * 100)}% of it (lowers the rank)`] : [])];
    const warn = [...(c.a.measured ? [] : [note("start_unmeasured")]), ...(c.b.measured ? [] : [note("end_unmeasured")]),
      ...(c.a.into ? [note("start_into_sound", c.a.into.toFixed(2))] : []), ...(c.b.into ? [note("end_into_sound", c.b.into.toFixed(2))] : []),
      ...sliverWarnings(slivers(c.a.t, c.b.t, shots)),
      ...c.bad.map((x) => note(`picture_${x.name}`, Math.round(x.share * 100)))];
    return { rank: k + 1, start: c.a.t, end: c.b.t, duration: r3(c.b.t - c.a.t), opening: said.slice(0, OPENING_WORDS).join(" "),
      text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text, sentences: count, score: c.score, reasons, warnings: warn,
      signals: { ...c.signals, opens: opens[c.i], start_in_pause: c.a.measured && !c.a.into, end_in_pause: c.b.measured && !c.b.into, other_shot: slivers(c.a.t, c.b.t, shots), faults: c.bad } };
  });
  return { candidates, warnings };
}

export interface SuggestOpts { asset?: string; min?: number; max?: number; limit?: number }

/** The video asset the shorts come from, with its file. */
function videoAsset(p: Project, asset: string | undefined) {
  const tl = p.load();
  return { tl, ...sourceAsset(p, tl, asset, ["video"], note("no_video")) };
}

/** one frame of the source in seconds (30 fps when the file does not say) */
const frameOf = (fps: unknown) => 1 / (Number(fps) > 0 ? Number(fps) : 30);

/** suggest_shorts: ranked candidates of one video asset of the project, from its saved catalog and words. Nothing is analysed or changed here. */
export function suggestShorts(p: Project, o: SuggestOpts = {}) {
  const min = o.min ?? SUGGEST.min, max = o.max ?? SUGGEST.max, limit = o.limit ?? SUGGEST.limit;
  if (!(Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min && max <= SUGGEST.longest)) throw refuse(note("bad_lengths", SUGGEST.longest, min, max), "bad_value", `e.g. min ${SUGGEST.min}, max ${SUGGEST.max}`);
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= SUGGEST.maxLimit)) throw new EditError(`limit must be a whole number 1..${SUGGEST.maxLimit}`, "bad_value");
  const { tl, id, a, abs } = videoAsset(p, o.asset);
  const ownPicks = "choose stretches yourself: find_moments to look, then make_shorts with your picks";
  const { cat, audio, saved } = savedSpeech(p, id, a, abs, ownPicks);
  const r = rankStretches({ words: saved.words, env: audio.env, duration: cat.duration, pictures: { samples: cat.samples, step: cat.step }, shots: { cuts: cat.cuts, frame: frameOf(a.fps) }, min, max, limit });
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
    const time = (k: "start" | "end") => {
      try { return parseTime(pick[k], `${at}.${k}`); } catch (e) { if (!(e instanceof EditError)) throw e; throw refuse(note("pick_time", i + 1), e.code, `${e.message}; ${e.hint}`); }
    };
    const start = time("start"), end = time("end");
    if (!(start >= 0 && end - start >= MAKE.length - 1e-9 && end <= duration + 1e-3)) throw refuse(note("pick_outside", i + 1, start, end, r3(duration), MAKE.length), "bad_value");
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
 *  pauses: a note says why nothing could be checked; null, that there is no sound to cut into. */
function settle(asked: Span, pauses: Pauses | Note | null, duration: number, shots: Shots): { used: Span; warnings: Note[] } {
  if (pauses === null) return { used: asked, warnings: [] };
  if ("code" in pauses) return { used: asked, warnings: [pauses] };
  const warnings: Note[] = [];
  const move = (which: "start" | "end") => {
    const t = asked[which], cutOf = which === "start" ? startCut : endCut;
    if (which === "start" ? t <= 1e-3 : t >= duration - 1e-3) return t;
    if (pauses.runs.some((r) => { const [lo, hi] = inside(r, duration); return t >= lo - 1e-3 && t <= hi + 1e-3; })) return t;
    const shot = shots.cuts.find(([c]) => (which === "start" ? t - c >= 0 && t - c <= 0.002 : c - t >= 0 && c - t <= shots.frame))?.[0];
    if (shot !== undefined) {
      const pause = pauses.runs.find((r) => (which === "start" ? shot >= r.a && shot <= r.b + ENV : shot >= r.a - ENV && shot <= r.b));
      const into = pause && intoSound(which, shot, which === "start" ? pause.b : pause.a);
      if (!pause) warnings.push(note(`${which}_shot_no_pause`));
      else if (into) warnings.push(note(`${which}_into_sound`, into.toFixed(2)));
      return t;
    }
    let best: number | null = null;
    for (const r of pauses.runs) { const c = cutOf(r, duration); if (Math.abs(c - t) <= MAKE.window && (best === null || Math.abs(c - t) < Math.abs(best - t))) best = c; }
    if (best === null) warnings.push(note(`${which}_no_pause_near`, MAKE.window));
    return best ?? t;
  };
  const used = { start: move("start"), end: move("end") };
  if (used.end - used.start < MAKE.length) return { used: asked, warnings: [note("pauses_leave_nothing")] };
  return { used, warnings };
}

type Framing = { mode: "source" | "follow" | "blur"; why: Note; subject?: string };
/** place: what was changed from the preset to keep the captions clear; unchecked: why the faces below were not looked at */
type Captions = { preset: string; words: number; place?: Dict; unchecked?: Note } | { off: Note };
export interface Short { title: string; folder: string; asked: Span; used: Span; duration: number; framing: Framing; captions: Captions; warnings: Note[] }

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
  const measured = () => { const m = pausesOf(cat!.audio!.env, cat!.duration); return m.level === null ? note("ends_unmovable") : m; };
  const pauses = a.has_audio !== true ? null
    : cat?.audio ? measured()
    : note("ends_unchecked", id);
  const noWords = captions === "off" ? note("captions_off") : a.has_audio !== true ? note("source_silent")
    : words ? null : note(readWords(p.root, abs) ? "no_saved_words_engine" : "no_saved_words");
  const rate = Number(a.fps), fps = rate > 0 ? Math.min(rate, 60) : 30;
  const follow = !visionEngine().available ? note("no_uv") : !modelCached(FACE_MODEL.name) ? note("no_face_model") : null;

  const build = async (x: Planned, folder: string, midway: () => void) => {
    const shots = { cuts: cat?.cuts ?? [], frame: frameOf(a.fps) };
    const { used, warnings } = settle(x.asked, pauses, cat?.duration ?? length, shots);
    warnings.push(...sliverWarnings(slivers(used.start, used.end, shots)));
    let framing: Framing = { mode: "source", why: note("framing_same") }, captioned: Captions = { off: noWords ?? note("no_word_here") };
    await staged(folder, async (tmp) => {
      const q = Project.create(tmp, { width, height, fps, name: x.title });
      q.signal = o.signal;
      midway();
      o.signal?.throwIfAborted();
      // what the source already measured and heard of this file: the short never measures or transcribes it again
      for (const [from, to, has] of [[catalogFile(p.root, abs), catalogFile(q.root, abs), !!cat], [transcriptFile(p.root, abs), transcriptFile(q.root, abs), !!words]] as const) {
        if (!has) continue;
        ensureDir(q.root, dirname(to));
        await copyFile(from, to, q.root, o.signal);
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
          framing = { mode: "follow", why: note("framing_follow"), subject: result.subject };
          warnings.push(...(warningNotes.get(result.warnings) ?? []));
        } catch (e) {
          if (!(e instanceof EditError) || o.signal?.aborted) throw e;
          framing = { mode: "blur", why: note("follow_failed", e.message) };
          next = plain;
          await apply([{ op: "update_clip", id: clip, set: { fit: "blur" } }]);
        }
      }
      if (!noWords) {
        supply(q, { kind: "transcribe", path: q.abs(next.assets[id].path), language: undefined, range: undefined }, words!);
        // add_captions places them clear of the face below, from the subject analysis this reads for a source already in shape
        let unchecked: Note | undefined;
        if (framing.mode === "source") {
          if (follow) unchecked = follow;
          else {
            try {
              const shown = q.absolutized(resolveTimes(next)), under = [...allClips(shown.tracks)].find((c) => c.id === clip)!;
              await compute(await withHashes(() => subjectJob(null, shown, under, 6, q.root), o.signal), undefined, o.signal, false, undefined, true);
            } catch (e) {
              if (!(e instanceof EditError) || o.signal?.aborted) throw e;
              unchecked = note("check_failed", e.message);
            }
          }
        } else if (framing.mode === "blur") unchecked = framing.why;
        try {
          const [placed] = await apply([{ op: "add_captions", transcribe: id, preset: captions }]);
          const made = [...allClips(next.tracks)].find((c) => c.type === "captions")!;
          if (placed.unclear) warnings.push(note("captions_unclear", placed.unclear.join("; ")));
          if (placed.unchecked) unchecked ??= note("check_failed", placed.unchecked[0].reason);
          captioned = { preset: captions, words: made.words.length, ...(placed.place && { place: placed.place }), ...(unchecked && { unchecked }) };
        } catch (e) {
          if (!(e instanceof EditError) || e.code !== "no_words") throw e;
          captioned = { off: note("no_word_here") };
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
