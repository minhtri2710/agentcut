// What a project's folder and the user cache hold, by owner: user data (media, exports, fonts, history: listed, never removed), generated files that are
// made again when needed (.agentcut/cache: vision analyses, mattes, smooth slow motion frames, stems, the black-frame scan's darkness memos, transcripts, moment catalogs; previews/: frames, sheets, strips, the
// UI's Play drafts, library stills and chat frames; the user cache's source proxies, HDR LUTs and analyses made with no project open) and scratch (.agentcut/tmp). "Referenced" = needed by the
// current timeline now (mattes of remove_background clips, the made frames of smooth_slow_motion clips, stems of separate_audio clips, analyses of pending vision requests, the transcripts and moment catalogs of its files - all of them while a media file is away; a matte, stem or analysis whose request reads a missing file cannot be told apart from the others of its kind, so those are all kept, whatever size asks); "stale" =
// a generated file the current timeline would not ask for again (its name records what made it: preview-names.ts). A cleanup takes stale files first, then the
// other unreferenced ones, oldest first, and referenced ones (prepare rebuilds them; transcripts and catalogs take a new engine run or index) only when a size asks for it; never a file a live reader holds (holds.ts).
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileStamp } from "./file-stamp.ts";
import { heldFiles } from "./holds.ts";
import { EditError } from "./model.ts";
import { catalogName, chatFrameStale, libraryStale, playNamer, playStale, transcriptName } from "./preview-names.ts";
import type { Project } from "./project.ts";
import { proxyFiles, proxyInfo } from "./proxy.ts";
import { alive } from "./reaper.ts";
import { IN_USE_WAIT_MS, insideArea, partPid, plainArea, removeInArea, removeInAreaWhenFree, scratchPid, scratchRoot, writeFile } from "./safe-write.ts";
import { userCache } from "./user-cache.ts";
import { cacheDir, helperRuns, runPid } from "./vision.ts";
import { hashScope, NeedsHash } from "./file-hash.ts";

const MB = 1 << 20;
const PREVIEWS_MAX_MB = () => Number(process.env.AGENTCUT_PREVIEWS_MAX_MB ?? 200);
type Area = "cache" | "previews";
/** A project whose generated files (cache and previews) pass this is pointed out in cache info. A notice only: nothing is removed because of it. */
const LARGE_PROJECT_GB = 5, GB = 1 << 30;
export const PRUNE_AREAS = ["cache", "previews", "proxies", "shared"] as const;
/** real: the file's real path (its area's real root + its path below it: areas are never reached through a link), as holds.ts lists held files */
interface Entry { area: Area; root: string; path: string; real: string; bytes: number; mtime: number; kind: string; again?: string; referenced: boolean; stale: boolean; unsure: boolean }

/** What the names of generated files are checked against: the timeline as saved, its Plays, and its media files as they are now. A part that cannot be read
 *  is null, and then no name is told stale by it. away: a media file cannot be stat'ed (a drive unplugged, a folder renamed), so what was made from it cannot be matched to it. */
function current(p: Project) {
  const soft = <T,>(f: () => T): T | null => { try { return f(); } catch (e) { if (e instanceof EditError) return null; throw e; } };
  const tl = soft(() => p.load()), namer = tl && soft(() => playNamer(p, tl));
  const media = tl && Object.values(tl.assets ?? {}).flatMap((a) => { const abs = a?.path ? p.abs(a.path) : null; return abs ? [{ abs, stamp: fileStamp(abs) }] : []; });
  const made = (name: (abs: string, stamp: string | null) => string) => media && new Set(media.map((m) => name(m.abs, m.stamp)));
  return { revision: tl?.revision, namer, away: !media || media.some((m) => m.stamp === null), words: made(transcriptName), catalogs: made(catalogName) };
}
type Current = ReturnType<typeof current>;

/** Every kind of generated file; a file is of the first row of its area that matches (at: its path below the area, with "/").
 *  asked: the timeline would ask for that name now; not asked = stale. No rule: its name does not tell. needed: one that is asked for is read back and prepare
 *  does not make it, so it is referenced, as are the files prepare's owner lists (Referenced). again: what makes such a file again. */
const KINDS: { area: Area; kind: string; at: RegExp; asked?: (name: string, now: Current) => boolean; needed?: true; again?: string }[] = [
  { area: "cache", kind: "words", at: /(^|\/)words-[^/]*$/, asked: (n, now) => now.away || now.words!.has(n), needed: true, again: "transcripts: open the Transcript panel or run index_moments words=true (needs a transcription engine)" },
  { area: "cache", kind: "moments", at: /(^|\/)moments-[^/]*$/, asked: (n, now) => now.away || now.catalogs!.has(n), needed: true, again: "moment catalogs: run index_moments" },
  ...["matte", "smooth", "stems", "subject", "track", "surface", "screen", "dark"].map((kind) => ({ area: "cache" as const, kind, at: new RegExp(`(^|/)${kind}-[^/]*$`) })),
  { area: "cache", kind: "other", at: /^/ },
  { area: "previews", kind: "play", at: /^ui\/play-[^/]*$/, asked: (n, now) => !now.namer || !playStale(n, now.namer) },
  { area: "previews", kind: "library", at: /^ui\/library(\/|$)/, asked: (n) => !libraryStale(n) },
  { area: "previews", kind: "ui", at: /^ui(\/|$)/ },
  { area: "previews", kind: "chat", at: /^chat\//, asked: (n, now) => now.revision === undefined || !chatFrameStale(n, now.revision) },
  { area: "previews", kind: "frames", at: /^/ },
];

/** temp output of a write that is still running (pid in the name: safe-write.ts partPid) */
const inFlight = (f: string) => { const pid = partPid(f); return pid !== null && alive(pid); };

/** regular files under dir; symlinks (files or directories) are never followed, counted or deleted */
function files(dir: string): string[] {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch (e: any) { if (e.code === "ENOENT") return []; throw e; }
  return ents.flatMap((d) => { const f = join(dir, d.name); return d.isDirectory() ? files(f) : d.isFile() ? [f] : []; });
}

/** realpath of an area directory of the project (null if absent); a linked area fails closed (safe-write.ts plainArea) */
const areaRoot = (p: Project, dir: string) => plainArea(p.root, dir);

/** The generated files the current timeline uses, from their owner (prepare.ts referencedFiles): storage counts and removes files, it does not read the edit. */
export interface References { files: ReadonlySet<string>; unknown: ReadonlySet<string>; missing: string[] }
export type Referenced = () => References;

function entries(p: Project, referenced: Referenced, area?: Area): { es: Entry[]; missing: string[] } {
  const ref: References = area === "previews" ? { files: new Set(), unknown: new Set(), missing: [] } : referenced(); // the files the timeline uses are in the cache dir: skip that walk for the automatic preview cap
  const out: Entry[] = [];
  let now: Current | undefined;
  for (const [a, dir] of [["cache", cacheDir(p.root)], ["previews", join(p.root, "previews")]] as const) {
    if (area && a !== area) continue;
    const root = areaRoot(p, dir);
    if (root) for (const f of files(dir)) {
      const st = lstatSync(f, { throwIfNoEntry: false });
      if (!st?.isFile() || inFlight(f)) continue;
      const below = relative(dir, f), at = below.split(sep).join("/"), k = KINDS.find((x) => x.area === a && x.at.test(at))!;
      const asked = k.asked?.(basename(f), (now ??= current(p)));
      const unsure = a === "cache" && ref.unknown.has(k.kind) && !ref.files.has(f); // it may be what a missing file's request made: nothing could make it again now
      out.push({ area: a, root, path: f, real: join(root, below), bytes: st.size, mtime: st.mtimeMs, kind: k.kind, again: k.again, referenced: unsure || ref.files.has(f) || (!!k.needed && !!asked), stale: asked === false, unsure });
    }
  }
  return { es: out, missing: ref.missing };
}

const missingHint = (es: Entry[]) => {
  const n = es.filter((e) => e.unsure).length;
  return n ? "media files are missing (missing_media), so which of " + n + " cached files were made from them cannot be told: they are kept. Restore the files, or move their clips to the new path (validate lists the steps)" : "";
};

const sum = (es: { bytes: number }[]) => ({ files: es.length, mb: +(es.reduce((n, e) => n + e.bytes, 0) / MB).toFixed(2) });
const days = (ms: number) => +((Date.now() - ms) / 864e5).toFixed(2);
/** regular files under dir, summed (no area checks: the dir is only read) */
const sizeOf = (dir: string) => sum(files(dir).map((f) => ({ bytes: lstatSync(f, { throwIfNoEntry: false })?.size ?? 0 })));

/** The user cache's folders that area shared cleans, with the names AgentCut gives files there (hdr-lut.ts; vision.ts: only a subject analysis is made with no
 *  project open), and those of a write a process that is gone left behind. Any other file there is not AgentCut's: not counted, never removed. */
const SHARED = {
  luts: { dir: "luts", name: /^[0-9a-f]{64}(\.part-\d+-[0-9a-f]{12})?\.cube$/ },
  analyses: { dir: "vision", name: /^subject-[0-9a-f]{20}(\.part-\d+-[0-9a-f]{12})?\.json$/ },
};
type SharedFile = Pick<Entry, "root" | "path" | "real" | "bytes"> & { building?: boolean };
/** The files of one shared folder a cleanup may choose from; a linked folder is refused (unsafe_cache_dir). */
function sharedFiles(k: keyof typeof SHARED): SharedFile[] {
  const dir = join(userCache(), SHARED[k].dir), root = plainArea(userCache(), dir);
  if (!root) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && SHARED[k].name.test(d.name) && !inFlight(d.name))
    .map((d) => ({ root, path: join(dir, d.name), real: join(root, d.name), bytes: lstatSync(join(dir, d.name), { throwIfNoEntry: false })?.size ?? 0 }));
}
/** The folder in cache info: a linked one is not read and is reported refused, as the proxies' is, rather than failing the whole info. */
function sharedInfo(k: keyof typeof SHARED) {
  try { return { ...sum(sharedFiles(k)), removable: true }; }
  catch (e) { if (!(e instanceof EditError)) throw e; return { ...sum([]), removable: false, refused: e.toJSON() }; }
}

/** What the project and the user cache hold, by owner and kind, and what a cleanup (cache prune with no size) would free now. Reads only. */
export function cacheInfo(p: Project, referenced: Referenced) {
  const { es, missing } = entries(p, referenced), area = (a: string) => es.filter((e) => e.area === a);
  const kinds = (list: Entry[]) => Object.fromEntries([...new Set(list.map((e) => e.kind))].sort().map((k) => {
    const of = list.filter((e) => e.kind === k);
    return [k, { ...sum(of), referenced: of.filter((e) => e.referenced).length, stale: of.filter((e) => e.stale).length }];
  }));
  const detail = (a: string) => {
    const list = area(a), times = list.map((e) => e.mtime);
    return { ...sum(list), referenced: sum(list.filter((e) => e.referenced)), stale: sum(list.filter((e) => e.stale)), kinds: kinds(list),
      oldest_days: list.length ? days(Math.min(...times)) : null, newest_days: list.length ? days(Math.max(...times)) : null };
  };
  // render scratch dirs: not pruned by size or age (a render may be using them); `cache prune` and each render or prepare remove those of a process that is gone (sweepStale), so they are counted apart from `total`
  const tmpDir = scratchRoot(p.root), tmp = areaRoot(p, tmpDir) ? files(tmpDir).map((f) => ({ bytes: lstatSync(f, { throwIfNoEntry: false })?.size ?? 0 })) : [];
  const hold = heldFiles(), reclaim = es.filter((e) => !e.referenced && !hold.has(e.real));
  const uc = userCache(), runs = deadRuns(), made = es.reduce((n, e) => n + e.bytes, 0), gb = (mb: number) => (mb / 1024).toFixed(1);
  return {
    project: p.root, total: sum(es), reclaimable: sum(reclaim),
    ...(missing.length ? { missing_media: missing } : {}),
    ...(es.some((e) => e.unsure) ? { hint: missingHint(es) } : {}),
    ...(made > LARGE_PROJECT_GB * GB ? { warnings: [`this project's generated files (cache and previews) take ${gb(made / MB)} GB, more than ${LARGE_PROJECT_GB} GB: 'agentcut cache prune' (MCP: cache action=prune) frees ${gb(sum(reclaim).mb)} GB now; with --max-mb N (max_mb) it also takes files the timeline still uses`] } : {}),
    cache: { dir: cacheDir(p.root), ...detail("cache") }, previews: { dir: join(p.root, "previews"), max_mb: PREVIEWS_MAX_MB(), ...detail("previews") }, tmp: { dir: tmpDir, ...sum(tmp) },
    /** the person's files: counted, never removed by a cleanup */
    user: { media: sizeOf(join(p.root, "media")), renders: sizeOf(join(p.root, "renders")), fonts: sizeOf(join(p.root, "fonts")), history: sizeOf(join(p.root, ".agentcut", "history")) },
    /** the user cache every project shares: proxies are removable (cache prune area=proxies), the HDR LUTs and the analyses made with no project open too (area=shared); downloads are never removed;
     *  helper_runs: the vision helper's run dirs a gone process left (cache prune, prepare and render remove them) */
    shared: { dir: uc, proxies: proxyInfo(), luts: sharedInfo("luts"),
      models: { ...sizeOf(join(uc, "models")), removable: false }, analyses: sharedInfo("analyses"),
      helper_runs: { dir: helperRuns(), dirs: runs.length, ...sum(runs.flatMap(files).map((f) => ({ bytes: lstatSync(f, { throwIfNoEntry: false })?.size ?? 0 }))), removable: true } },
  };
}

/** "7d", "12h", "30m", "90s" or plain seconds -> ms */
function parseAge(v: string | number): number {
  const m = /^(\d+(?:\.\d+)?)\s*(d|h|m|s)?$/.exec(String(v).trim());
  if (!m) throw new EditError(`bad age '${v}'`, "bad_value", "use e.g. 7d, 12h, 30m, 90s or seconds");
  return Number(m[1]) * { d: 864e5, h: 36e5, m: 6e4, s: 1e3 }[(m[2] ?? "s") as "d"];
}

/** the file's parent still resolves under its area root (a directory swapped for a symlink since the walk would not); false if already gone */
const contained = (e: Pick<Entry, "root" | "path">) => insideArea(e.root, e.path);


/** The vision helper's run dirs (`vision-<pid>-xxxxxx` in <user cache>/helper-runs) whose process is gone: a run removes its own, a SIGKILL leaves it. */
function deadRuns() {
  let ents;
  try { ents = readdirSync(helperRuns(), { withFileTypes: true }); } catch { return []; }
  return ents.filter((d) => { const pid = runPid(d.name); return d.isDirectory() && pid !== null && !alive(pid); }).map((d) => join(helperRuns(), d.name));
}

/** Remove what a dead process left behind (SIGKILL, crash, power loss; catchable stops clean up after themselves), run at the
 *  start of prepare, of render and of cache prune. Deletes only (a) `.part-<pid>-` files in the project cache dir, (b) `render-<pid>-xxxxxx`, `upload-<pid>-xxxxxx` and
 *  `proposal-<pid>-xxxxxx` directories in <project>/.agentcut/tmp and (c) `vision-<pid>-xxxxxx` run dirs in <user cache>/helper-runs, only when `alive(pid)` is false (ESRCH only). Every target is a direct child of a
 *  directory that realpath-resolves to where it claims to be under the project or the user cache (symlinked areas are skipped, never followed),
 *  is re-checked with `contained` right before the delete, and is never a symlink. A pid that was reused by an unrelated live
 *  process looks alive and keeps its file: the safe direction. Names carry no host, so a project shared over a network
 *  filesystem by several machines is out of scope. */
export function sweepStale(p: Project) {
  // Housekeeping must never fail the user's render or prepare: any error with a `code` (an fs error such as EBUSY / EPERM while an
  // orphan still holds a file, or an EditError from the containment checks) leaves that entry for the next sweep. A containment
  // failure never reaches the delete.
  const soft = <T,>(f: () => T, otherwise: T): T => { try { return f(); } catch (e: any) { if (typeof e?.code === "string") return otherwise; throw e; } };
  const list = (dir: string) => soft(() => readdirSync(dir, { withFileTypes: true }), []);
  const plain = (dir: string) => soft(() => areaRoot(p, dir), null);
  const swept: { bytes: number }[] = []; // one per file removed, counted before the delete
  const rm = (e: Pick<Entry, "root" | "path">, recursive: boolean) => soft(() => {
    if (!contained(e)) return;
    const gone = (recursive ? files(e.path) : [e.path]).map((f) => ({ bytes: lstatSync(f, { throwIfNoEntry: false })?.size ?? 0 }));
    rmSync(e.path, { recursive, force: true });
    swept.push(...gone);
  }, undefined);
  const cache = cacheDir(p.root), cacheRoot = plain(cache);
  if (cacheRoot) for (const d of list(cache)) { // the cache dir is flat: direct children only, regular files only
    const pid = partPid(d.name);
    if (d.isFile() && pid !== null && !alive(pid)) rm({ root: cacheRoot, path: join(cache, d.name) }, false);
  }
  const tmp = scratchRoot(p.root), tmpRoot = plain(tmp);
  if (tmpRoot) for (const d of list(tmp)) {
    const pid = scratchPid(d.name);
    if (d.isDirectory() && pid !== null && !alive(pid)) rm({ root: tmpRoot, path: join(tmp, d.name) }, true);
  }
  const runsRoot = soft(() => plainArea(userCache(), helperRuns()), null);
  if (runsRoot) for (const d of deadRuns()) rm({ root: runsRoot, path: d }, true);
  return sum(swept);
}

/** A file a cleanup asks to have removed. wanted: asked again before each later try of one Windows keeps open (removeInAreaWhenFree). */
interface Ask { root: string; path: string; wanted: () => boolean }
type Removal = Awaited<ReturnType<typeof removeInAreaWhenFree>>;

/** Delete generated files of the project (area: cache or previews; both by default), or, whole, what every project shares and AgentCut makes again: the source proxies (area proxies), or the HDR LUTs and the analyses made with no project open (area shared). Only files older than
 *  olderThan (if given) are eligible. Without maxMb: every eligible unreferenced file. With maxMb: eligible files until the total is <= maxMb - stale first,
 *  then the other unreferenced ones, oldest first, and referenced ones (the hint says what makes them again) only if that is not enough. A file a live reader holds (holds.ts:
 *  a cached picture's matte or LUT, a running render's mattes and stems, a Play the page shows) is left and listed in held. A file another process holds open (Windows: its delete fails EBUSY) is waited
 *  for, IN_USE_WAIT_MS for the whole prune, then left and listed in in_use. dryRun: the same choice, nothing removed. User data is never in an area. */
export async function prune(p: Project, referenced: Referenced, o: { maxMb?: number; olderThan?: string | number; area?: (typeof PRUNE_AREAS)[number]; keep?: string[]; dryRun?: boolean; signal?: AbortSignal } = {}) {
  if (o.maxMb !== undefined && !(o.maxMb >= 0)) throw new EditError("max_mb must be a number >= 0", "bad_value");
  if (o.area !== undefined && !PRUNE_AREAS.includes(o.area)) throw new EditError(`unknown cache area ${JSON.stringify(o.area)}`, "bad_value", `one of ${PRUNE_AREAS.join(", ")}`);
  let until = 0; // one deadline for the whole prune, from its first wait: hashing before it does not use it up
  const hashes = hashScope(o.signal); // which files are referenced depends on their media's hashes
  const run = async <T>(chosen: Generator<Ask | NeedsHash, T, Removal>) => {
    let step = hashes.run(() => chosen.next());
    while (!step.done) {
      const ask = step.value;
      let done: Removal = "kept";
      if (ask instanceof NeedsHash) await hashes.add(ask);
      else {
        done = removeInArea(ask.root, ask.path, 0); // only a file in use is waited for: the rest go with no await between the choice and the delete
        if (done === "in_use") done = await removeInAreaWhenFree(ask.root, ask.path, (until ||= Date.now() + IN_USE_WAIT_MS), () => hashes.run(ask.wanted), o.signal);
      }
      step = hashes.run(() => chosen.next(done));
    }
    return step.value;
  };
  if (o.area === "proxies" || o.area === "shared") {
    const [what, hint] = o.area === "proxies" ? ["proxies are", "AGENTCUT_PROXY_MAX_MB bounds them as they are made"] : ["shared LUTs and analyses are", "leave both out: they are made again when needed"];
    if (o.maxMb !== undefined || o.olderThan !== undefined) throw new EditError(`the ${what} pruned whole: max_mb and older_than are for the project's areas`, "bad_value", hint);
    return run(pruneShared(o.area === "proxies" ? proxyFiles() : [...sharedFiles("luts"), ...sharedFiles("analyses")], !!o.dryRun));
  }
  return (await run(pruneEntries(p, referenced, { ...o, area: o.area }))).result;
}

/** Remove every one of `all` (files of the user cache) that no reader holds and this process is not building; dryRun: name them, remove nothing. */
function* pruneShared(all: SharedFile[], dryRun: boolean) {
  const out: SharedFile[] = [], held: string[] = [], busy: string[] = [];
  let hold = heldFiles(), waited = false; // after a wait, what readers hold is looked at again
  for (const x of all) {
    if (waited) hold = heldFiles();
    if (hold.has(x.real) || x.building) { held.push(x.path); continue; }
    const done: Removal = dryRun ? "removed" : yield { root: x.root, path: x.path, wanted: () => { waited = true; return !heldFiles().has(x.real); } };
    if (done === "in_use") busy.push(x.path);
    else if (done === "kept") held.push(x.path);
    else out.push(x);
  }
  return { ...(dryRun ? { dry_run: true } : {}), removed: sum(out), removed_referenced: 0, removed_stale: 0, files: out.map((x) => x.path), held, in_use: busy, left: sum(all.filter((x) => !out.includes(x))) };
}

function* pruneEntries(p: Project, referenced: Referenced, o: { maxMb?: number; olderThan?: string | number; area?: Area; keep?: string[]; dryRun?: boolean }) {
  let es: Entry[], missing: string[];
  for (;;) {
    try { ({ es, missing } = entries(p, referenced, o.area)); break; }
    catch (x) { if (!(x instanceof NeedsHash)) throw x; yield x; }
  }
  const cutoff = o.olderThan !== undefined ? Date.now() - parseAge(o.olderThan) : Infinity, hold = heldFiles();
  const eligible = es.filter((e) => e.mtime < cutoff && !e.unsure && !o.keep?.includes(e.path))
    .sort((a, b) => Number(a.referenced) - Number(b.referenced) || Number(b.stale) - Number(a.stale) || a.mtime - b.mtime);
  let total = es.reduce((n, e) => n + e.bytes, 0);
  const removed: Entry[] = [], held: Entry[] = [], kept: Entry[] = [];
  // after a wait the choice is old: a reader may hold the file now, it may have been written again, or the timeline may use it now
  let waited = false, saved = fileStamp(p.file), refd = new Set(es.filter((e) => e.referenced).map((e) => e.path));
  let unread: NeedsHash | undefined; // a save brought in a file not yet hashed: hash it, then judge the entry again
  const changed = (e: Entry) => {
    const now = fileStamp(p.file);
    if (now !== saved) { // a save may use it now
      try { refd = new Set(entries(p, referenced, o.area).es.filter((x) => x.referenced).map((x) => x.path)); }
      catch (x) { if (!(x instanceof NeedsHash)) throw x; unread = x; return true; }
      saved = now;
    }
    const st = lstatSync(e.path, { throwIfNoEntry: false });
    return !!st && (st.mtimeMs !== e.mtime || (!e.referenced && refd.has(e.path)));
  };
  for (let i = 0; i < eligible.length; i++) {
    const e = eligible[i];
    if (o.maxMb !== undefined ? total <= o.maxMb * MB : e.referenced) break;
    if (waited ? heldFiles().has(e.real) : hold.has(e.real)) { kept.push(e); continue; }
    if (waited && changed(e)) {
      if (unread) { yield unread; unread = undefined; i--; }
      continue;
    }
    if (o.dryRun) { total -= e.bytes; removed.push(e); continue; }
    const done: Removal = yield { root: e.root, path: e.path, wanted: () => { waited = true; return !heldFiles().has(e.real) && !changed(e); } };
    if (unread) { yield unread; unread = undefined; i--; continue; }
    if (done === "in_use") held.push(e); // one still open (Windows) when the wait is over stays, listed in in_use
    if (done === "kept" && heldFiles().has(e.real)) kept.push(e);
    if (done !== "removed") continue;
    total -= e.bytes;
    removed.push(e);
  }
  const rel = (e: Entry) => relative(p.root, e.path).split(sep).join("/");
  const used = removed.filter((e) => e.referenced), again = [...new Set(used.flatMap((e) => e.again ?? []))];
  const hint = [used.some((e) => !e.again) && (o.dryRun ? "referenced files would be removed: prepare makes them again" : "referenced files were removed: run prepare before the next preview/render"),
    again.length && `${o.dryRun ? "files still needed would be removed" : "files still needed were removed"}; to make them again, with their media there - ${again.join("; ")}`,
    kept.length && "the files in held are in use by an open reader (a cached picture, a Play) or a running render: close it or let it end, then prune again",
    held.length && "the files in in_use are open in another process: close it, then prune again", missingHint(es)].filter(Boolean).join("; ");
  if (!o.dryRun) for (const k of counted.keys()) if (k.startsWith(p.root + "|")) counted.delete(k);
  const result = { ...(o.dryRun ? { dry_run: true } : {}), removed: sum(removed), removed_referenced: removed.filter((e) => e.referenced).length, removed_stale: removed.filter((e) => e.stale).length,
    files: removed.slice(0, 50).map(rel), held: kept.map(rel), in_use: held.map(rel), left: { files: es.length - removed.length, mb: +(total / MB).toFixed(2) }, ...(missing.length ? { missing_media: missing } : {}),
    ...(hint ? { hint } : {}) };
  return { result, left: total };
}

// ------------------------------------------------------------------ darkness memo of the black-frame scan
// One file per caller key: source frame number or composite sample index -> bright pixels of the scan picture.
// The caller keys the memo on the inputs that were drawn. Rebuildable, so prune takes it before anything referenced.
const darkFile = (root: string, key: string) => join(cacheDir(root), `dark-${createHash("sha1").update(key).digest("hex").slice(0, 24)}.json`);

/** The memo for `key`: empty when there is none, when it cannot be read, or when the file is not a memo of exactly this key (all read as a miss; the next save rewrites it). A read never fails the review. */
export function loadDarkMemo(root: string, key: string): Map<number, number> {
  const frames = new Map<number, number>(), f = darkFile(root, key);
  let text: string;
  try { if (!lstatSync(f).isFile()) return frames; text = readFileSync(f, "utf8"); } catch { return frames; }
  let j: any;
  try { j = JSON.parse(text); } catch { return frames; }
  if (j?.key !== key || !Array.isArray(j.runs)) return frames;
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  const out = new Map<number, number>();
  for (const run of j.runs) {
    if (!Array.isArray(run) || !ok(run[0]) || !Array.isArray(run[1]) || !run[1].every(ok)) return frames;
    run[1].forEach((n: number, i: number) => out.set(run[0] + i, n));
  }
  return out;
}

/** Write the memo for `key`: runs of consecutive frames. A review only reads the project, so a cache folder it cannot write (read-only volume, a link) costs the speed-up, not the review. */
export function saveDarkMemo(root: string, key: string, frames: Map<number, number>) {
  const runs: [number, number[]][] = [];
  for (const n of [...frames.keys()].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last && last[0] + last[1].length === n) last[1].push(frames.get(n)!); else runs.push([n, [frames.get(n)!]]);
  }
  try { writeFile(darkFile(root, key), JSON.stringify({ key, runs }), root); }
  catch (e: any) { if (!(e instanceof EditError && ["not_writable", "unsafe_path", "unsupported_fs"].includes(e.code))) throw e; }
}

/** previews/ bytes this process counted, by project root and budget, and when: a write adds its own size, so the cap walks the folder at most once per RECOUNT_MS
 *  while it is under budget (what other processes put there meanwhile is counted at the next walk; they cap it too). Any prune of the project forgets the count. */
const counted = new Map<string, { bytes: number; at: number }>();
const RECOUNT_MS = 5000;

/** Automatic bound on previews/ after writing `written` (AGENTCUT_PREVIEWS_MAX_MB, default 200; 0 disables): stale previews first, then the oldest; the files
 *  just written and those a reader holds stay. Outputs elsewhere (-o) are not touched. Non-blocking on busy files (waitMs: 0). */
export function capPreviews(p: Project, ...written: string[]) {
  const max = PREVIEWS_MAX_MB(), dir = join(p.root, "previews"), mine = written.filter((w) => w.startsWith(dir + sep));
  if (!(max > 0) || !mine.length) return;
  const key = `${p.root}|${max}`, c = counted.get(key), now = Date.now();
  if (c && now - c.at < RECOUNT_MS) {
    c.bytes += mine.reduce((n, w) => n + (lstatSync(w, { throwIfNoEntry: false })?.size ?? 0), 0);
    if (c.bytes <= max * MB) return;
  }
  const chosen = pruneEntries(p, () => ({ files: new Set(), unknown: new Set(), missing: [] }), { maxMb: max, area: "previews", keep: written });
  let step = chosen.next();
  while (!step.done) { const ask = step.value as Ask; step = chosen.next(removeInArea(ask.root, ask.path, 0)); } // one try: an automatic cap does not wait. Previews ask for no hash
  const { left } = step.value;
  counted.set(key, { bytes: left, at: now });
}
