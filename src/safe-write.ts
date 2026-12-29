// The only way AgentCut creates files and directories in a project tree (and in its own user dirs: feedback, font cache).
// A folder written by someone else may hold symlinks or hard links at any path we write, so nothing here follows one:
//  - directories are walked with lstat, one component at a time, below a trusted base (the project root, which itself may be a symlink);
//  - files are created under a new random sibling name (O_EXCL) and renamed over the final name, which replaces a link there
//    instead of writing through it;
//  - the one append (feedback) opens with O_NOFOLLOW and refuses a file with other hard links.
// A refused path is an EditError "unsafe_path"; there is no fallback to a plain write. Lock and project files are created with a hard
// link, so a volume without hard links is refused with "unsupported_fs".
import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { copyFile as copy, open } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { EditError } from "./model.ts";
import { notice } from "./notice.ts";
import { alive } from "./reaper.ts";

const refuse = (what: string) => new EditError(`${what} is not a plain directory or file here (symlink or link?)`, "unsafe_path",
  "AgentCut never writes through symlinks or hard links: replace it with a real directory (or file)");
/** A folder the user cannot write to, as a named error naming it: the nearest one that exists (a recursive mkdir reports the path it was
 *  asked for, not the component that was refused); null for any other error. */
export function notWritable(e: { code?: string; path?: string }, folder?: string): EditError | null {
  if (!["EACCES", "EPERM", "EROFS"].includes(e.code ?? "")) return null;
  let dir = folder ?? (e.path ? dirname(e.path) : ".");
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return new EditError(`cannot write in ${dir} (${e.code})`, "not_writable",
    `make ${dir} writable, or choose another folder${e.code === "EPERM" ? "; EPERM can also mean the file is in use by another program or the folder is protected by the system" : ""}`, e.path);
}
/** a path relative to a folder (path.relative) that leaves it: "..", a "../" segment, or another root; a name inside it that starts with ".." stays inside */
export const outside = (rel: string) => rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);

/** exists, a dangling symlink included (existsSync follows the link, so a dangling one reads as absent) */
export const lexists = (f: string) => { try { lstatSync(f); return true; } catch (e: any) { if (e.code === "ENOENT") return false; throw e; } };

/** Walk `dir` (the base itself or a path below it) from `base`, one component at a time with lstat. One that exists as anything but a
 *  real directory is refused. With `make`, a missing one is made with a non-recursive mkdir (and the base is created if missing);
 *  without, the walk ends at the first missing component. */
function walk(base: string, dir: string, make: boolean): string {
  base = resolve(base); dir = resolve(dir);
  const rel = relative(base, dir);
  if (outside(rel)) throw new EditError(`${dir} is not inside ${base}`, "unsafe_path", "AgentCut writes only below the project folder");
  if (make) try { mkdirSync(base, { recursive: true }); } catch (e: any) { throw notWritable(e) ?? e; }
  let d = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    d = join(d, part);
    let st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) {
      if (!make) break;
      try { mkdirSync(d); continue; } catch (e: any) { if (e.code !== "EEXIST") throw notWritable(e) ?? e; st = lstatSync(d); } // another process made it first
    }
    if (!st.isDirectory()) throw refuse(relative(base, d));
  }
  return dir;
}

/** `dir` (the base itself or a path below it) as real directories. `base` is trusted and created if missing; every component below it
 *  is lstat-checked, and one that exists as anything but a real directory is refused before anything is created. */
export const ensureDir = (base: string, dir: string) => walk(base, dir, true);

/** The same checks, creating nothing: refuses what ensureDir would refuse. */
export const checkDir = (base: string, dir: string) => { walk(base, dir, false); };

/** realpath, or null for a path that does not exist (or is a dangling or looping link) */
const real = (p: string) => { try { return realpathSync.native(p); } catch (e: any) { if (["ENOENT", "ENOTDIR", "ELOOP"].includes(e.code)) return null; throw e; } };

/** `dir` as a path below `base`, or null when it is not in the project. A path counts as inside when `base` or any ancestor of it
 *  is the same directory as `base` (compared by realpath): the project under another spelling (a link to it, a link to its parent,
 *  /private/var for /var, another letter case) is the project. The SHALLOWEST such ancestor is used, so the part below it is walked
 *  from the project root with lstat whatever links its own components are: a link inside the project that points at the root itself
 *  (previews/ -> root) must still be walked and refused, which the deepest match would skip. */
function below(base: string, dir: string): string | null {
  base = resolve(base);
  const root = real(base);
  if (root === null) { const rel = relative(base, dir); return outside(rel) ? null : dir; } // not made yet: only the spelling given can be judged
  let hit: string | null = null;
  for (let a = dir; ; a = dirname(a)) {
    if (real(a) === root) hit = a;
    if (dirname(a) === a) return hit === null ? null : join(base, relative(hit, dir));
  }
}

/** The directory of `file`. In the project (see `below`): ensured as above. Elsewhere (no base, or an output path the user typed
 *  outside the project): the user's chosen location, created with mkdir -p; the file itself is still written by the rules below. */
function ensureParent(file: string, base?: string) {
  const dir = dirname(resolve(file)), inner = base ? below(base, dir) : null;
  if (inner !== null) ensureDir(base!, inner);
  else try { mkdirSync(dir, { recursive: true }); } catch (e: any) { throw notWritable(e) ?? e; }
  // the folder is known now: an external writer (ffmpeg) would only fail after the work it was started for
  try { accessSync(dir, constants.W_OK | constants.X_OK); } catch (e: any) { throw notWritable(e, dir) ?? e; }
}

/** The project root `root`, made if missing, on a volume that supports hard links (see createExclusive): one probe with the same
 *  primitive. When it refuses, or anything else fails, the directories this call made are removed again (and only those). */
export function ensureRoot(root: string) {
  root = resolve(root);
  const missing: string[] = [];
  for (let d = root; !lexists(d); d = dirname(d)) missing.push(d);
  const made: string[] = [];
  try {
    for (const d of missing.reverse()) { try { mkdirSync(d); made.push(d); } catch (e: any) { if (e.code !== "EEXIST") throw notWritable(e) ?? e; } }
    probeLinks(root);
  } catch (e) {
    for (const d of made.reverse()) { try { rmdirSync(d); } catch { break; } } // deepest first; rmdir only removes an empty directory
    throw e;
  }
}

/** A new name next to `file`, `<name>.part-<pid>-<rand><ext>` (the extension is kept so ffmpeg picks the muxer; cache.ts treats
 *  `.part-<pid>-` as in flight while the pid lives: partPid). Nothing exists at it. */
const nameBeside = (file: string) => { const ext = extname(file); return `${file.slice(0, file.length - ext.length)}.part-${process.pid}-${randomBytes(6).toString("hex")}${ext}`; };

/** A new name for something an external program (ffmpeg, the vision helper) writes before `commit`; the directory is ensured first. */
export function tmpSibling(file: string, base?: string): string {
  ensureParent(file, base);
  return nameBeside(file);
}

/** A new folder next to `dir` to fill before commitDir: what an external program writes lands there, never at the final name. */
export function stageDir(dir: string, base?: string): string {
  const staged = tmpSibling(dir, base);
  try { mkdirSync(staged); } catch (e: any) { throw notWritable(e) ?? e; }
  return staged;
}
/** Give the folder stageDir made its final name. Whatever is at that name already stays: it is refused. */
export function commitDir(staged: string, dir: string) {
  if (lexists(dir)) throw new EditError(`${dir} already exists`, "exists", "export to another name, or move that folder away");
  try { renameSync(staged, dir); } catch (e: any) { throw notWritable(e) ?? e; }
}

/** Short tag of this machine in the part files it writes: a pid means nothing on another machine that shares the output folder. */
export const HOST_TAG = createHash("sha1").update(hostname()).digest("hex").slice(0, 8);

/** tmpSibling for an output file that a later write of it sweeps after a crash (sweepDeadParts): `<name>.part-<pid>-<HOST_TAG>-<12 hex><ext>`,
 *  HOST_TAG before the random part. */
export function partSibling(file: string, base?: string): string {
  const p = tmpSibling(file, base), cut = p.length - extname(file).length - 13;
  return `${p.slice(0, cut)}-${HOST_TAG}${p.slice(cut)}`;
}

/** The pid in a name tmpSibling or partSibling made, or null for any other name. */
export const partPid = (name: string) => { const m = /\.part-(\d+)-/.exec(name); return m ? Number(m[1]) : null; };
/** Exactly a name tmpSibling or partSibling makes, for a walk over the person's own files: a name that only holds ".part-<digits>-" is theirs. */
export const isTempName = (name: string) => /\.part-\d+-(?:[0-9a-f]{8}-)?[0-9a-f]{12}(?:\.[^.]*)?$/.test(name);

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Remove the part files a dead process of this machine left beside `file` (SIGKILL, power loss, a second signal that skipped its cleanup). Only the exact
 *  names partSibling makes for `file` (untagged names and other machines' tags stay: a shared folder may hold their live writes), as direct regular-file
 *  children of its directory (links are not files here), whose pid is provably gone (`alive`). Housekeeping: it never throws. */
export function sweepDeadParts(file: string) {
  const ext = extname(file), dir = dirname(file);
  const re = new RegExp(`^${escapeRe(basename(file, ext))}\\.part-(\\d+)-${HOST_TAG}-[0-9a-f]{12}${escapeRe(ext)}$`);
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const m = re.exec(d.name);
      if (d.isFile() && m && !alive(Number(m[1]))) rmSync(join(dir, d.name), { force: true });
    }
  } catch { /* no directory yet, or busy: the next write sweeps */ }
}

/** The scratch folders of a project, `<project>/.agentcut/tmp/<kind>-<pid>-<mkdtemp suffix>/`: a render's (or a library preview's), an upload's and
 *  the media of an edit waiting for review (project.ts holdStaged).
 *  cache.ts sweepStale removes one whose pid is gone (scratchPid). */
const SCRATCH_KINDS = ["render", "upload", "proposal"] as const;
export const scratchRoot = (root: string) => join(root, ".agentcut", "tmp");
/** A new scratch folder of `kind` under project `root` (the tmp folder is ensured first). */
export const scratchDir = (root: string, kind: (typeof SCRATCH_KINDS)[number]) => mkdtempSync(join(ensureDir(root, scratchRoot(root)), `${kind}-${process.pid}-`));
const SCRATCH_NAME = new RegExp(`^(?:${SCRATCH_KINDS.join("|")})-(\\d+)-[A-Za-z0-9]{6}$`);
/** The pid in a name scratchDir made, or null for any other name. */
export const scratchPid = (name: string) => { const m = SCRATCH_NAME.exec(name); return m ? Number(m[1]) : null; };

/** A new temp folder of `kind` in the OS tmpdir, `agentcut-<kind>-<pid>-<mkdtemp suffix>` (its owner removes it when done). A SIGKILL skips that, so
 *  the folders of `kind` whose process is gone are removed first: direct child folders of tmpdir with exactly that name whose pid is not `alive`
 *  (names without a pid, from before, cannot be attributed and stay for the OS). Housekeeping: a sweep error never fails the caller. */
export function osTemp(kind: "libref" | "audio" | "vo" | "tts" | "asr" | "chat") {
  const base = tmpdir(), re = new RegExp(`^agentcut-${kind}-(\\d+)-[A-Za-z0-9]{6}$`);
  let left: { name: string; isDirectory(): boolean }[] = [];
  try { left = readdirSync(base, { withFileTypes: true }); } catch { /* unreadable: the next one sweeps */ }
  for (const d of left) {
    const m = re.exec(d.name);
    if (d.isDirectory() && m && !alive(Number(m[1]))) try { rmSync(join(base, d.name), { recursive: true, force: true }); } catch { /* busy or refused: passed over, the next one tries again */ }
  }
  return mkdtempSync(join(base, `agentcut-${kind}-${process.pid}-`));
}

/** Remove a temp file or folder of an operation that is ending (its `finally`), best effort: it never throws, so it cannot replace the
 *  operation's result or its own error. Windows keeps a file busy (EBUSY, EPERM) for a moment after the process that wrote it exited;
 *  that is retried for about 1.5 s. One it gives up on is named on stderr (notice: never blocks, never ends the process). A project's render and
 *  analysis temps are swept later by the dead pid in their name (cache.ts sweepStale, sweepDeadParts), the OS temp folders by the next of their kind (osTemp). */
export async function removeTemp(path: string) {
  for (let wait = 50; ; wait *= 2) {
    try { rmSync(path, { recursive: true, force: true }); live.delete(path); return; }
    catch (e: any) {
      if (wait > 800 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(e.code)) {
        notice(`agentcut: could not remove the temp ${path} (${e.code ?? e.message}); delete it once nothing uses it`);
        return; // still listed: a stopping server tries it once more (removeLiveTemps)
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Temps of renders (part files, scratch folders), each listed until its own removeTemp has removed it: removeLiveTemps removes them when this
 *  process must end before that (the MCP server at the end of its stop's budget), or tries again one that removeTemp gave up on. A part already
 *  committed is no longer at its path, and its removeTemp unlists it. */
const live = new Set<string>();
/** List `path` (made by the caller) for removeLiveTemps; its removeTemp unlists it. */
export function liveTemp(path: string): string { live.add(path); return path; }
/** Remove every listed temp now, synchronously, for a process about to exit. On Windows a file a just-killed child
 *  held can stay busy for a moment: that is retried while Date.now() is before `until` (whileHeld); one still held is named on stderr and left
 *  to the next render's sweep (sweepDeadParts, cache.ts sweepStale), by the dead pid in its name. */
export function removeLiveTemps(until: number) {
  for (const path of live) {
    try { whileHeld(() => rmSync(path, { recursive: true, force: true }), until, IN_USE_CODES); }
    catch (e: any) { notice(`agentcut: could not remove the temp ${path} (${e.code ?? e.message}); the next render removes it`); }
  }
  live.clear();
}

/** How long a file another process holds open is waited for (see whileHeld): diag PR #101 measured a rename's retries succeeding within 1.1 s
 *  under four readers in a tight loop. */
export const IN_USE_WAIT_MS = 5000;
/** The errors Windows gives for a file another process holds open without delete sharing. */
export const IN_USE_CODES: readonly string[] = ["EPERM", "EBUSY", "EACCES"];
const SLEEP = new Int32Array(new SharedArrayBuffer(4));
/** Block this thread for `ms` (a short wait inside a synchronous retry loop). */
export const sleepSync = (ms: number) => { Atomics.wait(SLEEP, 0, 0, ms); };

/** The real path of `dir`, a folder a cleanup deletes in (a cache area), or null when it does not exist. Fails closed (unsafe_cache_dir) unless it is
 *  exactly `dir` below the real `base` (the project root or the user cache, which may itself be a link): a linked area or a linked parent would make the
 *  cleanup delete files elsewhere. */
export function plainArea(base: string, dir: string): string | null {
  let real = "";
  for (let tries = 0; tries < 3; tries++) {
    try { real = realpathSync(dir); break; }
    catch (e: any) {
      if (e.code === "ELOOP") break;
      if (e.code !== "ENOENT") throw e;
      const there = lstatSync(dir, { throwIfNoEntry: false });
      if (!there) return null;
      if (there.isSymbolicLink()) break; // a dangling link: refused below
      // else another process made it since the look above: resolve again
    }
  }
  const rel = relative(base, dir);
  if (real !== join(realpathSync(base), rel))
    throw new EditError(`${rel} is not a plain directory inside ${base} (symlink?)`, "unsafe_cache_dir", `AgentCut never deletes through symlinks: replace ${rel} with a real directory`);
  return real;
}

/** `path`'s parent still resolves under `root` (an area's real path from plainArea: a directory swapped for a link since would not); false if it is gone. */
export function insideArea(root: string, path: string): boolean {
  let dir: string;
  try { dir = realpathSync(dirname(path)); } catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
  if (dir !== root && !dir.startsWith(root + sep)) throw new EditError(`${relative(root, path)} resolves outside its cache area`, "unsafe_cache_dir", "AgentCut never deletes through symlinks");
  return true;
}

/** Whether a try that failed with `e` is made again: on Windows, with one of `codes` (another process holds the file open), before `until`. */
const retried = (e: any, until: number, codes: readonly string[]) => process.platform === "win32" && codes.includes(e?.code) && Date.now() < until;
const longer = (wait: number) => Math.min(wait * 2, 50);
/** Run `fn` again, with growing pauses, while it fails on Windows with one of `codes` and Date.now() is before `until`; then its last error is
 *  thrown. Elsewhere, and for any other error, it runs once. The pauses block the thread: where a server can wait, use whenFree. */
export function whileHeld<T>(fn: () => T, until: number, codes: readonly string[]): T {
  for (let wait = 1; ; wait = longer(wait)) {
    try { return fn(); }
    catch (e: any) {
      if (!retried(e, until, codes)) throw e;
      sleepSync(wait);
    }
  }
}
/** whileHeld with pauses that leave the event loop free; a `signal` aborted meanwhile ends the wait with its reason (the first try is made either way). */
export async function whenFree<T>(fn: () => T, until: number, codes: readonly string[], signal?: AbortSignal): Promise<T> {
  for (let wait = 1; ; wait = longer(wait)) {
    try { return fn(); }
    catch (e: any) {
      if (!retried(e, until, codes)) throw e;
      await new Promise((r) => setTimeout(r, wait));
      signal?.throwIfAborted();
    }
  }
}
/** The errors commit gave for a target Windows kept in use (isInUse). */
const inUse = new WeakSet<object>();
/** `e` is commit's refusal of a target Windows kept in use: nothing was replaced, and a later try may work. */
export const isInUse = (e: unknown) => inUse.has(e as object);
/** One try of removeInArea: `path` is rechecked inside its area each time (a folder swapped for a link during a wait is refused). */
function removeOnce(root: string, path: string): "removed" | "gone" {
  if (!insideArea(root, path)) return "gone";
  rmSync(path, { force: true });
  return "removed";
}
const stillOpen = (e: any) => { if (process.platform === "win32" && e?.code === "EBUSY") return "in_use" as const; throw e; };
/** Delete the file `path` of a cache area whose real path is `root` (plainArea), waited for until `until` while Windows reports it open.
 *  "gone": its folder is no longer there; "in_use": still open when the wait ended. */
export function removeInArea(root: string, path: string, until: number): "removed" | "gone" | "in_use" {
  try { return whileHeld(() => removeOnce(root, path), until, ["EBUSY"]); } catch (e) { return stillOpen(e); }
}
/** removeInArea with the event loop free during the wait. What let the caller delete the file may have changed by a later try: `wanted` is asked
 *  before each of those, and false leaves the file ("kept"). */
export async function removeInAreaWhenFree(root: string, path: string, until: number, wanted: () => boolean, signal?: AbortSignal): Promise<"removed" | "gone" | "in_use" | "kept"> {
  let again = false;
  try {
    return await whenFree(() => {
      if (again && !insideArea(root, path)) return "gone"; // before `wanted` looks at the path: a folder swapped for a link is refused, not judged
      if (again && !wanted()) return "kept";
      again = true;
      return removeOnce(root, path);
    }, until, ["EBUSY"], signal);
  } catch (e) { return stillOpen(e); }
}
/** Best effort, for an error already in hand: a path that cannot be inspected either (EPERM on a protected file) is not known to be a directory. */
function isDirectory(file: string) {
  try { return lstatSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false; } catch { return false; }
}

/** One try of commit: the rename, a directory in the way named as such. */
function land(tmp: string, file: string) {
  try { renameSync(tmp, file); }
  catch (e: any) {
    // Windows reports a directory there as EPERM
    if (e.code === "EISDIR" || e.code === "ENOTDIR" || isDirectory(file)) throw refuse(file);
    throw e;
  }
}

/** The error commit throws for `e`, a try's last one. */
function notLanded(e: any, file: string) {
  const refusal = process.platform === "win32" && e.code === "EBUSY"
    ? new EditError(`cannot write in ${dirname(resolve(file))} (EBUSY)`, "not_writable", `close any program using ${file}, then retry`, file)
    : notWritable(e) ?? e;
  if (process.platform === "win32" && IN_USE_CODES.includes(e.code)) inUse.add(refusal);
  return refusal;
}

/** Put the finished temp file at `file`; a symlink or file already there is replaced, never written through. A directory there is refused.
 *  Windows refuses to replace a file another process has open (EPERM, EBUSY, EACCES) for as long as it is held: that is retried for
 *  IN_USE_WAIT_MS (until `until`; 0: one try), then refused with not_writable, which isInUse tells apart. */
export function commit(tmp: string, file: string, until = Date.now() + IN_USE_WAIT_MS) {
  try { whileHeld(() => land(tmp, file), until, IN_USE_CODES); } catch (e) { throw notLanded(e, file); }
}

/** commit with the event loop free during the wait; `signal` ends the wait with its reason, the file not replaced. `tmp` is listed meanwhile, for a
 *  server that stops during the wait (removeLiveTemps). */
export async function commitWhenFree(tmp: string, file: string, signal?: AbortSignal) {
  const listed = live.has(tmp);
  live.add(tmp);
  try { await whenFree(() => land(tmp, file), Date.now() + IN_USE_WAIT_MS, IN_USE_CODES, signal); }
  catch (e) { throw signal?.aborted && e === signal.reason ? e : notLanded(e, file); }
  finally { if (!listed) live.delete(tmp); }
}

/** Create `file` (O_EXCL: it never follows a link and never reuses an existing name). For files in a directory we just made. */
export function createFile(file: string, data: string | Uint8Array, mode?: number) {
  try { writeFileSync(file, data, { flag: "wx", mode }); } catch (e: any) { throw notWritable(e) ?? e; }
}

/** `make` puts the content at the new name `tmp`. If it fails with EEXIST the name was not ours and is left alone; any other failure removes it. */
function fill(tmp: string, make: () => void) {
  try { make(); } catch (e: any) { if (e.code !== "EEXIST") rmSync(tmp, { force: true }); throw e; }
}
/** `make` fills `tmp`, then it replaces `file`; a failed rename removes the temp file. */
function place(tmp: string, file: string, make: () => void, until?: number) {
  fill(tmp, make);
  try { commit(tmp, file, until); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}
/** place with the event loop free during the wait (commitWhenFree). */
async function placeWhenFree(tmp: string, file: string, make: () => void, signal?: AbortSignal) {
  fill(tmp, make);
  try { await commitWhenFree(tmp, file, signal); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** Write `file` atomically: readers see the old or the new content, never a part. `until`: how long a file in use is waited for (commit). */
export function writeFile(file: string, data: string | Uint8Array, base?: string, until?: number) {
  const tmp = tmpSibling(file, base);
  place(tmp, file, () => createFile(tmp, data), until);
}
/** writeFile for a caller that can wait with the event loop free (commitWhenFree). */
export async function writeFileWhenFree(file: string, data: string | Uint8Array, base?: string, signal?: AbortSignal) {
  const tmp = tmpSibling(file, base);
  await placeWhenFree(tmp, file, () => createFile(tmp, data), signal);
}

/** Copy the bytes of `src` into the new file `to` with the event loop free: a clone where the volume and the runtime make one, else in chunks,
 *  which `signal` stops between. A source written while it is read in chunks is refused (conflict). `to` exists only when this returns, unless it
 *  was there before (EEXIST). */
export async function copyNew(src: string, to: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    await copy(src, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
  } catch (e: any) {
    if (e.code === "EEXIST") throw e;
    await pour(src, to, signal); // no clone here: the copy gives the real error, if there is one
    return;
  }
  if (signal?.aborted) { rmSync(to, { force: true }); throw signal.reason; }
}

async function pour(src: string, to: string, signal?: AbortSignal) {
  const from = await open(src, "r");
  try {
    const before = await from.stat({ bigint: true }), out = await open(to, "wx", Number(before.mode) & 0o777);
    try {
      try {
        const buf = Buffer.alloc(1 << 20);
        for (;;) {
          signal?.throwIfAborted();
          const { bytesRead } = await from.read(buf, 0, buf.length, null);
          if (!bytesRead) break;
          for (let at = 0; at < bytesRead; ) at += (await out.write(buf, at, bytesRead - at)).bytesWritten;
        }
      } finally { await out.close(); }
      const after = await from.stat({ bigint: true });
      if (after.size !== before.size || after.mtimeNs !== before.mtimeNs) throw new EditError(`${src} changed while it was copied`, "conflict", "wait until nothing writes the file, then try again");
    } catch (e) { rmSync(to, { force: true }); throw e; }
  } finally { await from.close(); }
}

/** copyNew to a temp name beside `file`, listed for removeLiveTemps while it is written, and then `land` it; nothing is left when either fails. */
async function copyThen<T>(src: string, file: string, base: string | undefined, signal: AbortSignal | undefined, land: (tmp: string) => T | Promise<T>): Promise<T> {
  const tmp = tmpSibling(file, base);
  live.add(tmp);
  try {
    await copyNew(src, tmp, signal);
    try { return await land(tmp); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  } finally { live.delete(tmp); }
}

/** Copy `src` to `file` as writeFile does (the content lands under a new name first, then replaces `file`), with the event loop free. */
export async function copyFile(src: string, file: string, base?: string, signal?: AbortSignal) {
  await copyThen(src, file, base, signal, (tmp) => commitWhenFree(tmp, file, signal));
}

/** Copy `src` into the first of `name(0)`, `name(1)`, ... at which nothing exists, and return that path. The name is taken when the content
 *  lands, not before the copy, so two copies running at once never replace each other's file. */
export async function copyFileToFree(src: string, name: (i: number) => string, base?: string, signal?: AbortSignal) {
  return copyThen(src, name(0), base, signal, (tmp) => {
    let i = 0;
    while (lexists(name(i))) i++;
    commit(tmp, name(i)); // no await since lexists
    return name(i);
  });
}

/** The link errors of a volume that has no hard links (exFAT, FAT, some network and FUSE mounts), as a named error; null for any other error. */
export function linkRefusal(e: { code?: string }): EditError | null {
  if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "ENOSYS"].includes(e.code ?? "")) return null;
  return Object.assign(new EditError("this volume does not support hard links, which AgentCut needs for its project and lock files", "unsupported_fs",
    "put the project directory on an APFS, NTFS or ext4 volume; media files may stay where they are (exFAT and FAT volumes are not supported)"), { cause: e });
}

/** Remove a temp the probe or the lock code made, whose outcome (the link's) stands either way. A name another program holds a moment (a
 *  scanner; Windows) is retried for about 70 ms; a temp that stays is inert, but nothing sweeps it: say so. */
function dropTemp(path: string) {
  for (let wait = 10; ; wait *= 2) {
    try { rmSync(path, { force: true }); return; }
    catch (e: any) {
      if (wait > 40 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(e.code)) {
        notice(`agentcut: could not remove the temp ${path} (${e.code ?? e.message}); delete it once nothing uses it`);
        return;
      }
      sleepSync(wait);
    }
  }
}

/** Prove hard links work in `dir` (a temp file, a link to it, both removed). */
export function probeLinks(dir: string) {
  const a = nameBeside(join(dir, "link-probe")), b = nameBeside(join(dir, "link-probe"));
  createFile(a, "");
  try { linkSync(a, b); }
  catch (e: any) { throw linkRefusal(e) ?? e; }
  finally { dropTemp(a); dropTemp(b); }
}

/** Create `file` only if nothing is there (a dangling symlink counts), with the full content already in place: the content is
 *  written to a new name and hard-linked to `file`, so readers never see a half-written file. false if `file` exists. The directory exists.
 *  A volume without hard links gives "unsupported_fs" (its `cause`: the link's error; on Windows a removed `file` still delete pending gives the same EPERM). */
export function createExclusive(file: string, body: string): boolean {
  const tmp = nameBeside(file);
  createFile(tmp, body);
  try { linkSync(tmp, file); return true; }
  catch (e: any) { if (e.code === "EEXIST") return false; throw linkRefusal(e) ?? e; }
  finally { dropTemp(tmp); }
}

/** Append to `file`, creating it. Not rename-and-replace: concurrent appenders (several AgentCut processes logging events) would lose
 *  each other's lines, while O_APPEND keeps every write whole. The final name is checked with lstat (a symlink or anything that is
 *  not a regular file is refused), opened with O_NOFOLLOW where the platform has it, and the opened file must have no other hard link. */
export function appendFile(file: string, text: string, base?: string) {
  ensureParent(file, base);
  const pre = lstatSync(file, { throwIfNoEntry: false });
  if (pre && !pre.isFile()) throw refuse(file);
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o666); }
  catch (e: any) { throw e.code === "ELOOP" ? refuse(file) : e; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw refuse(file);
    writeSync(fd, text);
  } finally { closeSync(fd); }
}
