// Edit operations. Every op is {"op": name, ...args}; batches are atomic (applied to a copy).
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve as presolve } from "node:path";
import * as AN from "./analyze.ts";
import { hashFile, type HashScope, hashScope, NeedsHash } from "./file-hash.ts";
import { loadCanvas } from "./canvas.ts";
import { AUDIO_EXT, probe } from "./media.ts";
import {
  allClips, ANIMATABLE, type Asset, CLIP_PREFIX, CLIP_TYPES, type Clip, DEFAULT_TRACKS, dropLengthRules, lengthRuled, placeRuled, retarget, SETTINGS_FIELDS, clipDur, clipEnd, clipStart, deepMerge, type Dict, EditError, stretchedSounds, isProtoKey, plainKey, refuseProtoKeys, refuseUnknown, EFFECTS, effectKeys, fieldsFor, findClip, findTrack, linkedAudio, newId, TRACK_FIELDS,
  normAnim, PAIR, transitionOf, parseTime, PRESETS, reposition, presetSize, playedCut, resolve, ROLES, round6, SCHEMA_VERSION, soleAudio, sourceLen, suggest, type Timeline, totalDuration, lengthTarget, type Track, TRANSITIONS, unfollow, computedDuration, ownDuration, hasSourceTime, wordsOnTimeline,
} from "./model.ts";
import { CAPTION_DEFAULT, CAPTION_PRESETS, expandPreset, TEMPLATES } from "./presets.ts";
import type { Project } from "./project.ts";
import { copyFileToFree, lexists } from "./safe-write.ts";
import { captionWords, scriptToWords } from "./captions.ts";
import { own } from "./own.ts";
import { isPinned } from "./pin.ts";
import { speedIntegral } from "./anim.ts";
import { DEFAULT_FILLERS, planFillerCuts } from "./fillers.ts";
import { blendsFrom, blendStart, playsFrom, TRANSITION_SECONDS, transitionSpan } from "./pair.ts";
import { playsForward } from "./playback.ts";
import { normWord, registerEditOps, scaleKfs, shiftKfs } from "./ops-edit.ts";
import { piecesAfter, registerRestoreOps, shiftPieces } from "./ops-restore.ts";
import { fillerList, registerWordOps } from "./ops-words.ts";
import { registerPassageOps } from "./passages.ts";
import { registerCompoundOps } from "./ops-compound.ts";
import { registerAudioOps } from "./ops-audio.ts";
import { registerColorOps } from "./ops-color.ts";
import { registerDirectionOps } from "./ops-direction.ts";
import { registerVisionOps, smoothReport } from "./ops-vision.ts";
import { digestOf } from "./motion.ts";
import { registerMotionOps } from "./ops-motion.ts";
import { registerZoomOps } from "./zoom.ts";

const PREFIX: Record<string, string> = CLIP_PREFIX;
type OpFn = (p: Project, tl: Timeline, a: Dict) => Dict | Promise<Dict>;
export const OPS: Record<string, { fn: OpFn; doc: string; args: Dict }> = {};
/** The argument names an op declares: a key "a|b" declares both; "..." makes the op open (any key, which the op checks itself). */
type ArgNames<K extends string> = K extends `${infer H}|${infer T}` ? H | ArgNames<T> : K;
type OpArgs<A> = "..." extends keyof A ? Dict : { [K in ArgNames<keyof A & string>]?: any };
/** `a` is typed from the declared args, so reading an undeclared key is a compile error. */
const op = <A extends Dict>(name: string, doc: string, args: A, fn: (p: Project, tl: Timeline, a: OpArgs<A>) => Dict | Promise<Dict>) => { OPS[name] = { fn: fn as OpFn, doc, args }; };

/** The names op `name` declares ("a|b" is both). "..." is not a name: it marks an op that checks the rest itself. */
const argNames = (name: string) => Object.keys(OPS[name].args).flatMap((k) => k.split("|")).filter((k) => k !== "...");

const absPath = (p: string) => presolve(p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));

/** "3", "2.5s", "end", "end-2" (relative to the current end of the timeline) */
function parseAt(tl: Timeline, v: unknown): number {
  if (typeof v === "string") {
    const m = /^end\s*([+-]\s*[\d.]+\s*s?)?$/i.exec(v.trim());
    if (m) { resolve(tl); return Math.max(0, totalDuration(tl) + (m[1] ? parseTime(m[1].replace(/\s/g, "").replace(/^\+/, "")) : 0)); }
  }
  return parseTime(v, "at");
}

// ---------------------------------------------------------------- media
/** The existing file `path` names: absolute, or relative to the current directory or the project. */
function mediaSource(p: Project, path: string): string {
  let src = absPath(path);
  if (!existsSync(src) && existsSync(join(p.root, path))) src = join(p.root, path);
  if (!existsSync(src)) throw new EditError(`file not found: ${path}`, "not_found", "use an absolute path, or a path relative to the current directory or the project folder");
  return src;
}

/** The asset record of the media file `src`, probed first so that a file that is not media leaves nothing in media/; copy puts it into media/ (staged, dropped with a batch that is not saved). */
async function mediaRecord(p: Project, src: string, copy: boolean): Promise<Asset> {
  const info = (await probe(src));
  if (copy) {
    const name = (i: number) => join(p.root, "media", i ? `${basename(src, extname(src))}-${i}${extname(src)}` : basename(src));
    const copied = (f: string) => lstatSync(f, { throwIfNoEntry: false })?.isFile() === true && sameFile(f, src); // a symlink at the destination is not a copy
    let i = 0;
    while (lexists(name(i)) && !copied(name(i))) i++;
    const dst = copied(name(i)) ? name(i) : p.stage(await copyFileToFree(src, name, p.root, p.signal));
    src = dst;
    if (p.copies) p.copies.set(p.rel(dst), (await hashFile(dst, p.signal, true)).sha); // a batch bound to a review: the bytes it copied, not only what the probe says of them
  }
  info.path = p.rel(src);
  return info;
}

/** The same file: one path, or one device and inode (a linked folder, a hard link, a case-insensitive volume). A file that cannot be read is compared by path alone. */
export function sameFile(x: string, y: string): boolean {
  if (x === y) return true;
  try { const a = statSync(x, { bigint: true }), b = statSync(y, { bigint: true }); return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev; } catch { return false; }
}

/** Lowercase letters NFD does not split into a base and a mark; any other character outside a-z0-9 becomes `_`. */
const SLUG_LETTERS: Record<string, string> = { đ: "d", ł: "l", ø: "o", ß: "ss", æ: "ae", œ: "oe" };
const slug = (name: string) => name.toLowerCase().replace(/[đłøßæœ]/g, (c) => SLUG_LETTERS[c]).normalize("NFD").replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 24);

async function importAsset(p: Project, tl: Timeline, path: string, id?: string, copy = false): Promise<string> {
  if (id) plainKey(id);
  const src = mediaSource(p, path);
  for (const [k, a] of Object.entries(tl.assets)) if (sameFile(presolve(p.abs(a.path)), src)) {
    if (id && id !== k) throw new EditError(`${path} is already imported as asset '${k}'`, "exists", `use id '${k}', or omit id`);
    return k;
  }
  const info = (await mediaRecord(p, src, copy));
  if (!id) {
    const base = slug(basename(src, extname(src))) || "asset";
    id = base;
    for (let n = 2; isProtoKey(id) || Object.hasOwn(tl.assets, id); n++) id = `${base}_${n}`; // a file named prototype.* must not give a key a timeline refuses
  } else if (Object.hasOwn(tl.assets, id)) throw new EditError(`asset id '${id}' already exists`, "exists");
  tl.assets[id] = info;
  return id;
}

op("import_media", "Import a media file (video/image/audio/Lottie .json) as an asset. Returns id + probe info.",
  { path: "file path (required)", id: "asset id", copy: "copy into project media/ (false)" },
  async (p, tl, a) => { const id = (await importAsset(p, tl, a.path, a.id, !!a.copy)); const { path, ...rest } = tl.assets[id]; return { asset: id, ...rest }; });

op("relink_asset", "Point an asset at another file (it moved, or was replaced) and probe it again. The new file must be the same kind (video, image, audio, lottie), else bad_type: import_media it and update_clip each clip. Returns the new probe and `changed` ({field: {old, new}}), and `recheck`: clips whose auto_reframe focus or track_to x/y keyframes may come from the old picture (run those ops again; nothing is changed or deleted). The old file is never removed, so undo restores the old record. The clips are kept as they are; captions made from a transcript of the old file keep their timings.",
  { id: "asset id (required)", path: "the new file (required)", copy: "copy into project media/ (false)" },
  async (p, tl, a) => {
    if (!own(tl.assets, a.id)) throw new EditError(`asset '${a.id}' not found`, "not_found");
    const src = mediaSource(p, a.path);
    for (const [k, x] of Object.entries(tl.assets)) if (k !== a.id && sameFile(presolve(p.abs(x.path)), src)) throw new EditError(`${a.path} is already imported as asset '${k}'`, "exists", `use id '${k}' on the clips, or remove_asset id=${k} first`);
    const old = tl.assets[a.id], info = (await mediaRecord(p, src, !!a.copy));
    if (info.kind !== old.kind) throw new EditError(`asset '${a.id}' is ${old.kind}, the new file is ${info.kind}`, "bad_type", "import_media the new file, then update_clip each clip");
    const labels = Array.isArray(old.moments) ? old.moments.length : 0; // they name times of the old file
    tl.assets[a.id] = info;
    const changed: Dict = {};
    for (const k of new Set([...Object.keys(old), ...Object.keys(info)])) if (JSON.stringify(old[k]) !== JSON.stringify(info[k])) changed[k] = { old: old[k], new: info[k] };
    const clips = [...allClips(tl.tracks)], mine = new Set(clips.filter((c) => c.asset === a.id).map((c) => c.id)), why = new Map<string, string[]>();
    const flag = (c: Clip, reason: string) => why.set(c.id, [...(why.get(c.id) ?? []), reason]);
    for (const c of clips) {
      if (mine.has(c.id) && (c.focus || c.keyframes?.focus_x || c.keyframes?.focus_y)) flag(c, "focus may come from the old picture (auto_reframe, add_zoom)");
      if (c.attach_to && mine.has(c.attach_to) && (c.keyframes?.x || c.keyframes?.y)) flag(c, "x/y keyframes may follow the old picture (track_to)");
      if (c.attach_to && mine.has(c.attach_to) && isPinned(c)) flag(c, "its corners may lie on a surface of the old picture");
    }
    const recheck = [...why].map(([id, r]) => ({ id, reason: r.join("; ") }));
    const { path, ...rest } = info;
    return { asset: a.id, ...rest, changed, recheck, ...(labels ? { dropped_moments: labels } : {}) };
  });

op("remove_asset", "Remove an asset (force=true also removes clips using it).", { id: "asset id", force: "bool" }, (p, tl, a) => {
  if (!own(tl.assets, a.id)) throw new EditError(`asset '${a.id}' not found`, "not_found");
  const users = [...allClips(tl.tracks)].filter((c) => c.asset === a.id).map((c) => c.id); // incl. clips inside compounds
  if (users.length && !a.force) throw new EditError(`asset '${a.id}' is used by ${users.join(", ")}`, "in_use", "remove those clips or pass force=true");
  const unlinked: string[] = [];
  const strip = (tracks: Track[]) => { // followers of a removed clip (same level) keep their last length
    const gone = new Set<string>();
    for (const t of tracks) t.clips = t.clips.filter((c) => { if (c.asset !== a.id) return true; gone.add(c.id); return false; });
    unlinked.push(...unfollow(tracks.flatMap((t) => t.clips), (id) => gone.has(id)));
    for (const t of tracks) for (const c of t.clips) if (c.type === "compound") strip(c.tracks ?? []);
  };
  strip(tl.tracks);
  delete tl.assets[a.id];
  return { removed: a.id, removed_clips: users, unlinked_durations: unlinked };
});

// ---------------------------------------------------------------- settings / tracks
op("set_settings", "Change canvas/output settings. effects: whole-frame effects (letterbox, grain, vignette...).",
  { preset: Object.keys(PRESETS).join("|"), width: "px", height: "px", fps: "n", background: "colour", duration: "s|null", loudness: "LUFS|null", motion_blur: "true|false (off by default): 180 degree shutter blur of what the edit moves", loop_playback: "true|false (off by default): meant to play on repeat, so review checks the loop point", sample_rate: "Hz (48000)", effects: "list", name: "project name" },
  (p, tl, a) => {
    const st = tl.settings;
    if (a.preset) [st.width, st.height] = presetSize(a.preset); // width and height given with it are set below and win
    for (const k of Object.keys(SETTINGS_FIELDS)) if (k in a) st[k] = (a as Dict)[k];
    if (a.name) tl.name = a.name;
    return { settings: st };
  });

/** What a track op may carry: its declared names and every track field except the clips (those are added with add_clip). */
const trackKeys = (name: string) => [...new Set([...argNames(name), ...Object.keys(TRACK_FIELDS).filter((k) => k !== "clips")])];

function addTrack(tl: Timeline, a: Dict): { track: string; index: number } {
  refuseUnknown(Object.keys(a), trackKeys("add_track"), "add_track"); // the args are copied key by key, so a "_" key is not saved
  const id = a.id || newId(tl, "track");
  if (tl.tracks.some((t) => t.id === id)) throw new EditError(`track '${id}' already exists`, "exists");
  const tr: Track = { id, kind: a.kind ?? "video", clips: [] };
  for (const k of Object.keys(TRACK_FIELDS)) if (!(k in tr) && k in a) tr[k] = a[k];
  let idx: number;
  if (a.above) idx = tl.tracks.indexOf(findTrack(tl, a.above)) + 1;
  else if (a.below) idx = tl.tracks.indexOf(findTrack(tl, a.below));
  else if (a.index !== undefined) idx = +a.index;
  else if (tr.kind === "audio") idx = tl.tracks.length;
  else idx = Math.max(0, ...tl.tracks.map((t, i) => ((t.kind ?? "video") !== "audio" ? i + 1 : 0)));
  tl.tracks.splice(idx, 0, tr);
  return { track: id, index: idx };
}

op("add_track", "Add a track. Later tracks draw on top.",
  { id: "track id", kind: "video|audio", magnetic: "bool", role: ROLES.join("|"), duck: "dB", index: "position", above: "track id", below: "track id", "...": "any other track field (volume, muted, hidden, name, audio processing)" },
  (_p, tl, a) => addTrack(tl, a));

/** The fields an update op writes: `set`, or the other arguments (shorthand). Both at once is refused, so one never silently wins. */
function patchOf(a: Dict, name: string): Dict {
  if (a.set === undefined) return Object.fromEntries(Object.entries(a).filter(([k]) => k !== "id"));
  const extra = Object.keys(a).filter((k) => k !== "id" && k !== "set");
  if (extra.length) throw new EditError(`${name}: '${extra[0]}' is passed next to set`, "bad_arg", "pass the fields in set, or directly, not both", `.${extra[0]}`);
  if (!a.set || typeof a.set !== "object" || Array.isArray(a.set)) throw new EditError(`${name}: set must be an object of fields`, "bad_arg", undefined, ".set");
  return { ...a.set };
}
/** The patch keys that must be known fields. A null for a field the target already holds only deletes it, which stays possible for a field that has become invalid. */
const keysToSet = (patch: Dict, target: Dict) => Object.keys(patch).filter((k) => !(patch[k] === null && k in target));

op("update_track", "Update track properties (set: {...}, or pass the fields directly). magnetic=true is refused while the track holds an attached clip (attached_magnetic).", { id: "track id", set: "fields", "...": "track fields (instead of set)" }, (p, tl, a) => {
  const tr = findTrack(tl, a.id);
  const patch = patchOf(a, "update_track");
  refuseUnknown(keysToSet(patch, tr), trackKeys("update_track"), "update_track", { kind: "field", stored: true });
  deepMerge(tr, patch);
  if (patch.magnetic) for (const x of tr.clips) refuseAttachedMagnetic(x, tr);
  return { track: tr.id };
});
op("remove_track", "Delete a track and its clips.", { id: "track id" }, (p, tl, a) => {
  const tr = findTrack(tl, a.id);
  tl.tracks.splice(tl.tracks.indexOf(tr), 1);
  const gone = new Set(tr.clips.map((c) => c.id));
  return { removed: tr.id, clips: [...gone], unlinked_durations: unfollow(tl.tracks.flatMap((t) => t.clips), (id) => gone.has(id)) };
});
op("move_track", "Reorder a track (draw order).", { id: "track id", index: "new index" }, (p, tl, a) => {
  const tr = findTrack(tl, a.id);
  tl.tracks.splice(tl.tracks.indexOf(tr), 1);
  tl.tracks.splice(+a.index, 0, tr);
  return { track: tr.id, index: tl.tracks.indexOf(tr) };
});

// ---------------------------------------------------------------- clips
const ADD_META = new Set(["op", "track", "at", "index", "after", "before", "end", "type", "id", "src"]);
/** What add_clip takes: its declared names and the clip fields (of one type, or of any before the type is known). A clip is placed with `at`, so the clip field `start` is not an argument here. */
const addKeys = (type?: string) => [...new Set([...argNames("add_clip"), ...(type ? Object.keys(fieldsFor(type)) : CLIP_TYPES.flatMap((t) => Object.keys(fieldsFor(t))))])].filter((k) => k !== "start");

function inferType(tl: Timeline, a: Dict): string {
  if (a.type) return a.type;
  if (a.words || a.srt) return "captions";
  if ("text" in a) return "text";
  if (a.shape) return "shape";
  if (a.asset) return ({ image: "image", audio: "audio", lottie: "lottie" } as Dict)[tl.assets[a.asset].kind] ?? "video";
  if (a.color || a.gradient) return "color";
  throw new EditError("add_clip needs src, asset, text, words, srt, shape, color or gradient to infer the clip type", "missing_type", `or pass type: ${CLIP_TYPES.join("|")}`);
}

/** Captions stay up this long after their last word. */
const CAPTION_HOLD = 0.3;
const holdEnd = (words: { end: number }[]) => round6(words[words.length - 1].end + CAPTION_HOLD);

function defaultDuration(tl: Timeline, c: Clip): number {
  if (c.type === "video" || c.type === "audio" || c.type === "lottie") {
    const a = tl.assets[c.asset];
    if (a.kind === "image") return 3;
    if (c.freeze) return 2;
    const avail = (a.duration === undefined ? 3 : sourceLen(a, c.type)) - parseTime(c.in ?? 0);
    return round6(Math.max(0.1, avail / (Number(c.speed ?? 1) || 1)));
  }
  if (c.type === "captions") { const w = captionWords(c); return w.length ? holdEnd(w) : 3; }
  if (c.type === "gap") return 1;
  return 3;
}

const trackEnd = (tr: Track) => Math.max(0, ...tr.clips.map(clipEnd));

async function makeClip(p: Project, tl: Timeline, a: Dict): Promise<Clip> {
  const given = Object.keys(a);
  a = { ...a };
  if (a.src) a.asset = (await importAsset(p, tl, a.src));
  if (a.asset && !own(tl.assets, a.asset)) { const s = suggest(a.asset, Object.keys(tl.assets)); throw new EditError(`asset '${a.asset}' not found`, "not_found", `${s ? `did you mean '${s}'? ` : ""}import it first or pass src`); }
  if (a.srt) a.srt = absPath(a.srt);
  for (const f of a.filters ?? []) if (f && typeof f === "object" && f.type === "lut" && f.path) f.path = absPath(f.path);
  const type = inferType(tl, a);
  if (!CLIP_TYPES.includes(type)) { const s = suggest(type, CLIP_TYPES); throw new EditError(`unknown clip type '${type}'`, "bad_type", s ? `did you mean '${s}'?` : CLIP_TYPES.join(", ")); }
  refuseUnknown(given, addKeys(type), "add_clip", { stored: true, list: `see timeline_schema for the fields of a ${type} clip` });
  if (a.preset) {
    if (type !== "text" && type !== "captions") throw new EditError("preset applies to text and captions clips", "bad_preset");
    const sample = type === "text" ? String(a.text ?? "") : captionWords(a).map((w) => w.text).join(" ");
    const { preset, ...given } = a;
    a = expandPreset(type, preset, sample, given);
  }
  const c: Clip = { id: a.id, type, duration: 0 };
  for (const [k, v] of Object.entries(a)) if (!ADD_META.has(k) && v !== undefined && v !== null) c[k] = structuredClone(v);
  if (!c.id) c.id = newId(tl, PREFIX[type]);
  else if ([...allClips(tl.tracks)].some((x) => x.id === c.id)) throw new EditError(`clip id '${c.id}' already exists`, "exists");
  if (a.end !== undefined && a.duration === undefined) c.duration = parseAt(tl, a.end) - parseAt(tl, a.at ?? 0);
  else if (a.duration === undefined) c.duration = defaultDuration(tl, c);
  c.duration = round6(parseTime(c.duration));
  return c;
}

function place(tl: Timeline, tr: Track, c: Clip, a: Dict) {
  const clips = tr.clips;
  if (tr.magnetic) {
    let idx = clips.length;
    const pos = (id: string) => { // a magnetic track is ordered, so the neighbour must be one of its own clips
      const i = clips.indexOf(findClip(tl, id)[2]);
      if (i < 0) throw new EditError(`clip '${id}' is not on track '${tr.id}'`, "bad_value", `after/before name a clip on '${tr.id}' (${clips.map((x) => x.id).join(", ") || "it is empty"}), or use index`);
      return i;
    };
    if (a.after) idx = pos(a.after) + 1;
    else if (a.before) idx = pos(a.before);
    else if (a.index !== undefined) idx = +a.index;
    clips.splice(idx, 0, c);
    delete c.start;
  } else {
    if (a.at !== undefined) c.start = round6(parseAt(tl, a.at));
    else if (a.after) c.start = round6(clipEnd(findClip(tl, a.after)[2]));
    else c.start = round6(c.until_end ? Math.max(0, ...clips.filter((x) => !x.until_end).map(clipEnd)) : trackEnd(tr)); // an until_end clip's end is the timeline end: a new one starts at the end of the track's other clips
    clips.push(c);
    reposition(tr, c); // the new clip in time order; the others keep theirs
  }
}

function ensureTrack(tl: Timeline, id: string, type: string): Track {
  if (!tl.tracks.some((t) => t.id === id)) addTrack(tl, { ...DEFAULT_TRACKS.find((t) => t.id === id), id, kind: type === "audio" ? "audio" : "video" }); // a default track comes back as a new timeline has it
  return findTrack(tl, id);
}

/** "main#2" / "main#-1" -> clip id at that index on that track (at the time the op runs). */
function resolveRef(tl: Timeline, ref: string): string {
  const m = /^(.+)#(-?\d+)$/.exec(ref);
  if (!m) return ref;
  const tr = findTrack(tl, m[1]);
  const i = +m[2] < 0 ? tr.clips.length + +m[2] : +m[2];
  const c = tr.clips[i];
  if (!c) throw new EditError(`no clip at ${ref} (track has ${tr.clips.length})`, "not_found");
  return c.id;
}

/** A match_duration clip reference ("<id>" or "track#n") -> the id of the clip to follow; bad_ref if it is unknown, the clip itself, an until_end clip, or a cycle. */
function followTarget(tl: Timeline, c: Clip | null, ref: string): string {
  const hint = "name a clip on this timeline: an id or a ref like 'voice#-1'";
  let t: Clip;
  try { t = findClip(tl, resolveRef(tl, ref))[2]; }
  catch (e) { if (e instanceof EditError) throw new EditError(`match_duration '${ref}': ${e.message}`, "bad_ref", e.hint ?? hint); throw e; }
  const bad = (why: string, fix: string) => new EditError(`match_duration '${ref}': ${why}`, "bad_ref", fix);
  if (t === c) throw bad("a clip cannot follow its own duration", "name another clip");
  if (t.until_end) throw bad(`'${t.id}' has until_end, so its length follows the timeline end`, "follow a clip with its own duration");
  const clips = tl.tracks.flatMap((x) => x.clips);
  for (let x: Clip | undefined = t, seen = new Set<Clip>(); x && lengthTarget(x) !== undefined && !seen.has(x); x = clips.find((y) => y.id === lengthTarget(x!))) {
    seen.add(x);
    const next = clips.find((y) => y.id === lengthTarget(x!));
    if (next?.until_end) throw bad(`'${t.id}' takes its length from '${next.id}', which has until_end`, "follow a clip with its own duration");
    if (c && lengthTarget(x) === c.id) throw bad(`'${t.id}' already follows '${c.id}'`, "break the cycle: give one of the clips its own duration");
  }
  return t.id;
}

/** until_end and a followed length both set the duration */
function lengthOnce(c: Clip) {
  if (c.until_end && computedDuration(c))
    throw new EditError("until_end and match_duration both set the length; keep one", "bad_value", `update_clip id=${c.id} until_end=null, or match_duration=null`);
}

/** a clip whose length was computed (it followed a clip, or its attach_to target, or ended at one) or stretched (until_end) becomes a plain-duration clip (its resolved length stays) */
const dropFollow = (c: Clip) => dropLengthRules(c, computedDuration(c));

/** Put a piece cut from a clip at timeline time `start`. An attached piece keeps its target and moves by offset (resolve() recomputes its start from the target); others set start on non-magnetic tracks. */
function placeAt(tl: Timeline, tr: Track, piece: Clip, start: number) {
  if (piece.attach_to) { piece.offset = round6(start - clipStart(findClip(tl, piece.attach_to)[2])); }
  else if (!tr.magnetic) piece.start = round6(start);
}

/** An attached clip cannot sit on a magnetic track: starts there are computed from order, so an offset has no meaning. `to`: the target the clip is about to be attached to. */
function refuseAttachedMagnetic(c: Clip, dest: Track, to = c.attach_to) {
  if (to && dest.magnetic) throw new EditError(`'${c.id}' is attached to '${to}' and track '${dest.id}' is magnetic`, "attached_magnetic", `update_clip id=${c.id} attach_to=null first, or choose a non-magnetic track`);
}

/**
 * Shift `moved` clips of the non-magnetic track `tr` by d seconds; the other clips of `tr` keep their timeline place.
 * A moved clip with no moving ancestor in its attach_to chain moves by start (attached: by offset, clamped at 0); with one, it follows.
 * A clip of `tr` outside `moved` whose target moves gets its offset reset so it stays where it was. Clips on other tracks that follow a moved clip move with it.
 * Leaves the timeline resolved.
 */
function shiftClips(tl: Timeline, tr: Track, moved: Clip[], d: number) {
  const byId = new Map<string, Clip>([...allClips(tl.tracks)].map((x) => [x.id, x]));
  const inSet = new Set(moved), onTrack = new Set(tr.clips);
  // `seen`: a cycle saved with allow_invalid, or built earlier in the same batch, must not recurse forever; a chain of any depth is followed
  const moves = (c: Clip | undefined, seen = new Set<Clip>()): boolean => !!c && !seen.has(c) && (seen.add(c), inSet.has(c) || (!onTrack.has(c) && !!c.attach_to && moves(byId.get(c.attach_to), seen)));
  const stay: [Clip, number][] = [];
  for (const x of tr.clips) {
    const t = x.attach_to ? byId.get(x.attach_to) : undefined;
    if (!x.attach_to) { if (inSet.has(x)) x.start = round6(Math.max(0, clipStart(x) + d)); }
    else if (!t) continue;
    else if (inSet.has(x)) { if (!moves(t)) x.offset = round6(Math.max(0, clipStart(t) + parseTime(x.offset ?? 0) + d) - clipStart(t)); }
    else if (moves(t)) stay.push([x, clipStart(x)]);
  }
  resolve(tl); // the targets' real new starts (a shift can stop at 0)
  for (const [x, s] of stay) placeAt(tl, tr, x, s);
  if (stay.length) resolve(tl); // placeAt writes offsets only
}

async function addClip(p: Project, tl: Timeline, a: Dict): Promise<Dict> {
  if ("start" in a) throw new EditError("add_clip: unknown argument 'start'", "bad_arg", "add_clip places a clip with 'at'", ".start");
  refuseUnknown(Object.keys(a), addKeys(), "add_clip", { stored: true, list: "arguments: track, src, asset, type, at, index, after, before, duration, end, preset, or a clip field (see timeline_schema)" });
  if (a.attach_to) { a = { ...a, attach_to: resolveRef(tl, a.attach_to) }; findClip(tl, a.attach_to); }
  if (typeof a.match_duration === "string") a = { ...a, match_duration: followTarget(tl, null, a.match_duration) };
  if (!a.track) {
    const isAudio = a.type === "audio" || (a.src && AUDIO_EXT.has(extname(a.src).toLowerCase()));
    const t = a.words || a.srt ? "captions" : "text" in a ? "text" : isAudio ? "music" : "main";
    a = { ...a, track: t };
  }
  // "at" relative to end must be computed before this clip exists
  if (typeof a.at === "string" && /^end/i.test(a.at)) a = { ...a, at: parseAt(tl, a.at) };
  const c = (await makeClip(p, tl, a));
  lengthOnce(c);
  const tr = ensureTrack(tl, a.track, c.type);
  refuseAttachedMagnetic(c, tr);
  place(tl, tr, c, a);
  resolve(tl);
  if (c.attach_to) reposition(tr, c); // place() put it by a provisional start: the new clip goes where its target puts it (the others keep their layers)
  return { id: c.id, type: c.type, track: tr.id, start: c.start, duration: c.duration, ...(a.smooth_slow_motion === true ? smoothReport(p, tl, c) : {}) };
}

op("add_clip", "Add a clip. Type is inferred (src/asset -> video|image|audio|lottie, text -> text, words/srt -> captions). " +
  "Magnetic tracks append back-to-back (index/after/before) and refuse attach_to (attached_magnetic); other tracks use 'at' (seconds, or 'end'/'end-2'). " +
  "preset expands a text/caption style (see capabilities). Any clip field except start may be passed directly (start is refused: use at).",
  { track: "track id (created if missing)", src: "file path (auto-import)", asset: "asset id", type: "clip type", at: "start", "index|after|before": "magnetic position", duration: "s", end: "alt. to duration", preset: "text/caption preset", "...": "any clip field" },
  addClip);

op("add_sequence", "Append many clips to a (magnetic) track: the fastest way to build a slideshow/montage. defaults apply to every item.",
  { track: "default main", items: "list of clip specs or paths", defaults: "shared fields (duration, transition, motion, fit...)" },
  async (p, tl, a) => {
    const tid = a.track ?? "main";
    const out: Dict[] = [];
    for (let [i, it] of (a.items ?? []).entries()) {
      if (typeof it === "string") it = { src: it };
      const spec: Dict = { ...(a.defaults ?? {}), ...it, track: tid };
      const tr = tl.tracks.find((t) => t.id === tid);
      if (i === 0 && !("transition" in it) && (!tr || !tr.clips.length)) delete spec.transition;
      for (const k of Object.keys(spec)) if (spec[k] === undefined) delete spec[k];
      try { out.push((await addClip(p, tl, spec))); }
      catch (e) { // name where the unknown key sits: items[i] (0-based) or defaults
        if (e instanceof EditError && e.code === "bad_arg" && e.path?.startsWith(".")) e.path = `${e.path.slice(1) in it ? `.items[${i}]` : ".defaults"}${e.path}`;
        throw e;
      }
    }
    return { added: out, track_end: +trackEnd(findTrack(tl, tid)).toFixed(3) };
  });

/** A new speed keeps the source a clip plays (add_clip's length is the source / speed): its own length (d0 before the edit) scales by s0 / s1, unless the edit gives one or a rule owns it (freeze, until_end, match_duration);
 *  when it scales, its keyframes, effect windows and fades scale with it (those sent in the same edit are kept as sent).
 *  Its detached audio pieces at s0 take the new speed on every path and keep their source moments: offset and length scale too, and a piece that reaches the picture's end and starts before its new end ends with it, plus its tail past the end scaled;
 *  a piece's keyframes and fades scale when its length does (all but one that ends with a picture whose length is kept). A speed ramp has no single ratio: nothing changes. */
function retime(tl: Timeline, c: Clip, s0: number, d0: number, patch: Dict) {
  const r = s0 / (Number(c.speed ?? 1) || 1);
  if (r === 1 || c.keyframes?.speed) return;
  const scaled = !("duration" in patch) && !c.freeze && !c.until_end && c.end_at === undefined && !computedDuration(c);
  if (scaled) { c.duration = round6(clipDur(c) * r); scaleKfs(c, r, patch); }
  const d1 = clipDur(c);
  for (const [, au] of linkedAudio(tl, c)) {
    if (Math.abs((Number(au.speed ?? 1) || 1) - s0) > 1e-6 || au.until_end || au.end_at !== undefined || computedDuration(au)) continue;
    const off = parseTime(au.offset ?? 0), ad = clipDur(au), tail = off + ad - d0;
    if (c.speed === undefined) delete au.speed; else au.speed = c.speed;
    au.offset = round6(off * r);
    const ends = tail > -1e-6 && off * r < d1;
    au.duration = round6(ends ? d1 + (tail - off) * r : ad * r);
    if (scaled || !ends) scaleKfs(au, r); // its own length scaled by r (ending with a rescaled picture comes to the same)
  }
}

op("update_clip", "Merge fields into a clip: set {field: value}; null deletes. Shorthand: pass fields directly. start on an attached clip sets its offset (start with offset is refused); a clip on a magnetic track cannot be attached (attached_magnetic).",
  { id: "clip id", set: "fields (dicts merge; keyframes replace)", "...": "clip fields (instead of set)" }, async (p, tl, a) => {
    const [tr, , c] = findClip(tl, a.id);
    const patch = patchOf(a, "update_clip");
    refuseUnknown(keysToSet(patch, c), Object.keys(fieldsFor(c.type)), "update_clip", { kind: "field", stored: true, list: `see timeline_schema for the fields of a ${c.type} clip` });
    if (patch.src) { patch.asset = (await importAsset(p, tl, patch.src)); delete patch.src; }
    if (patch.attach_to) patch.attach_to = resolveRef(tl, patch.attach_to);
    if (typeof patch.match_duration === "string") patch.match_duration = followTarget(tl, c, patch.match_duration);
    if (patch.srt) patch.srt = absPath(patch.srt);
    for (const k of ["id", "type"]) if (k in patch && patch[k] !== c[k]) throw new EditError(`cannot change clip '${k}' with update_clip`, "immutable", "remove the clip and add a new one");
    if ("start" in patch && tr.magnetic) throw new EditError("start is computed on magnetic tracks", "magnetic", "use move_clip with index, or use a non-magnetic track");
    if (patch.preset) {
      const { preset, ...rest } = patch;
      Object.assign(patch, expandPreset(c.type as any, preset, String(c.text ?? ""), rest, isPinned({ ...c, ...rest })));
      delete patch.preset;
    }
    if (typeof patch.start === "string") patch.start = parseAt(tl, patch.start);
    if ("duration" in patch && !("match_duration" in patch)) ownDuration(c);
    const s0 = Number(c.speed ?? 1) || 1, d0 = clipDur(c);
    deepMerge(c, patch);
    lengthOnce(c);
    if ("speed" in patch) retime(tl, c, s0, d0, patch);
    if (patch.attach_to) refuseAttachedMagnetic(c, tr);
    if (c.attach_to && patch.start != null) { // an attached clip is placed by its offset, against the (new) target
      if ("offset" in patch) throw new EditError("start and offset both place an attached clip", "bad_value", "keep one of start and offset");
      placeAt(tl, tr, c, clipStart(c));
    }
    resolve(tl); // a new start keeps the clip's place in the draw order (a free track's list); transitions pair by time (pair.ts)
    return { id: c.id, start: c.start, duration: c.duration, ...(patch.smooth_slow_motion === true ? smoothReport(p, tl, c) : {}) };
  });

op("remove_clip", "Remove a clip (and clips attached to it, and those attached to them; clips whose match_duration names it keep their last length as a plain number, listed in unlinked_durations). Magnetic tracks close the gap; ripple=true does it on other tracks too.", { id: "clip id", ripple: "bool", keep_attached: "detach instead of removing attached clips" }, (p, tl, a) => {
  const [tr, ci, c] = findClip(tl, a.id);
  tr.clips.splice(ci, 1);
  const attached: string[] = [], gone = new Set([c.id]), top = tl.tracks.flatMap((t) => t.clips);
  if (a.keep_attached) { for (const x of top) if (x.attach_to === c.id) delete x.attach_to; }
  else for (let n = -1; n !== gone.size;) { // a clip attached to a removed clip goes too, down the whole chain
    n = gone.size;
    for (const x of top) if (x.attach_to && gone.has(x.attach_to) && !gone.has(x.id)) { gone.add(x.id); attached.push(x.id); }
  }
  for (const t of tl.tracks) t.clips = t.clips.filter((x) => !attached.includes(x.id));
  if (a.ripple && !tr.magnetic) { const d = clipDur(c), s = clipStart(c); shiftClips(tl, tr, tr.clips.filter((x) => clipStart(x) >= s), -d); }
  const unlinked = unfollow(tl.tracks.flatMap((t) => t.clips), (id) => gone.has(id)); // a follower keeps its last length; it is not removed
  resolve(tl);
  return { removed: c.id, removed_attached: attached, unlinked_durations: unlinked };
});

op("move_clip", "Move a clip in time and/or to another track. An attached clip moves by its offset and stays attached; a magnetic track refuses it (attached_magnetic).", { id: "clip id", at: "start (non-magnetic)", shift: "+/- seconds", track: "destination", "index|after|before": "magnetic position" }, (p, tl, a) => {
  const [tr, ci, c] = findClip(tl, a.id);
  const dest = a.track ? findTrack(tl, a.track) : tr;
  refuseAttachedMagnetic(c, dest);
  const old = clipStart(c);
  tr.clips.splice(ci, 1);
  const b: Dict = {};
  for (const k of ["index", "after", "before"] as const) if (k in a) b[k] = a[k];
  if (!dest.magnetic) b.at = a.shift !== undefined ? Math.max(0, old + parseTime(a.shift)) : a.at ?? old;
  if (dest.magnetic && b.index === 0) delete c.transition;
  place(tl, dest, c, b);
  if (c.attach_to) placeAt(tl, dest, c, clipStart(c));
  resolve(tl);
  return { id: c.id, track: dest.id, start: c.start };
});

op("trim_clip", "Trim: trim_start cuts N s from the head (moves in-point of video/audio/lottie/compound clips and shifts keyframes), trim_end from the tail; or set in/duration/end. A length edit ends until_end. An attached clip keeps its target and moves by its offset.",
  { id: "clip id", trim_start: "s", trim_end: "s", in: "source in", duration: "s", end: "timeline end" }, (p, tl, a) => {
    const [tr, , c] = findClip(tl, a.id);
    if (a.duration !== undefined || a.end !== undefined || a.trim_start || a.trim_end) ownDuration(c);
    const speed = Number(c.speed ?? 1) || 1;
    const in0 = parseTime(c.in ?? 0), d0 = clipDur(c), s0 = clipStart(c);
    if (a.in !== undefined) c.in = round6(parseTime(a.in));
    if (a.duration !== undefined) c.duration = round6(parseTime(a.duration));
    if (a.end !== undefined) c.duration = round6(parseAt(tl, a.end) - clipStart(c));
    if (a.trim_start) {
      const d = parseTime(a.trim_start);
      // a reversed clip plays its source backwards: its head is the end of the content, so `in` stays; a freeze keeps its frame
      if (hasSourceTime(c) && !c.reverse && !c.freeze) c.in = round6(parseTime(c.in ?? 0) + d * speed);
      shiftKfs(c, -d);
      c.duration = round6(clipDur(c) - d);
      if (!tr.magnetic) placeAt(tl, tr, c, clipStart(c) + d);
    }
    if (a.trim_end) {
      const e = parseTime(a.trim_end);
      if (hasSourceTime(c) && c.reverse && !c.freeze) { // the tail of a reversed clip is the start of the content
        const ni = parseTime(c.in ?? 0) + e * speed;
        if (ni < 0) throw new EditError(`trim_end=${e} would move the in-point of '${c.id}' before 0`, "out_of_range", "the source has nothing before its start to extend into");
        c.in = round6(ni);
      }
      c.duration = round6(clipDur(c) - e);
    }
    if (clipDur(c) <= 0) throw new EditError(`trim leaves '${c.id}' with a non-positive duration (it is ${round6(d0)}s long)`, "bad_trim",
      `keep trim_start + trim_end below ${round6(d0)}, duration above 0, or end after its start ${round6(s0)}`);
    const out: Dict = { id: c.id, in: c.in ?? 0, start: c.start, duration: c.duration };
    // detached audio follows: same source in-point change, same amount cut from the head/tail
    const la = c.reverse ? undefined : soleAudio(tl, c, "trim_clip"); // a reversed picture leaves its audio alone
    if (la) {
      const au = la[1], head = a.trim_start ? parseTime(a.trim_start) : 0, tail = d0 - head - clipDur(c);
      const nd = clipDur(au) - head - tail, ni = parseTime(au.in ?? 0) + (parseTime(c.in ?? 0) - in0 + (c.freeze ? head * speed : 0)) * ((Number(au.speed ?? 1) || 1) / speed); // a freeze keeps its frame, its audio still advances
      if (nd > 0.04 && ni >= 0 && !computedDuration(au)) { au.in = round6(ni); au.duration = round6(nd); shiftKfs(au, -head); out.audio = au.id; }
      else out.warning = `detached audio '${au.id}' was not trimmed (it would become empty, or its length is computed); trim it yourself`;
    }
    resolve(tl);
    return { ...out, start: c.start, duration: c.duration };
  });

/** Give every clip nested in a copied compound a fresh id (ids are unique project-wide); fixes the nested references (CLIP_REFS). */
function renameNested(tl: Timeline, c: Clip) {
  if (c.type !== "compound") return;
  const pristine = !!c.composition && c.composition.built === digestOf(c.tracks); // a composition's digest names its layers: an untouched one is re-stamped under the new ids, an edited one stays refused
  const map = new Map<string, string>();
  const walk = (tracks: Track[]) => { for (const t of tracks) for (const x of t.clips) {
    const nid = newId(tl, PREFIX[x.type] ?? "clip"); map.set(x.id, nid); x.id = nid; // newId sees x's new id from now on
    if (x.type === "compound") walk(x.tracks ?? []);
  } };
  walk(c.tracks ?? []);
  const fix = (tracks: Track[]) => { for (const t of tracks) for (const x of t.clips) { retarget(x, (id) => map.get(id)); if (x.type === "compound") fix(x.tracks ?? []); } };
  fix(c.tracks ?? []);
  if (pristine) c.composition.built = digestOf(c.tracks);
}

/** right half of a split: the same curves (focus pan, volume, speed, ...) in its own clip-local time. Keys before its head stay (at negative times),
 *  so the curve between them plays as it did in the whole clip, an eased speed segment cut in two included (as Premiere's razor keeps a time-remap curve). */
function rightKfs(c: Clip, left: number) {
  if (c.keyframes?.speed) c.keyframes.speed = c.keyframes.speed.map((k: any) => (Array.isArray(k) ? [round6(parseTime(k[0]) - left), ...k.slice(1)] : { ...k, t: round6(parseTime(k.t) - left) }));
  shiftKfs(c, -left); // keyframes, effect windows and caption words; srt cues cannot be moved, so that split is refused
  if (c.keyframes && !Object.keys(c.keyframes).length) delete c.keyframes;
}

/** the source second a video clip shows at clip-local time `lt` (the renderer's mapping); a reversed speed ramp is refused */
function sourceAt(c: Clip, lt: number, what: string): number {
  const cin0 = parseTime(c.in ?? 0), sp = Number(c.speed ?? 1) || 1, ramp = c.keyframes?.speed;
  if (c.freeze) return cin0;
  if (ramp && c.reverse) throw new EditError(`${what}: '${c.id}' plays a speed ramp backwards`, "unsupported", `update_clip id=${c.id} to remove reverse or keyframes.speed first`);
  if (ramp) return cin0 + speedIntegral(ramp, lt);
  return c.reverse ? cin0 + (clipDur(c) - lt) * sp : cin0 + lt * sp;
}

function splitAt(tl: Timeline, id: string, t: number): [Clip, Clip, Track, number] {
  const [tr, ci, c] = findClip(tl, id);
  resolve(tl);
  const s = clipStart(c), d = clipDur(c);
  if (!(s < t && t < s + d)) throw new EditError(`split point ${t} is outside clip ${c.id} (${s.toFixed(3)}–${(s + d).toFixed(3)})`, "out_of_range");
  const left = t - s;
  const ramp = c.type === "video" && !!c.keyframes?.speed && !c.freeze;
  const right: Clip = structuredClone(c);
  right.id = newId(tl, PREFIX[c.type]);
  c.duration = round6(left); right.duration = round6(d - left);
  dropFollow(c); dropFollow(right); // both halves keep their split lengths
  if (c.type === "compound") right.in = round6(parseTime(c.in ?? 0) + left * (Number(c.speed ?? 1) || 1));
  if (c.freeze) right.in = c.in; // both halves hold the same frame
  else if (ramp) right.in = round6(sourceAt(c, left, "split_clip"));
  else if (c.type === "video" || c.type === "audio") {
    if (c.reverse) c.in = round6(parseTime(c.in ?? 0) + (d - left) * (Number(c.speed ?? 1) || 1)), right.in = round6(parseTime(right.in ?? 0));
    else right.in = round6(parseTime(c.in ?? 0) + left * (Number(c.speed ?? 1) || 1));
  }
  delete right.transition; delete right.enter; delete c.exit; delete c.fade_out; delete right.fade_in;
  rightKfs(right, left);
  if (c.type === "captions" && c.words) c.words = c.words.map(normWord).filter((w: any) => w.start < left);
  placeAt(tl, tr, right, t);
  tr.clips.splice(ci + 1, 0, right);
  // the right half stays where the clip was in the draw order; a transition that starts over the left half plays from it (pair.ts pairs by time)
  renameNested(tl, right);
  // keep detached audio (J/L cuts) in sync: split it at the same time, the right half follows the right picture
  for (const [atr, au] of linkedAudio(tl, c)) {
    if (au.reverse) continue;
    const as = clipStart(au), ae = as + clipDur(au), asp = Number(au.speed ?? 1) || 1;
    if (as < t - 1e-6 && t < ae - 1e-6) {
      const ar: Clip = structuredClone(au);
      ar.id = newId(tl, PREFIX.audio);
      ar.in = round6(parseTime(au.in ?? 0) + (t - as) * asp);
      ar.duration = round6(ae - t); au.duration = round6(t - as);
      dropFollow(au); dropFollow(ar);
      ar.attach_to = right.id; ar.offset = 0; ar.name = `audio of ${right.id}`;
      delete au.fade_out; delete ar.fade_in;
      rightKfs(ar, t - as);
      atr.clips.splice(atr.clips.indexOf(au) + 1, 0, ar);
    } else if (as >= t - 1e-6) { au.attach_to = right.id; au.offset = round6(as - t); }
  }
  resolve(tl);
  return [c, right, tr, ci];
}

op("split_clip", "Split a clip at a timeline time; returns the new right-hand clip id.", { id: "clip id", at: "timeline seconds" }, (p, tl, a) => {
  const [l, r] = splitAt(tl, a.id, parseAt(tl, a.at));
  return { left: l.id, right: r.id };
});

op("freeze_frame", "Freeze the frame at a timeline time for `duration` seconds (CapCut 'Freeze'). Later clips on a magnetic track are pushed back.",
  { id: "video clip id", at: "timeline seconds", duration: "s (2)" }, (p, tl, a) => {
    const [, , c0] = findClip(tl, a.id);
    if (c0.type !== "video") throw new EditError("freeze_frame needs a video clip", "bad_type");
    const t = parseAt(tl, a.at), s = clipStart(c0), e = s + clipDur(c0);
    if (t < s - 1e-3 || t > e + 1e-3) throw new EditError(`at ${round6(t)}s is outside clip '${c0.id}' (${round6(s)}s to ${round6(e)}s)`, "bad_value", `freeze at a timeline time inside the clip: ${round6(s)} to ${round6(e)}`);
    const atStart = t <= s + 1e-3; // a freeze of the first frame plays before the clip
    const srcT = sourceAt(c0, Math.min(clipDur(c0), Math.max(0, t - s)), "freeze_frame");
    let insertAfter = c0;
    if (!atStart && t < e - 1e-3) insertAfter = splitAt(tl, a.id, t)[0];
    const [tr] = findClip(tl, insertAfter.id);
    const fz: Clip = { ...structuredClone(c0), id: newId(tl, "frz"), in: round6(srcT), duration: round6(parseTime(a.duration ?? 2)), freeze: true };
    for (const k of ["transition", "enter", "exit", "keyframes", "fade_in", "fade_out", "reverse"]) delete fz[k];
    dropFollow(fz);
    if (atStart && tr.magnetic && c0.transition) { fz.transition = c0.transition; delete c0.transition; } // the cut from the previous clip now leads into the freeze
    if (!tr.magnetic) shiftClips(tl, tr, tr.clips.filter((x) => clipStart(x) >= t - 1e-6), clipDur(fz)); // leaves the target's shifted start resolved for placeAt
    placeAt(tl, tr, fz, t);
    tr.clips.splice(tr.clips.indexOf(insertAfter) + (atStart ? 0 : 1), 0, fz);
    resolve(tl);
    return { id: fz.id, start: fz.start, duration: fz.duration };
  });

op("duplicate_clip", "Copy a clip (optionally to another track/time); a video with detached audio gets a copy of every audio piece, listed in result.audio (ids). A magnetic track refuses a copy of an attached clip (attached_magnetic).", { id: "clip id", track: "track id", at: "start" }, (p, tl, a) => {
  const [tr, , c] = findClip(tl, a.id);
  const dup: Clip = { ...structuredClone(c), id: newId(tl, PREFIX[c.type]) };
  delete dup.group; // a copy is not part of the expanded compound's regroup set
  const dest = a.track ? findTrack(tl, a.track) : tr;
  refuseAttachedMagnetic(c, dest);
  place(tl, dest, dup, dest.magnetic ? (dest === tr ? { after: c.id } : {}) : { at: a.at ?? clipEnd(c) });
  if (!dest.magnetic) {
    placeAt(tl, dest, dup, clipStart(dup));
    if (dup.attach_to && dup.match_duration === true) { delete dup.match_duration; delete dup.end_offset; } // the copy sits elsewhere: it keeps the length it had
  }
  renameNested(tl, dup);
  const audio = linkedAudio(tl, c).map(([atr, au]) => { // the copy of a picture with detached sound gets its own copy of every piece of that sound, connected to it
    const ad: Clip = { ...structuredClone(au), id: newId(tl, PREFIX.audio), attach_to: dup.id, name: `audio of ${dup.id}` };
    delete ad.group;
    atr.clips.push(ad);
    atr.clips.sort((x, y) => clipStart(x) - clipStart(y));
    return ad.id;
  });
  resolve(tl);
  return { id: dup.id, track: dest.id, start: dup.start, ...(audio.length ? { audio } : {}) };
});

op("set_keyframes", "Animate a property: [[t, value, easing?], ...], t relative to clip start; the easing is a name or a custom curve, a cubic Bezier [x1,y1,x2,y2] (custom easing; x 0..1, y -1..2). prop 'speed' = speed ramp (video only; its sound follows the ramp and changes pitch with it). prop 'corners' = a pinned shape that moves: the value is [[x,y],[x,y],[x,y],[x,y]] (see the clip's corners field).",
  { id: "clip id", prop: ANIMATABLE.join("|"), keyframes: "list or null" }, (p, tl, a) => {
    const [, , c] = findClip(tl, a.id);
    const k = (c.keyframes ??= {});
    plainKey(a.prop);
    if (a.keyframes == null) delete k[a.prop]; else k[a.prop] = a.keyframes;
    if (!Object.keys(k).length) delete c.keyframes;
    return { id: c.id, keyframes: c.keyframes ?? {} };
  });

op("add_transition", "Set the transition into a clip from the clip it follows: on a magnetic track the previous clip; on another track the clip that started before it " +
  "and ends last by its end, and the clip moves to start the transition's length before that one ends. An attached clip moves by its offset and stays attached.",
  { to: "incoming clip id", type: TRANSITIONS.join("|"), duration: `s (${TRANSITION_SECONDS})` }, (p, tl, a) => {
    const [tr, ci, c] = findClip(tl, a.to);
    const t = a.type ?? "crossfade";
    resolve(tl);
    const from = blendsFrom(tr, ci, PAIR);
    if (!from && t !== "none") throw new EditError(`'${c.id}' has no clip before it on '${tr.id}' to blend from`, "no_previous", "use update_clip enter: 'fade' instead"); // none still clears one left by a removed clip
    if (t === "none") delete c.transition;
    else {
      if (!TRANSITIONS.includes(t)) { const s = suggest(t, TRANSITIONS); throw new EditError(`unknown transition '${t}'`, "bad_transition", s ? `did you mean '${s}'?` : TRANSITIONS.join(", ")); }
      c.transition = { type: t, duration: parseTime(a.duration ?? TRANSITION_SECONDS) };
      // on a free track the clip starts the transition's length before the end of the clip it blends from, not before its start (pair.ts then pairs them by
      // time; the renderer shortens a transition longer than a clip, as on a magnetic track)
      if (!tr.magnetic) {
        placeAt(tl, tr, c, blendStart(from!, c.transition.duration, PAIR));
        // the incoming clip is drawn just above the one it blends from (the transition fades it in over that clip)
        tr.clips.splice(ci, 1); tr.clips.splice(tr.clips.indexOf(from!) + 1, 0, c);
        resolve(tl);
        // what the renderer pairs at the new start must be the clip chosen (a clip below that started later and still plays there would take its place)
        const got = playsFrom(tr, tr.clips.indexOf(c), PAIR);
        if (got !== from) throw new EditError(`at ${round6(clipStart(c))} s, where the transition would start, '${got ? (got as Clip).id : "no clip"}' plays instead of '${from!.id}'`, "bad_value",
          `shorten the transition, or move '${c.id}' over '${from!.id}' yourself (update_clip start) before add_transition`);
      }
    }
    resolve(tl);
    return { id: c.id, transition: c.transition ?? null, start: c.start };
  });

op("add_effect", "Add a CapCut-style effect to a clip (or to the whole video with id omitted).",
  { id: "clip id (omit = whole frame)", type: Object.keys(EFFECTS).join("|"), start: "s (relative to clip)", duration: "s", "...": "the effect's own params (see capabilities.effects)" }, (p, tl, a) => {
    const { op: _o, id, ...fx } = a;
    if (!own(EFFECTS, fx.type)) { const s = suggest(fx.type, Object.keys(EFFECTS)); throw new EditError(`unknown effect '${fx.type}'`, "bad_effect", s ? `did you mean '${s}'?` : Object.keys(EFFECTS).join(", ")); }
    refuseUnknown(Object.keys(fx), effectKeys(fx.type), `add_effect ${fx.type}`, { kind: "parameter", stored: true });
    if (!id) { (tl.settings.effects ??= []).push(fx); return { scope: "global", effects: tl.settings.effects.length }; }
    const [, , c] = findClip(tl, id);
    (c.effects ??= []).push(fx);
    return { id: c.id, effects: c.effects.length };
  });

op("add_marker", "Add a timeline marker.", { t: "seconds", label: "text" }, (p, tl, a) => {
  (tl.markers ??= []).push({ t: parseAt(tl, a.t), label: a.label ?? "" });
  tl.markers.sort((x, y) => x.t - y.t);
  return { markers: tl.markers.length };
});
op("clear_markers", "Remove markers (all, or those whose label contains match).", { match: "substring" }, (p, tl, a) => {
  const before = tl.markers.length;
  tl.markers = a.match ? tl.markers.filter((m) => !String(m.label).includes(a.match)) : [];
  return { removed: before - tl.markers.length };
});

op("annotate_moment", "Label a range of an asset's media (source seconds) so find_moments finds it by these words; the label keeps who made it (the call's author). " +
  "For what the measures cannot know: an action, a subject, a mood. A label on a range a label already covers replaces it.",
  { asset: "asset id (required)", start: "source seconds (required)", end: "source seconds (> start; an image: omit)", label: "words, 1-200 characters (required)" },
  (p, tl, a) => {
    if (!own(tl.assets, a.asset)) throw new EditError(`asset '${a.asset}' not found`, "not_found", "pass an asset id from the project's assets");
    const as = tl.assets[a.asset], still = as.kind === "image";
    const label = typeof a.label === "string" ? a.label.trim() : "";
    if (!label || label.length > 200) throw new EditError("label must be 1 to 200 characters of text", "bad_value", "e.g. \"dog jumps into the pool\"");
    if (as.kind === "lottie") throw new EditError(`asset '${a.asset}' is an animation: only video, image and audio media are searched`, "bad_type");
    const start = still ? 0 : parseTime(a.start, "start"), end = still ? 0 : parseTime(a.end, "end"), len = Number(as.kind === "video" ? (as.video_duration ?? as.duration) : as.duration) || Infinity;
    if (!still && !(start >= 0 && end > start && start < len)) throw new EditError(`the range ${start}-${end} s is not a range inside the media (0-${len} s)`, "bad_value", "start >= 0, end > start, both in source seconds");
    const by = p.author ?? "unknown", m = { start: +start.toFixed(3), end: +Math.min(end, len).toFixed(3), label, by };
    const list = ((as.moments as Dict[] | undefined) ?? []).filter((x) => !(x.start === m.start && x.end === m.end));
    list.push(m); list.sort((x, y) => x.start - y.start || x.end - y.end);
    as.moments = list;
    return { asset: a.asset, moments: list.length, ...m };
  });
op("remove_moment", "Remove an asset's moment labels: the one at start (source seconds), or every one whose label contains match.", { asset: "asset id (required)", start: "source seconds", match: "substring" }, (p, tl, a) => {
  if (!own(tl.assets, a.asset)) throw new EditError(`asset '${a.asset}' not found`, "not_found");
  const as = tl.assets[a.asset], had = (as.moments as Dict[] | undefined) ?? [];
  if (a.start === undefined && a.match === undefined) throw new EditError("remove_moment needs start or match", "missing_input", "start: the label's start in source seconds; match: text in the label");
  const at = a.start === undefined ? undefined : parseTime(a.start, "start");
  const keep = had.filter((x) => !((at === undefined || Math.abs(x.start - at) < 5e-4) && (a.match === undefined || String(x.label).includes(String(a.match)))));
  if (keep.length === had.length) throw new EditError("no label of that asset matches", "not_found", "list them with find_moments asset=<id> query=<words>");
  if (keep.length) as.moments = keep; else delete as.moments;
  return { asset: a.asset, removed: had.length - keep.length, moments: keep.length };
});

// ---------------------------------------------------------------- captions / voice / beats / templates
/** Captions this batch added, placed once every op has run (placeCaptions): by then the pictures under them are there. given: the fields the caller
 *  chose; made: the place fields as add_captions left them, so that a later op of the batch that moves the clip counts as the caller's choice. */
const captionsToPlace = new WeakMap<Clip, { given: Set<string>; made: string[] }>();
const CAPTION_PLACE = ["position", "x", "y", "margin", "keyframes", "font_size", "max_words", "max_width"];
const placeOf = (c: Clip) => CAPTION_PLACE.map((f) => JSON.stringify(c[f]) ?? "");
/** `cap`: the longest the clip may last (seconds from its start), so that the hold after the last word never outlives the sound.
 *  `timed`: the clips the words were timed for, with absolute timeline starts; the clip records them relative to its own start. */
async function addCaptions(p: Project, tl: Timeline, a: Dict, cap?: number, timed?: { asset: string; cut: number[][] }) {
  refuseUnknown(Object.keys(a), [...new Set([...argNames("add_captions"), ...Object.keys(fieldsFor("captions"))])].filter((k) => k !== "start"), "add_captions", { stored: true, list: "arguments: words, srt, transcribe, preset, track, at, style, or a text style field (see timeline_schema)" });
  a = { ...a };
  if (a.transcribe_range !== undefined && !a.transcribe) throw new EditError("transcribe_range needs transcribe", "bad_value", "give transcribe=<media> with it, or drop transcribe_range");
  let unmapped: string[] = [];
  if (a.transcribe) {
    const s = a.transcribe;
    const path = own(tl.assets, s) ? p.abs(tl.assets[s].path) : mediaSource(p, s);
    const asset = own(tl.assets, s) ? s : Object.keys(tl.assets).find((k) => presolve(p.abs(tl.assets[k].path)) === presolve(path));
    const played = asset ? (resolve(tl), playedCut(tl, asset)) : undefined;
    const follows = !!played && (played.cut.length > 0 || played.unmapped.length > 0);
    if (follows && tl.tracks.find((x) => x.id === (a.track ?? "captions"))?.magnetic) throw new EditError(`track '${a.track ?? "captions"}' is magnetic, which places captions by order, but these words are timed on the timeline`, "bad_arg", "use a track that is not magnetic");
    if (follows && a.at !== undefined) throw new EditError(`'${asset}' plays on the timeline, so its captions follow the clips and 'at' has no meaning`, "bad_arg", "drop 'at'; to put captions elsewhere give words, or move the clips");
    const t = AN.analysis(p, { kind: "transcribe", path, language: a.language, range: a.transcribe_range });
    if (!t.words.length) throw new EditError(`the transcription of '${s}' has no spoken word`, "no_words", "check that the media has speech, or give transcribe_range the stretch that holds it");
    if (follows) {
      a.words = wordsOnTimeline(t.words, played.cut);
      unmapped = played.unmapped;
      if (!a.words.length) throw new EditError(`no transcribed word falls in a clip that plays '${asset}'`, "no_words",
        unmapped.length ? `${unmapped.join(", ")} play it with a speed ramp, reverse, freeze, loop or inside a compound, which is not mapped` : "the clips that play it cover none of the speech; check in and duration");
      timed = { asset: asset!, cut: played.cut };
      cap = Math.max(...played.cut.map(([cin, out, start, speed]) => start + (out - cin) / speed));
    } else {
      a.words = t.words;
      const end = Number((asset ? tl.assets[asset].duration : undefined) ?? (await probe(path)).duration);
      if (end > 0) cap = a.transcribe_range ? Math.min(a.transcribe_range[1], end) : end;
    }
    delete a.transcribe; delete a.language; delete a.transcribe_range;
  }
  if (!(a.words?.length || a.srt)) throw new EditError("add_captions needs words, srt or transcribe", "missing_input");
  if (a.srt) a.srt = absPath(a.srt);
  const words = captionWords(a);
  if (cap !== undefined && a.duration === undefined && words.length) a.duration = round6(Math.min(holdEnd(words), cap));
  const sample = words.map((w) => w.text).join(" ");
  const presetName = a.preset ?? CAPTION_DEFAULT;
  delete a.preset;
  const given = Object.fromEntries(Object.entries(a).filter(([k]) => !["op", "track", "at"].includes(k)));
  const spec = { ...expandPreset("captions", presetName, sample, given), track: a.track ?? "captions", at: a.at ?? 0, type: "captions" };
  const res = (await addClip(p, tl, spec));
  const [, , clip] = findClip(tl, res.id);
  captionsToPlace.set(clip, { given: new Set(Object.keys(given).filter((k) => given[k] !== undefined)), made: placeOf(clip) });
  if (timed) {
    resolve(tl);
    const [, , made] = findClip(tl, res.id), s0 = clipStart(made);
    made.timed_for = { asset: timed.asset, cut: timed.cut.map(([i, o, s, sp]) => [i, o, round6(s - s0), sp]) };
  }
  return unmapped.length ? { ...res, unmapped } : res;
}
op("add_captions", `Add animated captions from word timings, .srt/.vtt, or by transcribing media (needs whisper). Unless you give position/x/y/margin they are moved clear of the app UI and of faces in cached subject analyses (result: place, unclear, unchecked, warnings; guide captions). preset: ${Object.keys(CAPTION_PRESETS).map((k) => k === CAPTION_DEFAULT ? `${k} (default)` : k).join(", ")}.`,
  { words: "[{text,start,end}]", srt: "path", transcribe: "media path or asset id; where clips on the timeline play that media the words follow them (see GUIDE), else they are media seconds from at", transcribe_range: "[start, end] seconds of the media to transcribe: only the speech; silences are left out, but whisper may invent text over a long music-only stretch and times words early after a music lead-in", language: "for transcribe", preset: "caption preset", track: "captions", at: "start (0); refused with a transcribe of media that plays on the timeline", style: "karaoke|word|reveal|line", "...": "text style overrides" },
  addCaptions);

op("add_voiceover", "Text-to-speech into media/ (voice: OS voice e.g. 'Linh' via say/SAPI/espeak, 'piper[:model.onnx]', or 'openai:<voice>' for an OpenAI-compatible server; see list_voices (CLI: agentcut voices)), placed on the voice track. captions=true (or a caption preset name) adds timed captions. Each sentence is synthesized separately (one request per sentence for openai; rate applies to each), so captions follow the real sentence timing. piper runs with ORT_DISABLE_TELEMETRY=1.",
  { text: "script", voice: "voice name, optionally provider-prefixed", rate: "words/min", track: "voice", at: "start (default end of voice track)", captions: "bool | preset name | caption fields" }, async (p, tl, a) => {
    const res = AN.analysis(p, { kind: "tts", text: a.text, voice: a.voice, rate: a.rate });
    const stamp = p.stamp; // a voiceover of this batch or of another call may already hold the millisecond
    const out = p.stage(await copyFileToFree(res.path, (i) => join(p.root, "media", `vo-${stamp + i}.wav`), p.root, p.signal));
    const tid = a.track ?? "voice";
    const tr = ensureTrack(tl, tid, "audio");
    if (!tr.role) tr.role = "voice";
    const at = a.at !== undefined ? parseAt(tl, a.at) : trackEnd(tr);
    const clip = (await addClip(p, tl, { track: tid, src: out, at }));
    const result: Dict = { clip, duration: res.duration, path: p.rel(out) };
    if (a.captions) {
      const speech = AN.analysis(p, { kind: "silence", path: res.path, noiseDb: -40, minSilence: 0.15 }).speech;
      // each sentence keeps its real span; clause pauses inside it still align when detectable
      const words = res.sentences.flatMap((s) => {
        const inside = speech.map(([x, y]) => [Math.max(x, s.start), Math.min(y, s.end)]).filter(([x, y]) => y - x > 0.05);
        return scriptToWords(s.text, inside.length ? inside : [[s.start, s.end]]);
      });
      const extra = typeof a.captions === "object" ? a.captions : typeof a.captions === "string" ? { preset: a.captions } : {};
      resolve(tl);
      const [, , voice] = findClip(tl, clip.id);
      result.captions = (await addCaptions(p, tl, { words, at, ...extra }, clipDur(voice), { asset: voice.asset, cut: playedCut(tl, voice.asset).cut }));
    }
    return result;
  });

/** A beats .json as `agentcut beats F --full` writes it: an object whose `beats` is a list of seconds. */
function beatsFile(path: string): number[] {
  const hint = "write it again with `agentcut beats AUDIO --full > beats.json` (check that the command succeeded), or pass the audio path";
  let d: any;
  try { d = JSON.parse(readFileSync(path, "utf8")); }
  catch (e: any) { throw new EditError(`${path} cannot be read: ${e.message}`, "bad_beats", hint); }
  if (d?.ok === false) throw new EditError(`${path} holds a failed result (${d.error?.code ?? "no code"}), not beats`, "bad_beats", hint);
  const beats = seconds(d?.beats, `${path} has no 'beats' list of numbers`, hint);
  // both producers cut `beats` after the analysis and leave `count`: a result whose count is above its list was cut, whatever its flag is called
  if (typeof d.count === "number" && d.count > beats.length) throw new EditError(`${path} holds ${beats.length} of ${d.count} beats (a cut list)`, "bad_beats", `${hint}; if you shortened the list yourself, remove count`);
  return beats;
}

/** A beats list is finite numbers of seconds, from a file or typed in the call: a NaN would drop clips from the retime unseen. */
function seconds(list: unknown, message: string, hint: string): number[] {
  if (!Array.isArray(list) || !list.every((t) => typeof t === "number" && Number.isFinite(t))) throw new EditError(message, "bad_beats", hint);
  return list;
}

function beatList(p: Project, tl: Timeline, b: unknown): number[] {
  if (Array.isArray(b)) return seconds(b, "an inline beats list must hold only numbers", "give seconds as numbers, e.g. [0.5,1,1.5], or pass the audio path or a beats .json");
  if (typeof b !== "string") throw new EditError("beats must be a list of seconds, a beats .json, an audio path or asset id", "bad_beats");
  const asset = own(tl.assets, b);
  const path = asset ? p.abs(tl.assets[b].path) : mediaSource(p, b);
  if (!existsSync(path)) throw new EditError(`file not found: ${path}`, "not_found");
  return path.endsWith(".json") ? beatsFile(path) : AN.analysis(p, { kind: "beats", path }).beats;
}

const MIN_SPAN = 0.05; // a clip between two beats lasts more than this
const floor6 = (x: number) => Math.floor(x * 1e6 + 1e-3) / 1e6; // the 1e-3 (a nanosecond) takes back float noise below a whole microsecond

/** every and offset count beats: a whole number of at least `lo` (a number as text is refused too); absent or null is the default */
function wholeNumber(v: unknown, name: string, d: number, lo: number): number {
  if (v === undefined || v === null) return d;
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo) throw new EditError(`${name} must be a whole number of at least ${lo}, got ${typeof v === "number" ? v : JSON.stringify(v)}`, "bad_value", `pass a whole number, e.g. ${name}=${Math.max(d, lo)}`);
  return v;
}

op("snap_to_beats", "Retime a magnetic track so every cut lands on a beat: its first new picture is the frame nearest to the beat, at most half a frame off (a typed list too). beats: list | beats.json | audio path | asset id. from: retime only that clip and the ones after it, counting beat time from its start (music added at that clip's start). Clips with a computed length (match_duration) are kept as they are (kept_computed).",
  { track: "main", beats: "required", every: "cut every N beats (1)", offset: "first beat index (0)", from: "first clip to retime: id or track#n (the first)", to: "last clip whose start is snapped: id or track#n (the last); the clips after it keep their lengths" }, (p, tl, a) => {
    const tr = findTrack(tl, a.track ?? "main");
    if (!tr.magnetic) throw new EditError("snap_to_beats works on magnetic tracks", "magnetic");
    const k = a.from === undefined ? 0 : tr.clips.findIndex((c) => c.id === resolveRef(tl, String(a.from)));
    if (k < 0) throw new EditError(`clip '${a.from}' is not on track '${tr.id}'`, "bad_value", `from names a clip on '${tr.id}': ${tr.clips.map((x) => x.id).join(", ") || "it is empty"}`);
    const z = a.to === undefined ? tr.clips.length - 1 : tr.clips.findIndex((c) => c.id === resolveRef(tl, String(a.to)));
    if (z < k && tr.clips.length) throw new EditError(`clip '${a.to}' is not on track '${tr.id}', at or after '${a.from ?? tr.clips[0]?.id}'`, "bad_value", `to names a clip of '${tr.id}' that is not before from`);
    const clips = tr.clips.slice(k, z + 1);
    const beats = beatList(p, tl, a.beats);
    const every = wholeNumber(a.every, "every", 1, 1), off = wholeNumber(a.offset, "offset", 0, 0);
    const cuts = beats.filter((_, i) => i >= off && (i - off) % every === 0);
    if (cuts.length < 2) throw new EditError("not enough beats", "not_enough");
    const rise = "give the beats in rising order from 0 s, or a larger every to skip close ones (typed list: leave the beat out)";
    // order is judged over the whole selected list; closeness only over the pairs of the clips it retimes (an analysis can put two beats a few ms apart far past the track)
    cuts.forEach((t, i) => { if (t < 0 || (i && t <= cuts[i - 1])) throw new EditError(`cut ${i + 1} of the selected beats is ${t} s${i ? `, not after ${cuts[i - 1]} s` : ""}: beats must be 0 s or more and rise`, "bad_beats", rise); });
    const starts = [0, ...cuts.slice(1, clips.length)]; // the first clip starts at 0, so its span ends at the second cut
    starts.forEach((t, i) => { if (i && t - starts[i - 1] <= MIN_SPAN && !computedDuration(clips[i - 1])) throw new EditError(`the cut at ${t} s is ${+(t - starts[i - 1]).toFixed(6)} s after ${starts[i - 1]} s: a clip needs more than ${MIN_SPAN} s`, "bad_beats", rise); });
    resolve(tl);
    const origin = clips.length ? clipStart(clips[0]) : 0; // beat time 0
    // A clip is on screen from the first frame at or after its start, so a cut goes on the frame nearest to its beat: that frame's time, rounded down, as a
    // microsecond above it would show one frame late. Each cut is placed from its own beat, so no error builds up along the track.
    const fps = Number(tl.settings.fps), frames = starts.map((t) => Math.round((origin + t) * fps)), at = frames.map((f, i) => (i ? floor6(f / fps) : origin));
    at.forEach((t, i) => {
      if (!i || computedDuration(clips[i - 1]) || round6(t - at[i - 1]) > MIN_SPAN) return;
      const n = frames[i] - frames[i - 1];
      throw new EditError(`the cuts at ${starts[i - 1]} s and ${starts[i]} s ${n ? `are ${n} frame${n > 1 ? "s" : ""} apart` : "fall on the same frame"} at ${fps} fps: a clip needs more than ${MIN_SPAN} s`, "bad_beats", rise);
    });
    const changed: Clip[] = [], kept: string[] = [];
    // from the last to the first: a transition overlaps no more than the clip it goes into lasts, so each length needs the next one's
    for (let i = at.length - 2; i >= 0; i--) {
      const c = clips[i], nxt = clips[i + 1];
      if (computedDuration(c)) { kept.unshift(c.id); continue; } // its length is computed; retiming it would be overwritten
      const over = transitionSpan(transitionOf(nxt)?.duration ?? 0, nxt.until_end ? Infinity : clipDur(nxt), Infinity);
      c.duration = floor6(at[i + 1] - at[i] + over); delete c.until_end; changed.unshift(c);
    }
    resolve(tl);
    if (clips.length && Math.abs(clipStart(clips[0]) - origin) > 1e-6) // a transition into it is capped by its length: a new length moves its start, and every beat after it
      throw new EditError(`retiming '${clips[0].id}' moves its start from ${round6(origin)} s to ${round6(clipStart(clips[0]))} s: the transition into it is longer than it can overlap`, "bad_beats", `shorten or remove that transition (update_clip id=${clips[0].id} set={transition: null}), or snap from another clip`);
    return { retimed: changed.map((c) => ({ id: c.id, duration: c.duration })), kept_computed: kept, beats_used: changed.length, track_end: +trackEnd(tr).toFixed(3) };
  });

/** A video/audio clip that keep segments can cut: its source runs forward at one speed, and its detached audio (if any) is one forward piece. Returns that audio. */
function cuttable(tl: Timeline, c: Clip, opName: string) {
  if (!playsForward(c)) throw new EditError(`${opName} cannot cut '${c.id}': it plays ${c.reverse ? "reversed" : c.freeze ? "a frozen frame" : c.loop ? "looped" : "with a speed ramp"}`, "unsupported", `update_clip id=${c.id} to remove ${c.reverse ? "reverse" : c.freeze ? "freeze" : c.loop ? "loop" : "keyframes.speed"} first`);
  const la = soleAudio(tl, c, opName);
  if (la?.[1].reverse) throw new EditError(`the detached audio '${la[1].id}' of '${c.id}' plays reversed, so it cannot be cut into the same segments`, "reversed_audio", `update_clip id=${la[1].id} set={reverse: null}, or remove_clip id=${la[1].id}`);
  return la;
}

/** Replace clip c (index ci of tr) by the source runs segs ([in, out] media seconds, in order, inside the clip), back to back from its start; its detached audio la is cut into the
 *  same runs. The first run keeps the clip's id, transition and enter; the last its exit and fade-out. Returns the runs' clip ids. */
function keepSegments(tl: Timeline, tr: Track, ci: number, c: Clip, la: ReturnType<typeof soleAudio>, segs: number[][]): string[] {
  const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0);
  const later = tr.magnetic ? [] : piecesAfter(tl, tr, c), end = clipEnd(c), before = new Set([...allClips(tl.tracks)].map((x) => x.id));
  tr.clips.splice(ci, 1);
  let t = clipStart(c);
  const ids: string[] = [];
  segs.forEach(([s, e], j) => {
    const nc: Clip = structuredClone(c);
    if (j) { nc.id = newId(tl, PREFIX[c.type]); delete nc.transition; delete nc.enter; delete nc.fade_in; }
    if (j < segs.length - 1) { delete nc.exit; delete nc.fade_out; } // the fades and the exit belong to the ends of the whole clip
    nc.in = round6(s); nc.duration = round6((e - s) / speed); dropFollow(nc);
    shiftKfs(nc, -(s - cin) / speed); // keyframes and effect windows stay on their content
    placeAt(tl, tr, nc, t); t += nc.duration as number;
    tr.clips.splice(ci + j, 0, nc);
    ids.push(nc.id);
  });
  if (la) { // detached audio is cut into the same segments, each attached to its picture with the same lead
    const [atr, au] = la, vs = clipStart(c), ve = clipEnd(c), as = clipStart(au), ae = as + clipDur(au), asp = Number(au.speed ?? 1) || 1;
    // [lo, hi) is the source run (in pre-cut timeline time) and off its place from the segment's start
    const parts: { j: number; lo: number; hi: number; off: number }[] = [];
    const add = (j: number, lo: number, hi: number, off: number) => {
      if (hi - lo <= 1e-3) return;
      const l = parts[parts.length - 1]; // runs that touch in the source and on the timeline stay one piece
      if (l && l.j === j && Math.abs(l.hi - lo) < 1e-6 && Math.abs(l.off + l.hi - l.lo - off) < 1e-6) l.hi = hi; else parts.push({ j, lo, hi, off });
    };
    segs.forEach(([s, e], j) => {
      const o0 = vs + (s - cin) / speed, o1 = vs + (e - cin) / speed; // where the segment sat before the cut
      if (j === 0 && as < vs - 1e-6) add(j, as, Math.min(vs, ae), as - vs); // a J-cut lead keeps its length before the first segment
      add(j, Math.max(as, o0), Math.min(ae, o1), Math.max(as, o0) - o0);
      if (j === segs.length - 1 && ae > ve + 1e-6) add(j, Math.max(ve, as), ae, o1 - o0 + Math.max(ve, as) - ve); // an L-cut lead keeps its length after the last
    });
    let at = atr.clips.indexOf(au);
    atr.clips.splice(at, 1);
    parts.forEach(({ j, lo, hi, off }, k) => {
      const ap: Clip = structuredClone(au);
      if (k) ap.id = newId(tl, PREFIX.audio);
      if (k || j) ap.name = `audio of ${ids[j]}`; // a piece named after the segment it attaches to; the first piece of the first segment keeps its name
      ap.in = round6(parseTime(au.in ?? 0) + (lo - as) * asp); ap.duration = round6(hi - lo);
      ap.attach_to = ids[j]; ap.offset = round6(off);
      dropFollow(ap);
      if (k) delete ap.fade_in;
      if (k < parts.length - 1) delete ap.fade_out;
      if (lo > as) rightKfs(ap, lo - as);
      atr.clips.splice(at++, 0, ap);
    });
  }
  // on a free track the rest of the run closes up, as a magnetic track does by itself
  resolve(tl);
  shiftPieces(tl, later, round6(t - end), "cut", (o) => o.id === c.id || o.id === la?.[1].id || !before.has(o.id));
  return ids;
}

op("remove_silence", "Cut dead air out of a video/audio clip (Auto-Editor / CapCut 'remove pauses'): the clip becomes its speech segments; a video's detached audio is cut into the same segments. On a free track the later pieces of the run close up, with what is pinned to them; other clips stay (refused: cannot_move, cut_overlap).",
  { id: "clip id", noise_db: "-35", min_silence: "s (0.4)", padding: "s kept around speech (0.1)" }, (p, tl, a) => {
    const [tr, ci, c] = findClip(tl, a.id);
    if (c.type !== "video" && c.type !== "audio") throw new EditError("remove_silence needs a video or audio clip", "bad_type");
    resolve(tl);
    const la = cuttable(tl, c, "remove_silence");
    const res = AN.analysis(p, { kind: "silence", path: p.abs(tl.assets[c.asset].path), noiseDb: +(a.noise_db ?? -35), minSilence: +(a.min_silence ?? 0.4) });
    const pad = +(a.padding ?? 0.1), speed = Number(c.speed ?? 1) || 1;
    const cin = parseTime(c.in ?? 0), cout = cin + clipDur(c) * speed;
    const segs: number[][] = [];
    for (const [s0, e0] of res.speech) {
      const s = Math.max(cin, s0 - pad), e = Math.min(cout, e0 + pad);
      if (e - s > 0.08) { const l = segs[segs.length - 1]; if (l && s <= l[1]) l[1] = e; else segs.push([s, e]); }
    }
    if (!segs.length) throw new EditError("no speech found with these settings", "no_speech", "raise noise_db (e.g. -30) or lower min_silence");
    const ids = keepSegments(tl, tr, ci, c, la, segs);
    resolve(tl);
    const kept = segs.reduce((x, [s, e]) => x + e - s, 0);
    return { segments: ids, kept_seconds: +(kept / speed).toFixed(3), removed_seconds: +((cout - cin - kept) / speed).toFixed(3) };
  });

op("remove_fillers", "Cut the filler words (um, uh, ờ, ừm) out of a video/audio clip: its word transcript says which they are, and each is cut where its sound begins and ends, between two pauses; a video's detached audio is cut the same way. Two limits: speech engines often leave fillers out of a transcript, and those cannot be found; a filler run into the word before or after it is left in and listed in left_in, with only an approximate time to listen near (the speech engine's, not a place to cut). On a free track the later pieces of the run close up, with what is pinned to them; other clips stay (refused: cannot_move, cut_overlap).",
  { id: "clip id", words: `words to cut instead of the default list (${DEFAULT_FILLERS.join(", ")})`, language: "transcript language, e.g. vi or en (auto)" }, (p, tl, a) => {
    const [tr, ci, c] = findClip(tl, a.id);
    if (c.type !== "video" && c.type !== "audio") throw new EditError("remove_fillers needs a video or audio clip", "bad_type");
    const list = a.words ?? undefined, language = a.language ?? undefined;
    fillerList(list, "words");
    if (language !== undefined && (typeof language !== "string" || !language.trim())) throw new EditError("language must be a language code", "bad_value", "e.g. language=vi, or leave it out to detect it");
    resolve(tl);
    const la = cuttable(tl, c, "remove_fillers");
    const path = p.abs(tl.assets[c.asset].path);
    const res = AN.analysis(p, { kind: "transcribe", path, language });
    const { speech } = AN.analysis(p, { kind: "filler_runs", path });
    const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0), cout = cin + clipDur(c) * speed, cs = clipStart(c);
    const { keep, removed, left } = planFillerCuts(res.words, speech, cin, cout, list);
    if (removed.length && !keep.length) throw new EditError(`removing the filler words leaves nothing of '${c.id}'`, "bad_value", `remove_clip id=${c.id}`);
    const said = removed.map((w) => ({ text: w.text, start: round6(cs + (w.start - cin) / speed), end: round6(cs + (w.end - cin) / speed) })); // timeline seconds before the cut
    const ids = removed.length ? keepSegments(tl, tr, ci, c, la, keep) : [c.id];
    resolve(tl);
    // a filler left in: the piece that holds it and, to the tenth of a second, where to listen after the cut. Only the engine's word times say that, too rough to cut at
    const left_in = left.flatMap((w) => {
      const held = keep.map(([s, e]) => Math.min(e, w.end) - Math.max(s, w.start)), k = held.indexOf(Math.max(...held)); // the piece that holds most of it
      if (!(held[k]! > 0)) return [];
      const [s, e] = keep[k]!, t = Math.min(e, Math.max(s, (w.start + w.end) / 2));
      return [{ text: w.text, id: ids[k]!, near: +(clipStart(findClip(tl, ids[k]!)[2]) + (t - s) / speed).toFixed(1) }];
    });
    const kept = removed.length ? keep.reduce((x, [s, e]) => x + e - s, 0) : cout - cin;
    const approximate = "left_in times (near) are the speech engine's and approximate: listen there, do not cut at them";
    const note = left.length ? `${removed.length ? "" : `nothing was cut, so '${c.id}' is unchanged: `}no pause separates the filler words in left_in from the sound around them; ${approximate}`
      : removed.length ? undefined : `no filler word in the transcript of '${c.id}', so it is unchanged (speech engines often leave fillers out)`;
    return { segments: ids, removed: said, left_in, removed_seconds: +((cout - cin - kept) / speed).toFixed(3), ...(note && { note }) };
  });

op("remove_range", "Cut a stretch out of a video/audio clip (text-based editing: the time span of words): the clip becomes what is before and after it, back to back from its start; a video's detached audio is cut the same way. On a free track the later pieces of the run close up, with what is pinned to them; other clips stay (refused: cannot_move, cut_overlap).",
  { id: "clip id", start: "timeline seconds", end: "timeline seconds" }, (p, tl, a) => {
    const [tr, ci, c] = findClip(tl, a.id);
    if (c.type !== "video" && c.type !== "audio") throw new EditError("remove_range needs a video or audio clip", "bad_type");
    resolve(tl);
    const la = cuttable(tl, c, "remove_range");
    const cs = clipStart(c), ce = cs + clipDur(c), from = parseAt(tl, a.start), to = parseAt(tl, a.end);
    if (!(from < to) || from < cs - 1e-3 || to > ce + 1e-3)
      throw new EditError(`remove_range ${round6(from)}..${round6(to)} s is not a stretch inside clip '${c.id}' (${round6(cs)} to ${round6(ce)} s)`, "bad_value", `start < end, both from ${round6(cs)} to ${round6(ce)}`);
    if (from <= cs + 1e-3 && to >= ce - 1e-3) throw new EditError(`remove_range covers all of '${c.id}'`, "bad_value", `remove_clip id=${c.id}`);
    const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0), src = (t: number) => round6(cin + (Math.min(ce, Math.max(cs, t)) - cs) * speed);
    const segs = [[cin, src(from)], [src(to), src(ce)]].filter(([x, y]) => y - x > 1e-3);
    const ids = keepSegments(tl, tr, ci, c, la, segs);
    resolve(tl);
    return { segments: ids, removed_seconds: round6(Math.min(ce, to) - Math.max(cs, from)) };
  });

op("apply_template", "Build a whole video from a template (expands into ordinary ops you can edit afterwards). On a timeline with clips it builds a section after the end of main: its titles, music and beat cuts follow the new clips. Media, audio and visual args take paths or asset ids. Templates: " + Object.keys(TEMPLATES).join(", ") + ".",
  { name: Object.keys(TEMPLATES).join("|"), "...": "template args (see capabilities.templates)" }, async (p, tl, a) => {
    const t = own(TEMPLATES, a.name);
    if (!t) { const s = suggest(a.name, Object.keys(TEMPLATES)); throw new EditError(`unknown template '${a.name}'`, "bad_template", `${s ? `did you mean '${s}'? ` : ""}templates: ${Object.keys(TEMPLATES).join(", ")}`); }
    refuseUnknown(Object.keys(a), ["name", ...Object.keys(t.args)], `apply_template ${a.name}`);
    const missing = Object.keys(t.args).filter((k) => t.args[k].required && (a[k] == null || (typeof a[k] === "string" && !a[k].trim()) || (Array.isArray(a[k]) && !a[k].length)));
    if (missing.length) throw new EditError(`template '${a.name}' needs ${missing.join(", ")}`, "missing_arg", missing.map((k) => `${k}: ${t.args[k].doc}`).join("; "));
    const file = (v: unknown) => (typeof v === "string" && own(tl.assets, v) ? p.abs(tl.assets[v].path) : v); // an asset id names the project's file, not one relative to the current directory
    const args: Dict = { ...a };
    for (const [k, s] of Object.entries(t.args)) if (s.kind === "audio" || s.kind === "visual") args[k] = file(a[k]); else if (s.kind === "media" && Array.isArray(a[k])) args[k] = a[k].map(file);
    const first = tl.tracks.find((x) => x.id === "main")?.clips.length ?? 0;
    const beds = first && Object.entries(t.args).some(([k, s]) => s.kind === "audio" && args[k]) ? (tl.tracks.find((x) => x.id === "music")?.clips ?? []).filter((c) => c.until_end) : [];
    const ops = t.build(args, { width: tl.settings.width, height: tl.settings.height, first });
    const results: Dict[] = [];
    for (const [i, o] of ops.entries()) {
      const { op: name, ...args } = o;
      try { results.push({ op: name, ...await OPS[name].fn(p, tl, args) }); }
      catch (e: any) { if (e instanceof EditError) e.path = `template ${a.name} step ${i} (${name})`; throw e; }
    }
    const opening = findTrack(tl, "main").clips[first]; // a new section's music takes over: a bed that ran to the end now ends where the section starts, and keeps ending there
    resolve(tl);
    for (const c of beds) if (clipStart(c) < clipStart(opening)) { delete c.until_end; c.end_at = opening.id; }
    return { template: a.name, steps: results.length, results, duration: totalDuration(resolve(tl)) };
  });

op("replace_timeline", "Replace the whole timeline JSON (validated, undoable). The call's revision decides whether it applies (a stale one is a conflict). The saved revision is always the project's own, whatever `revision` the timeline carries.", { timeline: "full timeline object" }, (p, tl, a) => {
  const n = a.timeline;
  if (!n || typeof n !== "object" || !n.tracks || !n.settings) throw new EditError("timeline must contain settings and tracks", "bad_timeline");
  if (n.version !== SCHEMA_VERSION)
    throw new EditError(`the op input timeline has schema version ${JSON.stringify(n.version) ?? "missing"}; this build uses version ${SCHEMA_VERSION}`, "bad_version", `set "version": ${SCHEMA_VERSION}`);
  n.assets ??= {}; n.markers ??= [];
  const revision = tl.revision; // the project's own counter: an input's revision is ignored
  for (const k of Object.keys(tl)) delete (tl as Dict)[k];
  Object.assign(tl, structuredClone(n), { revision });
  return { tracks: tl.tracks.length, duration: totalDuration(resolve(tl)) };
});

// ---------------------------------------------------------------- pro editing ops (separate modules, registered here)
export interface OpHelpers { op: typeof op; cuttable: typeof cuttable; keepSegments: typeof keepSegments; parseAt: typeof parseAt; PREFIX: typeof PREFIX; resolveRef: typeof resolveRef; ensureTrack: typeof ensureTrack; refuseAttachedMagnetic: typeof refuseAttachedMagnetic; call: (name: string, p: Project, tl: Timeline, a: Dict) => Promise<Dict> }
/** run another op by name on the timeline being edited (an op built from ops: each keeps its own rules) */
const call = async (name: string, p: Project, tl: Timeline, a: Dict) => OPS[name].fn(p, tl, a);
const helpers: OpHelpers = { op, cuttable, keepSegments, parseAt, PREFIX, resolveRef, ensureTrack, refuseAttachedMagnetic, call };
registerEditOps(helpers);
registerRestoreOps(helpers);
registerWordOps(helpers);
registerPassageOps(helpers);
registerCompoundOps(helpers);
registerAudioOps(helpers);
registerColorOps(helpers);
registerDirectionOps(helpers);
registerVisionOps(helpers);
registerMotionOps(helpers);
registerZoomOps(helpers);

// ---------------------------------------------------------------- runner
/** The stored clips of each locked track, without what resolve computes (a start on a magnetic track or an attached clip; a length that follows the timeline's end or another clip).
 *  `stretch`: the ids of the sounds that stretch with an until_end picture both before and after the op: each keeps its lead (its length minus the picture's) instead of its length, as resolve keeps that difference. */
/** `magnetic`: the tracks' magnetic flags before the op, so a track the op turns magnetic or not compares its clips by the same rule on both sides. */
function lockedClips(tl: Timeline, all = false, magnetic?: Map<string, boolean>, stretch = new Set<string>()): Map<string, string> {
  const stretched = new Map([...stretchedSounds(tl)].filter(([a]) => stretch.has(a.id)));
  return new Map(tl.tracks.filter((tr) => all || tr.locked === true).map((tr) => [tr.id, JSON.stringify(tr.clips.map((c) => {
    const { start, duration, ...rest } = c;
    return { ...rest, ...((magnetic?.get(tr.id) ?? tr.magnetic) || placeRuled(c) ? {} : { start }), ...(lengthRuled(c) ? {} : stretched.has(c) ? { lead: round6(clipDur(c) - clipDur(stretched.get(c)!)) } : { duration }) };
  }))]));
}

/** A track locked before an op keeps its clips through it, also when the op drops the lock (replace_timeline): unlocking first (update_track, which changes no clip) or removing the track is how they change. */
function keepLocked(before: Map<string, string>, after: Map<string, string>) {
  for (const [id, clips] of before) if (after.has(id) && after.get(id) !== clips)
    throw new EditError(`track '${id}' is locked`, "locked", `update_track id=${id} set={locked: false} first`);
}

/** A locked track whose placement the op switches (magnetic on or off) keeps where its clips play: the stored fields alone cannot show that, so the resolved starts are compared. */
function keepPlaced(prior: Timeline, work: Timeline) {
  const switched = prior.tracks.filter((tr) => tr.locked === true && work.tracks.some((w) => w.id === tr.id && !!w.magnetic !== !!tr.magnetic)).map((tr) => tr.id);
  if (!switched.length) return;
  const starts = (tl: Timeline) => new Map(resolve(structuredClone(tl)).tracks.map((tr) => [tr.id, JSON.stringify(tr.clips.map((c) => [c.id, round6(clipStart(c))]))]));
  const a = starts(prior), b = starts(work);
  for (const id of switched) if (a.get(id) !== b.get(id))
    throw new EditError(`track '${id}' is locked`, "locked", `update_track id=${id} set={locked: false} first`);
}

/** Move the captions the batch added clear of the faces below (cached subject analyses only: nothing is analysed here) and of the app UI, by the rule
 *  make_shorts and review share (compose.ts), and say in the op's result what changed and what could not be done. The fields the caller gave stay. */
async function placeCaptions(p: Project, work: Timeline, results: Dict[]) {
  const made = work.tracks.flatMap((t) => t.clips).filter((c) => captionsToPlace.has(c));
  if (!made.length) return;
  await loadCanvas();
  const { clearCaptions } = await import("./compose.ts");
  for (const c of made) {
    const { given, made: was } = captionsToPlace.get(c)!;
    CAPTION_PLACE.forEach((f, i) => { if ((JSON.stringify(c[f]) ?? "") !== was[i]) given.add(f); });
    const result = results.flatMap((r) => [r, r.captions]).find((r) => r?.id === c.id)!;
    const look = `look with preview_frame, then update_clip id=${c.id} set={y: "..."}`;
    let placed;
    try { placed = await clearCaptions(p.absolutized(resolve(structuredClone(work))), p.root, c.id, { given, signal: p.signal }); }
    catch (e: any) {
      // a picture that cannot be read leaves the preset's place: the batch itself does not depend on it
      if (p.signal?.aborted || !(e instanceof EditError || e?.code === "ENOENT")) throw e;
      result.warnings = [`${c.id} was not placed: ${e.message} (${look})`];
      continue;
    }
    const { set, problems, unchecked } = placed;
    if (set) { Object.assign(c, set); result.place = set; }
    const warnings = [
      ...(problems.length ? [`${c.id} is not clear: ${problems.join("; ")} (${look})`] : []),
      ...(unchecked.length ? [`faces under ${c.id} were not checked: ${unchecked.map((u) => u.reason).join("; ")}. Then suggest_layout ids=["${c.id}"] proposes a place`] : []),
    ];
    if (problems.length) result.unclear = problems;
    if (unchecked.length) result.unchecked = unchecked;
    if (warnings.length) result.warnings = warnings;
  }
}

/** hashes: an op that needs a file not yet hashed waits for it here and runs again. A vision op, the only kind that asks, changes nothing before it
 *  asks except to set the field it sets again. Without it (applyPendingOps) the NeedsHash goes to the caller. */
function* opSteps(p: Project, tl: Timeline, ops: Dict[], hashes?: HashScope): Generator<Dict | Promise<any>, [Timeline, Dict[]], any> {
  const work = structuredClone(tl);
  const results: Dict[] = [];
  // an op whose analysis is not in the memo is skipped and the rest run on, so one round collects the misses of every op. After a skip the timeline is not
  // the batch's, so the first error ends the collection (it may come from the skip); the ops between can still ask for an analysis the batch would not reach
  // (an error the skipped op's result would cause), as an analysis before a validation error is computed too: nothing is saved either way
  const missing = new Map<string, AN.NeedsAnalysis["reqs"][number]>();
  batch: for (const [i, o] of ops.entries()) {
    if (!o || typeof o !== "object" || !o.op) throw new EditError(`ops[${i}] must be an object with an 'op' field`, "bad_op", undefined, `ops[${i}]`);
    const name: string = o.op, def = own(OPS, name);
    if (!def) { const s = suggest(o.op, Object.keys(OPS)); throw new EditError(`ops[${i}]: unknown op '${o.op}'`, "unknown_op", `${s ? `did you mean '${s}'? ` : ""}ops: ${Object.keys(OPS).join(", ")}`, `ops[${i}]`); }
    const { op: _n, ...args } = o;
    // as the tracks were before the op's first try
    let magnetic: Map<string, boolean> | undefined, prior: Timeline | null = null;
    for (;;) try {
      refuseProtoKeys(args);
      if (!("..." in def.args)) refuseUnknown(Object.keys(args), argNames(name), name);
      if (!magnetic) { magnetic = new Map(work.tracks.map((tr) => [tr.id, !!tr.magnetic])); prior = work.tracks.some((tr) => tr.locked === true) ? structuredClone(work) : null; }
      const run = () => def.fn(p, work, args);
      results.push({ op: name, ...yield hashes ? hashes.run(run) : run() });
      if (prior) {
        const was = new Set([...stretchedSounds(prior).keys()].map((a) => a.id)), stretch = new Set([...stretchedSounds(work).keys()].map((a) => a.id).filter((id) => was.has(id)));
        keepLocked(lockedClips(prior, false, undefined, stretch), lockedClips(work, true, magnetic, stretch));
        keepPlaced(prior, work);
      }
      break;
    } catch (e: any) {
      p?.signal?.throwIfAborted(); // a cancel that ended a read is the call's error, not this op's
      if (e instanceof NeedsHash) { if (!hashes) throw e; yield hashes.add(e); continue; }
      if (e instanceof AN.NeedsAnalysis) { for (const r of e.reqs) missing.set(AN.keyOf(r), r); break; }
      if (missing.size) break batch;
      if (e instanceof EditError) { e.path = e.path ? `ops[${i}](${name})${e.path.startsWith(".") ? "" : " "}${e.path}` : `ops[${i}](${name})`; throw e; }
      if (e instanceof TypeError && /undefined|null/.test(e.message)) throw new EditError(`ops[${i}](${name}): missing or invalid argument`, "missing_arg", `${name} takes: ${Object.keys(def.args).join(", ")}`, `ops[${i}]`);
      throw e;
    }
  }
  if (missing.size) throw new AN.NeedsAnalysis([...missing.values()]);
  if (work.tracks.some((t) => t.clips.some((c) => captionsToPlace.has(c)))) yield placeCaptions(p, work, results);
  resolve(work);
  return [work, results];
}

export async function applyOps(p: Project, tl: Timeline, ops: Dict[]): Promise<[Timeline, Dict[]]> {
  const steps = opSteps(p, tl, ops, hashScope(p?.signal));
  let step = steps.next();
  while (!step.done) {
    let result: any;
    try { result = await step.value; }
    catch (e) { step = steps.throw(e); continue; }
    step = steps.next(result);
  }
  return step.value;
}

/** Pending vision requests are synchronous: collectors must finish before their analysis sink is restored. */
export function applyPendingOps(p: Project, tl: Timeline, ops: Dict[]): [Timeline, Dict[]] {
  const steps = opSteps(p, tl, ops);
  let step = steps.next();
  while (!step.done) {
    if (step.value instanceof Promise) throw new Error("pending vision ops must be synchronous");
    step = steps.next(step.value);
  }
  return step.value;
}

/** the ops a lookup returns in full at most; a search names the rest */
const FOUND_MAX = 5;
const FILLER = new Set(["a", "an", "and", "by", "do", "for", "from", "how", "i", "in", "into", "is", "it", "my", "of", "on", "or", "the", "to", "with"]);
/** everyday words for an op that neither its name, its arguments nor its description say: searched, never printed */
const ALSO_SAID: Record<string, string> = { add_captions: "subtitles", add_sound_effect: "sfx swoosh transition sound boom impact", add_clip: "picture in picture pip", add_transition: "fade dissolve", expand_compound: "ungroup", separate_audio: "isolate vocals" };
/** a text's words, lower case, each cut to a rough stem, so "removal", "removes" and "remove" are one word, as are "trimming" and "trim" */
const stems = (text: string) => (text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => {
  const s = w.length > 3 ? w.replace(/(?<!s)s$/, "") : w, cut = s.length > 4 ? s.replace(/(ing|ed|al)$/, "") : s;
  return (cut === s ? s : cut.replace(/([bgmnprt])\1$/, "$1")).replace(/(?<=..[^e])e$/, "");
});
/** every op that has a word of `search`, best first: a word counts more in the op's name than in its argument names (or ALSO_SAID), and more there
 *  than in its description and the arguments' own; a word few ops have counts more than one most have; an op with more of the words comes first */
function findOps(search: string): string[] {
  const want = [...new Set(stems(search).filter((w) => !FILLER.has(w)))];
  if (!want.length) throw new EditError("the search has no words to look for", "bad_arg", "say what the edit should do, e.g. search='cut silence', or leave the lookup out for every op");
  const ops = Object.entries(OPS).map(([name, v]) => ({ name, at: [new Set(stems(name)), new Set(stems(Object.keys(v.args).join(" ") + " " + (ALSO_SAID[name] ?? ""))), new Set(stems(v.doc + " " + Object.values(v.args).join(" ")))] }));
  const rarity = new Map(want.map((w) => [w, Math.log(1 + ops.length / Math.max(1, ops.filter((o) => o.at.some((s) => s.has(w))).length))]));
  return ops.map((o) => {
    let score = 0, hit = 0;
    for (const w of want) {
      const weight = o.at[0].has(w) ? 4 : o.at[1].has(w) ? 2 : o.at[2].has(w) ? 1 : 0;
      if (weight) { score += weight * rarity.get(w)!; hit++; }
    }
    return { name: o.name, score: score * (hit / want.length) };
  }).filter((o) => o.score > 0).sort((a, b) => b.score - a.score).map((o) => o.name); // equal scores keep the order of OPS
}
/** The ops and their arguments: all of them, exactly the ones `names` lists, or the best matches of the words in `search` (`also_matched` names
 *  the matches past FOUND_MAX). A lookup never answers with nothing. */
export function opsDoc(o: { names?: string[]; search?: string } = {}): Record<string, unknown> {
  const entries = (names: string[]) => Object.fromEntries(names.map((n) => [n, { doc: OPS[n].doc, args: OPS[n].args }]));
  if (o.names && o.search !== undefined) throw new EditError("a lookup takes names or search, not both", "bad_arg", "pass the exact op names you know, or words to find the rest");
  if (o.names) {
    if (!o.names.length || o.names.includes("")) throw new EditError("the lookup names no op", "bad_arg", "pass exact op names, or leave the lookup out for every op");
    const unknown = [...new Set(o.names.filter((n) => !own(OPS, n)))];
    if (unknown.length) {
      const near = unknown.map((n) => [n, suggest(n, Object.keys(OPS))]).filter(([, s]) => s).map(([n, s]) => `'${n}': did you mean '${s}'?`);
      throw new EditError(`unknown op ${unknown.map((n) => `'${n}'`).join(", ")}`, "unknown_op", `${near.length ? near.join(" ") + " " : ""}find an op by words with search, e.g. search='cut silence'; ops: ${Object.keys(OPS).join(", ")}`);
    }
    return entries(o.names);
  }
  if (o.search === undefined) return entries(Object.keys(OPS));
  const found = findOps(o.search);
  if (!found.length) throw new EditError(`no op matches '${o.search}'`, "not_found", "the ops are described in English: use other words, or leave the lookup out for every op");
  const rest = found.slice(FOUND_MAX);
  return { ...entries(found.slice(0, FOUND_MAX)), ...(rest.length ? { also_matched: rest } : {}) };
}
