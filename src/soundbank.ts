// The person's own sound folders: named once, for every project (the list is kept under AGENTCUT_HOME, it is their choice), and catalogued by
// measuring each audio file on this machine. The measures are kept in the user cache (they can be made again) under each file's version
// (file-stamp.ts), so only new and changed files are measured. Nothing in a folder is ever written, renamed or moved. A measure is never an
// identification: that a file is a whoosh comes only from its name, its subfolder or its tags.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve as presolve, sep } from "node:path";
import * as AN from "./analyze.ts";
import { home } from "./feedback.ts";
import { inp } from "./ffinput.ts";
import { fileStamp } from "./file-stamp.ts";
import { PLAN_MAX_FILES, walkPaths, type PlanItem } from "./ingest.ts";
import { AUDIO_EXT } from "./media.ts";
import { EditError } from "./model.ts";
import { fold, measureSound } from "./moments.ts";
import { run } from "./proc.ts";
import { withLock } from "./project.ts";
import { ensureDir, writeFile, writeFileWhenFree } from "./safe-write.ts";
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
const VERSION = 1, WORKERS = 4;

/** what is measured of one file */
export interface Facts {
  seconds: number; lufs: number | null; peak_db: number; kind: SoundKind; brightness: (typeof BRIGHTNESS)[number]; centroid_hz: number;
  /** seconds into the file of the moment to place: its clear hit (a transient that stands out and dies away), else its loudest sample */
  hit: number; clear_hit: boolean; tempo_bpm: number | null; beats: number | null; tags: Record<string, string>;
}
interface Entry { stamp: string; facts: Facts }
export interface CatalogFile { id: string; path: string; folder: string; name: string; facts: Facts }
export interface Scan { folders: string[]; files: CatalogFile[]; measured: number; reused: number; removed: number; problems: { path: string; status: "unsupported" | "failed"; reason: string }[] }

const listFile = () => join(home(), "sound-folders.json");
const catalogPath = () => join(userCache(), "sounds", "catalog.json");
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

function readCatalog(): Record<string, Entry> {
  try {
    const j = JSON.parse(readFileSync(catalogPath(), "utf8"));
    return j?.version === VERSION && j.files ? j.files : {};
  } catch { return {}; } // none yet, or damaged: it is measured again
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
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) { problems.push({ path: folder, status: "failed", reason: "the folder is not there" }); continue; }
    const items: PlanItem[] = [];
    walkPaths([folder], items, (path, name, bytes) => {
      if (found.length + items.length >= PLAN_MAX_FILES) throw new EditError(`more than ${PLAN_MAX_FILES} files in the sound folders`, "too_large", "name a smaller folder, or the subfolders you use");
      if (basename(path).startsWith(".")) items.push({ source: path, name, bytes, status: "unsupported", reason: "a hidden file" });
      else if (!AUDIO_EXT.has(extname(path).toLowerCase())) items.push({ source: path, name, bytes, status: "unsupported", reason: `not an audio file (${extname(path) || "no extension"})` });
      else found.push({ path, folder, name });
    });
    for (const i of items) problems.push({ path: i.source, status: i.status === "failed" ? "failed" : "unsupported", reason: i.reason! });
  }
  return { problems, found };
}

/** Bring the catalogue up to date: walk every folder as folder import does (symlinks, hidden and unsupported files are reported, too many files
 *  refused), measure the new and changed audio files, forget the removed ones. A file that cannot be measured is reported and tried again next time. */
export async function scanSounds(o: { signal?: AbortSignal; progress?: (done: number, total: number) => void } = {}): Promise<Scan> {
  const folders = soundFolders(), old = readCatalog(), next: Record<string, Entry> = {};
  const { problems, found } = walkFolders(folders);
  let measured = 0, reused = 0, done = 0;
  const files = await AN.pool(WORKERS, found.length, async (i): Promise<CatalogFile | null> => {
    const f = found[i];
    o.signal?.throwIfAborted();
    try {
      const stamp = fileStamp(f.path);
      if (!stamp) return null; // removed meanwhile
      const had = old[f.path]?.stamp === stamp ? old[f.path] : null;
      const facts = had?.facts ?? (await measure(f.path, o.signal));
      if (had) reused++; else measured++;
      next[f.path] = { stamp, facts };
      return { id: createHash("sha256").update(f.path).digest("hex").slice(0, 16), ...f, facts };
    } catch (e: any) {
      o.signal?.throwIfAborted();
      if (e?.code === "missing_dependency") throw e;
      problems.push({ path: f.path, status: "failed", reason: `cannot measure it: ${e?.message ?? e}`.slice(0, 300) });
      return null;
    } finally { o.progress?.(++done, found.length); }
  });
  const removed = Object.keys(old).filter((k) => !next[k]).length;
  if (measured || removed) {
    ensureDir(userCache(), join(userCache(), "sounds"));
    await writeFileWhenFree(catalogPath(), JSON.stringify({ version: VERSION, files: next }), userCache(), o.signal);
  }
  return { folders, files: files.filter((x): x is CatalogFile => !!x), measured, reused, removed, problems };
}

export interface SearchOpts {
  query?: string; kind?: string; brightness?: string; clear_hit?: boolean; min_seconds?: number; max_seconds?: number;
  min_bpm?: number; max_bpm?: number; min_lufs?: number; max_lufs?: number; limit?: number; signal?: AbortSignal;
}
const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Search the catalogue (brought up to date first) by words of the file name, subfolders and tags, and by measured facts: few ranked results, each
 *  with why it matched and the op that places it; the counts say what was left out. */
export async function searchSounds(o: SearchOpts = {}) {
  const limit = o.limit ?? 8;
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw new EditError("limit must be a whole number 1..100", "bad_value");
  if (o.kind !== undefined && !(SOUND_KINDS as readonly string[]).includes(o.kind)) throw new EditError(`unknown kind '${o.kind}'`, "bad_value", `kinds: ${SOUND_KINDS.join(", ")}`);
  if (o.brightness !== undefined && !(BRIGHTNESS as readonly string[]).includes(o.brightness)) throw new EditError(`unknown brightness '${o.brightness}'`, "bad_value", `brightness: ${BRIGHTNESS.join(", ")}`);
  for (const k of ["min_seconds", "max_seconds", "min_bpm", "max_bpm", "min_lufs", "max_lufs"] as const)
    if (o[k] !== undefined && !Number.isFinite(o[k])) throw new EditError(`${k} must be a number`, "bad_value");
  const scan = await scanSounds({ signal: o.signal });
  const terms = words(o.query ?? "");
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
  return {
    folders: scan.folders, catalogued: scan.files.length, total: hits.length, shown: results.length, results,
    measured_now: scan.measured, unsupported: count("unsupported"), failed: count("failed"), problems: scan.problems.slice(0, 10),
    ...(!scan.folders.length ? { hint: "no sound folder is set: the person adds one in the editor's Sounds tab or with 'agentcut sounds add DIR'" }
      : !hits.length ? { hint: scan.files.length ? "nothing fits: use fewer or other words (they match file names, subfolders and tags only) or loosen the limits; add_sound_effect synthesizes a whoosh, riser, pop or hit" : "the folders hold no audio file that could be measured (see problems)" }
        : { place: "place_sound takes at (timeline seconds) and on_beat=true to snap to the music's beat; kind, brightness and hit are measurements, not identifications" }),
  };
}

/** The catalogued file with this id, still a file inside its folder: what the editor may serve. */
export async function soundById(id: string) {
  const f = (await scanSounds()).files.find((x) => x.id === id);
  if (!f || !realpathSync(f.path).startsWith(f.folder + sep)) throw new EditError("that sound is not in the catalogue", "not_found", "search again");
  return f;
}
