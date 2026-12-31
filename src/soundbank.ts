// The person's own sound folders: named once, for every project (the list is kept under AGENTCUT_HOME, it is their choice), and catalogued by
// measuring each audio file on this machine. The measures are kept in the user cache (they can be made again), one file per sound, under that
// sound's version (file-stamp.ts) and written as soon as it is measured, so only new and changed files are measured and a call that is cut short
// loses at most the files it was on. A search stops starting files after SCAN_MS and says how many remain. A claim file keeps two scans off the
// same sound. Nothing in a folder is ever written, renamed or moved. A measure is never an identification: that a file is a whoosh comes only
// from its name, its subfolder or its tags.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve as presolve, sep } from "node:path";
import * as AN from "./analyze.ts";
import { home } from "./feedback.ts";
import { inp } from "./ffinput.ts";
import { fileStamp } from "./file-stamp.ts";
import { PLAN_MAX_FILES, walkPaths, type PlanItem } from "./ingest.ts";
import { AUDIO_EXT } from "./media.ts";
import { EditError } from "./model.ts";
import { measureSound } from "./moments.ts";
import { fold } from "./sentences.ts";
import { run } from "./proc.ts";
import { tryHold, withLock } from "./project.ts";
import { ensureDir, plainArea, removeInArea, writeFile, writeFileWhenFree } from "./safe-write.ts";
import { ENV, HIT_MAX, soundOf, type Audio, type Sound } from "./sound.ts";
import { userCache } from "./user-cache.ts";

export const SOUND_KINDS = ["one_shot", "loop", "music", "bed"] as const;
export type SoundKind = (typeof SOUND_KINDS)[number];
export const BRIGHTNESS = ["low", "mid", "high"] as const;
/** a pulse in a sound at least this long is music; a shorter one is a loop */
const MUSIC_MIN = 8;
/** a sound this short is a one-shot whatever its envelope */
const BLIP = 1.5;
/** a sound no longer than this that comes and goes is a one-shot; a longer one only when it is mostly tail (at most ONE_SHOT_MAX) */
const SHORT = 10, ONE_SHOT_MAX = 30;
/** spectral centroid (Hz, median of the audible windows) under LOW is low, over HIGH high */
const LOW = 800, HIGH = 3000;
const VERSION = 3, WORKERS = 4;
/** a search starts no more files after this long, so that it answers well inside the minute an agent host gives a tool call */
const SCAN_MS = 20_000;

/** what is measured of one file */
export interface Facts {
  seconds: number; lufs: number | null; peak_db: number; kind: SoundKind; brightness: (typeof BRIGHTNESS)[number]; centroid_hz: number;
  /** seconds into the file of the moment to place: its clear hit (a transient that stands out and dies away), else its loudest sample */
  hit: number; clear_hit: boolean; tempo_bpm: number | null; beats: number | null; tags: Record<string, string>;
}
/** what is kept of one version of a file: its path, and its measures or why they could not be made */
type Measured = { stamp: string } & ({ facts: Facts; failed?: never } | { facts?: never; failed: string });
type Entry = { path: string } & Measured;
export interface CatalogFile { id: string; path: string; folder: string; name: string; facts: Facts }
export interface Scan { folders: string[]; files: CatalogFile[]; measured: number; remaining: number; problems: { path: string; status: "unsupported" | "failed"; reason: string }[] }

const listFile = () => join(home(), "sound-folders.json");
const catalogDir = () => join(userCache(), "sounds");
const idOf = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 16);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function soundFolders(): string[] {
  if (!existsSync(listFile())) return [];
  let j: any;
  try { j = JSON.parse(readFileSync(listFile(), "utf8")); } catch { j = null; }
  if (!Array.isArray(j?.folders) || j.folders.some((x: unknown) => typeof x !== "string"))
    throw new EditError(`${listFile()} is not a list of sound folders`, "bad_file", "fix it or delete it, then add the folders again");
  return j.folders;
}

/** Change the list: read, change and write as one step across processes, so that no one's folder is lost. */
function editFolders(change: (folders: string[]) => string[]) {
  ensureDir(home(), home());
  return withLock(join(home(), "sound-folders.lock"), () => {
    const folders = soundFolders(), next = change(folders);
    if (next !== folders) writeFile(listFile(), JSON.stringify({ folders: next }, null, 2), home());
    return next;
  });
}

const absFolder = (path: unknown) => {
  if (typeof path !== "string" || !path.trim()) throw new EditError("a sound folder is a folder path", "bad_value", "e.g. agentcut sounds add ~/Music/sfx");
  return presolve(path.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
};

export async function addSoundFolder(path: unknown) {
  const abs = absFolder(path);
  if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new EditError(`not a folder: ${path}`, "not_found", "give an existing folder, absolute or relative to the current directory");
  const real = realpathSync(abs);
  return editFolders((folders) => {
    const inside = folders.find((f) => f === real || real.startsWith(f + sep) || f.startsWith(real + sep));
    if (inside && inside !== real) throw new EditError(`${real} and the sound folder ${inside} hold each other`, "bad_value", `remove ${inside} first`);
    if (inside) return folders;
    walkFolders([...folders, real]); // too many files: refused now, not by every later search
    return [...folders, real];
  });
}

export async function removeSoundFolder(path: unknown) {
  const abs = absFolder(path), real = existsSync(abs) ? realpathSync(abs) : abs;
  return editFolders((folders) => {
    if (!folders.includes(real)) throw new EditError(`${path} is not one of the sound folders`, "not_found", folders.length ? `they are: ${folders.join(", ")}` : "none is set");
    return folders.filter((f) => f !== real);
  });
}

function readEntry(id: string): Entry | null {
  try {
    const j = JSON.parse(readFileSync(join(catalogDir(), `${id}.json`), "utf8"));
    return j?.version === VERSION && typeof j.path === "string" && (j.facts || typeof j.failed === "string") ? j : null;
  } catch { return null; } // none yet, or damaged: it is measured again
}

/** Drop the entries of files that are no longer in the folders. Under a folder that could not be listed (`unlisted`: a disk unplugged, a share
 *  offline) nothing is known to be gone, so those entries stay. */
function forgetRemoved(ids: Set<string>, unlisted: string[]) {
  const root = plainArea(userCache(), catalogDir());
  if (!root) return;
  for (const name of readdirSync(catalogDir())) {
    if (!/^[0-9a-f]{16}\.json$/.test(name) || ids.has(name.slice(0, 16))) continue;
    const path = unlisted.length ? readEntry(name.slice(0, 16))?.path : undefined;
    if (!path || !unlisted.some((d) => path.startsWith(join(d, sep)))) removeInArea(root, join(catalogDir(), name), Date.now());
  }
}

async function tagsOf(path: string, signal?: AbortSignal) {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "format=duration:format_tags=title,artist,album,genre,comment:stream=codec_type:stream_tags=title", "-of", "json", ...inp(path)], { signal, maxBuffer: 1 << 22 });
  const j = r.status === 0 ? JSON.parse(r.stdout) : null;
  if (!j?.streams?.length) throw new EditError("no sound can be read from it", "bad_media");
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...j.streams[0].tags, ...j.format?.tags })) if (String(v).trim()) tags[k.toLowerCase()] = String(v).trim().slice(0, 200);
  return { tags, duration: Number(j.format?.duration) || 0 };
}

/** one_shot: comes and goes; music: a steady pulse of MUSIC_MIN s or more; loop: a shorter one; bed: sound that goes on with no pulse */
export function kindOf(sound: Sound, a: Audio, seconds: number): SoundKind {
  if (seconds <= BLIP) return "one_shot";
  if (sound.rhythm) return seconds >= MUSIC_MIN ? "music" : "loop";
  const top = Math.max(...a.env), audible = a.env.filter((v) => v > top - 40), sustained = audible.filter((v) => v > top - 12).length / Math.max(1, audible.length);
  const tail = a.env.slice(-Math.round(0.25 / ENV)), dies = tail.reduce((s, v) => s + v, 0) / tail.length < top - 18;
  if (seconds <= SHORT && sustained < 0.8 && (dies || sustained < 0.6)) return "one_shot";
  return seconds <= ONE_SHOT_MAX && dies && sustained < 0.3 ? "one_shot" : "bed";
}

async function measure(path: string, signal?: AbortSignal): Promise<Facts> {
  const { tags, duration } = await tagsOf(path, signal), a = await measureSound(path, signal);
  const seconds = r3(duration || a.env.length * ENV), sound = soundOf(a, seconds), kind = kindOf(sound, a, seconds);
  const heard = a.centroid.filter((_, i) => a.rms[i] >= -50).sort((x, y) => x - y), centroid = heard.length ? heard[heard.length >> 1] : 0;
  const found = seconds <= HIT_MAX ? await AN.hits(path, 0, HIT_MAX, [], signal) : null;
  const clear = found?.hits.length ? found.hits.reduce((b, x) => (x.peak_db > b.peak_db ? x : b)) : null;
  const pulse = sound.rhythm ? await AN.beats(path, signal) : null;
  return {
    seconds, lufs: a.lufs, peak_db: r3(Math.max(...a.peak)), kind, brightness: centroid < LOW ? "low" : centroid > HIGH ? "high" : "mid", centroid_hz: centroid,
    hit: r3(clear?.at ?? found?.loudest ?? 0), clear_hit: !!clear, tempo_bpm: pulse?.tempo_bpm ?? null, beats: pulse?.count ?? null, tags,
  };
}

/** The audio files of the folders, walked as folder import walks them (symlinks, hidden and unsupported files are reported); more than
 *  PLAN_MAX_FILES entries are refused. */
function walkFolders(folders: string[]) {
  const problems: Scan["problems"] = [], found: { path: string; folder: string; name: string }[] = [];
  for (const folder of folders) {
    let there = false, reason = "the folder is not there";
    try { there = !!statSync(folder, { throwIfNoEntry: false })?.isDirectory(); }
    catch (e: any) { reason = `cannot list the folder: ${e?.code ?? e?.message}`; }
    if (!there) { problems.push({ path: folder, status: "failed", reason }); continue; }
    const items: PlanItem[] = [];
    walkPaths([folder], items, (path, name, bytes) => {
      if (found.length + items.length >= PLAN_MAX_FILES) throw new EditError(`more than ${PLAN_MAX_FILES} files in the sound folders`, "too_large", "name a smaller folder, or the subfolders you use");
      if (basename(path).startsWith(".")) items.push({ source: path, name, bytes, status: "unsupported", reason: "a hidden file" });
      else if (!AUDIO_EXT.has(extname(path).toLowerCase())) items.push({ source: path, name, bytes, status: "unsupported", reason: `not an audio file (${extname(path) || "no extension"})` });
      else found.push({ path, folder, name });
    });
    for (const i of items) problems.push({ path: i.source, status: i.status === "failed" ? "failed" : "unsupported", reason: i.reason! });
  }
  // the only failures of a walk are folders that could not be listed: first, so that a short list of problems still names them
  problems.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  return { problems, found, unlisted: problems.filter((p) => p.status === "failed").map((p) => p.path) };
}

/** Bring the catalogue toward the folders: walk each as folder import does (symlinks, hidden and unsupported files are reported, too many files
 *  refused), forget the removed files, and measure the new and changed ones, those the words of `first` name ahead of the rest. No file is started
 *  after budget_ms, save the WORKERS first ones, so that every call gets further. A file that cannot be measured is reported, and tried again
 *  once every other file has had its turn. */
export async function scanSounds(o: { signal?: AbortSignal; budget_ms?: number; first?: string[] } = {}): Promise<Scan> {
  const until = performance.now() + (o.budget_ms ?? SCAN_MS);
  const folders = soundFolders();
  const { problems, found, unlisted } = walkFolders(folders);
  const all = found.map((f) => ({ id: idOf(f.path), ...f }));
  forgetRemoved(new Set(all.map((f) => f.id)), unlisted);
  const files: CatalogFile[] = [], fresh: typeof all = [], failedBefore: typeof all = [], claimed: typeof all = [];
  let measured = 0, started = 0, remaining = 0;
  const failed = (path: string, reason: string) => problems.push({ path, status: "failed", reason });
  for (const f of all) {
    const stamp = fileStamp(f.path), had = readEntry(f.id);
    if (!stamp) continue; // removed meanwhile
    if (had?.stamp !== stamp) fresh.push(f);
    else if (had.facts) files.push({ ...f, facts: had.facts });
    else failedBefore.push(f);
  }
  const named = (f: { name: string }) => Number(!!o.first?.length && o.first.every((t) => fold(f.name).includes(t)));
  fresh.sort((a, b) => named(b) - named(a));
  if (fresh.length || failedBefore.length) ensureDir(userCache(), catalogDir());

  const one = async (f: (typeof all)[number], anyway: boolean) => {
    o.signal?.throwIfAborted();
    const stamp = fileStamp(f.path);
    if (!stamp) return;
    const late = started >= WORKERS && performance.now() >= until;
    const release = late ? null : tryHold(join(catalogDir(), `${f.id}.claim`));
    try {
      const had = readEntry(f.id), now = had?.stamp === stamp ? had : null; // another scan may have done it meanwhile
      if (now?.facts) { files.push({ ...f, facts: now.facts }); return; }
      if (late) { if (now) failed(f.path, now.failed!); else remaining++; return; }
      if (!release && !anyway) { claimed.push(f); return; } // another scan is on it: see again at the end
      started++;
      let entry: Measured;
      try { entry = { stamp, facts: await measure(f.path, o.signal) }; }
      catch (e: any) {
        o.signal?.throwIfAborted();
        if (e?.code === "missing_dependency") throw e;
        entry = { stamp, failed: `cannot measure it: ${e?.message ?? e}`.slice(0, 300) };
      }
      await writeFileWhenFree(join(catalogDir(), `${f.id}.json`), JSON.stringify({ version: VERSION, path: f.path, ...entry }), userCache()); // no signal: what is measured is kept
      if (entry.facts) { measured++; files.push({ ...f, facts: entry.facts }); }
      else failed(f.path, entry.failed);
    } finally { await release?.(); }
  };
  const queue = [...fresh, ...failedBefore];
  await AN.pool(WORKERS, queue.length, (i) => one(queue[i], false));
  await AN.pool(WORKERS, claimed.length, (i) => one(claimed[i], true));
  return { folders, files, measured, remaining, problems };
}

export interface SearchOpts {
  query?: string; kind?: string; brightness?: string; clear_hit?: boolean; min_seconds?: number; max_seconds?: number;
  min_bpm?: number; max_bpm?: number; min_lufs?: number; max_lufs?: number; limit?: number; signal?: AbortSignal;
  /** how long this call may go on starting files (the editor asks in short turns, to show the progress); SCAN_MS when absent */
  budget_ms?: number;
}
const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Search the catalogue (brought up to date first, as far as the call's time goes) by words of the file name, subfolders and tags, and by measured facts: few ranked results, each
 *  with why it matched and the op that places it; the counts say what was left out. */
export async function searchSounds(o: SearchOpts = {}) {
  const limit = o.limit ?? 8;
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw new EditError("limit must be a whole number 1..100", "bad_value");
  if (o.kind !== undefined && !(SOUND_KINDS as readonly string[]).includes(o.kind)) throw new EditError(`unknown kind '${o.kind}'`, "bad_value", `kinds: ${SOUND_KINDS.join(", ")}`);
  if (o.brightness !== undefined && !(BRIGHTNESS as readonly string[]).includes(o.brightness)) throw new EditError(`unknown brightness '${o.brightness}'`, "bad_value", `brightness: ${BRIGHTNESS.join(", ")}`);
  for (const k of ["min_seconds", "max_seconds", "min_bpm", "max_bpm", "min_lufs", "max_lufs"] as const)
    if (o[k] !== undefined && !Number.isFinite(o[k])) throw new EditError(`${k} must be a number`, "bad_value");
  const terms = words(o.query ?? "");
  const scan = await scanSounds({ signal: o.signal, budget_ms: o.budget_ms, first: terms });
  const within = (v: number | null, min?: number, max?: number) => (min === undefined && max === undefined) || (v !== null && v >= (min ?? -Infinity) && v <= (max ?? Infinity));
  const hits: { f: CatalogFile; score: number; why: string[] }[] = [];
  for (const f of scan.files) {
    const x = f.facts;
    if ((o.kind && x.kind !== o.kind) || (o.brightness && x.brightness !== o.brightness) || (o.clear_hit !== undefined && x.clear_hit !== o.clear_hit)) continue;
    if (!within(x.seconds, o.min_seconds, o.max_seconds) || !within(x.tempo_bpm, o.min_bpm, o.max_bpm) || !within(x.lufs, o.min_lufs, o.max_lufs)) continue;
    const stem = f.name.split("/"), name = stem.pop()!.replace(/\.[^.]*$/, "");
    const fields: [string, number, string][] = [["name", 1, fold(name)], ["folder", 0.6, fold(stem.join(" "))], ...Object.entries(x.tags).map(([k, v]): [string, number, string] => [`tag ${k}`, 0.6, fold(v)])];
    let score = 0;
    const why: string[] = [];
    const all = terms.every((t) => {
      const best = fields.map(([field, weight, text]) => ({ field, weight: words(text).includes(t) ? weight : text.includes(t) ? weight * 0.7 : 0 })).reduce((b, y) => (y.weight > b.weight ? y : b));
      if (!best.weight) return false;
      score += best.weight; why.push(`'${t}' in the ${best.field}`);
      return true;
    });
    if (all) hits.push({ f, score, why });
  }
  hits.sort((a, b) => b.score - a.score || Number(b.f.facts.clear_hit) - Number(a.f.facts.clear_hit) || (a.f.path < b.f.path ? -1 : 1));
  const results = hits.slice(0, limit).map(({ f, score, why }) => {
    const { tags, centroid_hz, hit, clear_hit, ...facts } = f.facts, bed = f.facts.kind === "music" || f.facts.kind === "bed";
    return {
      id: f.id, name: f.name, path: f.path, ...facts, ...(Object.keys(tags).length ? { tags } : {}), hit: { at: hit, clear: clear_hit }, score: r3(score), why,
      op: bed ? { op: "add_clip", track: "music", src: f.path, until_end: true, fade_out: 1.5 } : { op: "place_sound", src: f.path },
    };
  });
  const count = (s: "unsupported" | "failed") => scan.problems.filter((p) => p.status === s).length;
  const place = "place_sound takes at (timeline seconds) and on_beat=true to snap to the music's beat; kind, brightness and hit are measurements, not identifications";
  const hint = !scan.folders.length ? "no sound folder is set: the person adds one in the editor's Sounds tab or with 'agentcut sounds add DIR'"
    : scan.remaining ? `${scan.remaining} file${scan.remaining > 1 ? "s are" : " is"} not measured yet, so this covers only the ${scan.files.length} that ${scan.files.length === 1 ? "is" : "are"}: call again to measure more (finished ones are kept)${hits.length ? `. ${place}` : ""}`
    : hits.length ? place
    : scan.files.length ? "nothing fits: use fewer or other words (they match file names, subfolders and tags only) or loosen the limits; add_sound_effect synthesizes a whoosh, riser, pop or hit"
    : "the folders hold no audio file that could be measured (see problems)";
  return {
    folders: scan.folders, catalogued: scan.files.length, remaining: scan.remaining, total: hits.length, shown: results.length, results,
    measured_now: scan.measured, unsupported: count("unsupported"), failed: count("failed"), problems: scan.problems.slice(0, 10), hint,
  };
}

/** The catalogued file with this id, still a file inside its folder: what the editor may serve. Measures nothing. */
export function soundById(id: string): CatalogFile {
  const f = walkFolders(soundFolders()).found.find((x) => idOf(x.path) === id), facts = f && readEntry(id)?.facts;
  if (!f || !facts || !realpathSync(f.path).startsWith(f.folder + sep)) throw new EditError("that sound is not in the catalogue", "not_found", "search again");
  return { id, ...f, facts };
}
