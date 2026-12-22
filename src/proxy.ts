// Interactive source proxies: a small copy of a large source (long side PROXY_LONG_SIDE, YUV 4:4:4, H.264 CRF 16, a keyframe every 6 frames, no B-frames; an HDR one converted to BT.709)
// that keeps every frame's own timestamp, so a slot shows the same source frame from it as from the source (media.ts FrameSource). It is built in the
// background the first time an interactive read (a quick Play, a drag) asks for the source, one build at a time, in the user cache (never the project),
// which AGENTCUT_PROXY_MAX_MB bounds (oldest used first out; 0: no proxies). A proxy an open read holds (in any AgentCut process: holds.ts) is never removed.
// One process builds a given proxy at a time: a build holds <proxy>.lock (its pid) and a process that finds it held by a live one leaves the build to it.
// Every delete goes through the folder's real path (a linked proxies folder is refused) and waits out a file Windows holds open.
// Imports node: and leaf modules only, so media.ts may import it.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { stampOf } from "./file-stamp.ts";
import { heldFiles, holdFile, releaseFile } from "./holds.ts";
import { EditError } from "./model.ts";
import { notice } from "./notice.ts";
import { setPriority } from "node:os";
import { join } from "node:path";
import { spawnChild, terminate } from "./proc.ts";
import { alive } from "./reaper.ts";
import { commit, createExclusive, insideArea, IN_USE_WAIT_MS, partPid, plainArea, tmpSibling, whileHeld } from "./safe-write.ts";
import { userCache } from "./user-cache.ts";

export const PROXY_LONG_SIDE = 960;
/** The longest picture (s) proxied: a build reads the whole file (about 4x realtime for 4K H.264 here, ~0.3 MB/s of proxy), so a longer one is read from the source. */
export const PROXY_MAX_SECONDS = 300;
const ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "6", "-bf", "0", "-threads", "2"];
const NAME = /^[0-9a-f]{40}\.mp4$/;
const maxMb = () => Number(process.env.AGENTCUT_PROXY_MAX_MB ?? 1024);
const maxBytes = () => maxMb() * (1 << 20);
const proxyDir = () => join(userCache(), "proxies");

/** A source to proxy: its file, its picture size (after rotation, as probed) and length, the matrix it is read with (tagged on the proxy, which is too small for the
 *  HD rule to name it), the FFmpeg that reads it (another may decode other pixels), and whether its build may decode with VideoToolbox. */
export interface ProxySource { path: string; w: number; h: number; seconds?: number; matrix: string; version: string; hw: () => Promise<boolean>;
  /** an HDR source's conversion to BT.709 (media.ts conversionChain, its LUT file named by its content): applied after the resize, the proxy is BT.709 and read as such */
  conversion?: string[] }

/** The proxy's picture size: the long side PROXY_LONG_SIDE, the aspect kept, even sides. */
export function proxySize(w: number, h: number): [number, number] {
  const k = PROXY_LONG_SIDE / Math.max(w, h), even = (v: number) => Math.max(2, 2 * Math.round(v / 2));
  return [even(w * k), even(h * k)];
}

let building: { file: string; stop: () => void; done: Promise<void> } | null = null, refusedSaid = false;
const failed = new Set<string>(); // a build that failed is not tried again by this process (the source may not decode: the read of the source says why)

/** The ready proxy of the source (its file, used again now), else null: then one is built in the background when none is building.
 *  A file returned is held until releaseProxy(file) (the reader's close): the cap removes no proxy a read holds. */
export function proxyFor(s: ProxySource): string | null {
  if (!(maxBytes() > 0) || !(s.seconds! > 0 && s.seconds! <= PROXY_MAX_SECONDS)) return null;
  const st = statSync(s.path, { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  try { proxyRoot(); refusedSaid = false; }
  catch (e) {
    if (!(e instanceof EditError)) return null;
    if (!refusedSaid) notice(`agentcut: reading the source without a proxy: ${e.message} (${e.code}); ${e.hint ?? ""}`);
    refusedSaid = true;
    return null;
  }
  const file = join(proxyDir(), `${createHash("sha1").update(JSON.stringify([s.path, stampOf(st), s.version, s.matrix, ENCODE, PROXY_LONG_SIDE, ...(s.conversion ? [s.conversion] : [])])).digest("hex")}.mp4`);
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    try { const now = new Date(); utimesSync(file, now, now); } catch { /* the cap may count it older: no harm */ }
    holdFile(file); // a later seek opens it again
    return file;
  }
  if (!building && !failed.has(file)) build(s, file);
  return null;
}

/** The build lock of `file`: "<pid>" of the process building it. */
const lockOf = (file: string) => `${file}.lock`;
const lockPid = (lock: string) => { try { const pid = Number(readFileSync(lock, "utf8")); return Number.isInteger(pid) && pid > 0 ? pid : null; } catch { return null; } };
/** Take the build lock of `file` (true), or leave the build to the live process that holds it (false). A lock whose process is gone is broken once (two
 *  processes breaking it at once may both build: a second build at worst, never a damaged file, as each commits by rename). A user cache on a volume without
 *  hard links builds unlocked, as before. */
function lockBuild(file: string): boolean {
  const lock = lockOf(file);
  for (let tries = 0; tries < 2; tries++) {
    try { if (createExclusive(lock, String(process.pid))) return true; }
    catch (e: any) { if (e?.code === "unsupported_fs") return true; throw e; }
    const pid = lockPid(lock);
    if (pid !== null && alive(pid)) return false;
    rmSync(lock, { force: true }); // killed mid-build (or not a lock AgentCut wrote): a dead pid holds nothing
  }
  return false;
}
const unlockBuild = (file: string) => { if (lockPid(lockOf(file)) === process.pid) rmSync(lockOf(file), { force: true }); };

function build(s: ProxySource, file: string) {
  let stopped = false, kill = () => {}, locked = false;
  const stop = () => { stopped = true; kill(); };
  const done = Promise.resolve().then(async () => { // from the next tick: one that ends before its first await clears `building` after it is set below, not before
    try {
      mkdirSync(proxyDir(), { recursive: true, mode: 0o700 });
      sweepParts();
      if (!(locked = lockBuild(file))) return; // another process builds it: a later read finds the file
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return; // it finished between our look and the lock
      const hw = await s.hw(), part = tmpSibling(file), [w, h] = proxySize(s.w, s.h);
      if (stopped) return;
      const ch = spawnChild("ffmpeg", ["-v", "error", "-nostdin", ...(hw ? ["-hwaccel", "videotoolbox"] : []), "-copyts", "-protocol_whitelist", "file", "-i", s.path,
        "-map", "0:V:0", "-an", "-sn", "-dn", "-vf", [`setparams=colorspace=${s.matrix}`, `scale=${w}:${h}:flags=bicubic`, ...(s.conversion ? [...s.conversion, "scale=out_color_matrix=bt709:out_range=tv", "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv"] : []), "format=yuv444p"].join(","), ...ENCODE,
        ...(s.conversion ? ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"] : []),
        "-fps_mode", "passthrough", "-enc_time_base", "demux", "-f", "mp4", part], { stdio: ["ignore", "ignore", "ignore"] });
      kill = () => terminate(ch);
      try { setPriority(ch.pid!, 10); } catch { /* not allowed here: it runs at the normal priority */ }
      const code = await new Promise<number | null>((ok) => { ch.once("error", () => ok(null)); ch.once("close", (c) => ok(c)); });
      if (code === 0 && !stopped) commit(part, file);
      else { rmSync(part, { force: true }); if (!stopped) failed.add(file); return; }
    } catch { failed.add(file); return; }
    finally { if (locked) unlockBuild(file); building = null; }
    try { cap(file); } catch { /* the proxy is built: a cap that cannot run now (a linked folder, a file held open) runs after the next build */ }
  });
  building = { file, stop, done };
}

/** The read that proxyFor handed `file` to is closed: once no read holds it, the cap may remove it. */
export const releaseProxy = (file: string) => releaseFile(file);

/** Stop the build that runs (its part file is removed), and wait for it. */
export async function stopProxyBuild() { const b = building; if (b) { b.stop(); await b.done; } }
/** The build that runs, to wait for (tests, profiles). */
export const proxyBuilding = () => building?.done;

/** The folder's real path for a delete (null: no folder); a linked proxies folder is refused (unsafe_cache_dir). */
const proxyRoot = () => plainArea(userCache(), proxyDir());
/** Delete `x` from the folder whose real path is `root`: rechecked inside it on every try, waited for while Windows reports it open (until `until`).
 *  false: still open when the wait ended. */
function remove(root: string, f: string, until: number) {
  try { whileHeld(() => { if (insideArea(root, f)) rmSync(f, { force: true }); }, until, ["EBUSY"]); return true; }
  catch (e: any) { if (process.platform === "win32" && e?.code === "EBUSY") return false; throw e; }
}

/** Part files and build locks of builds whose process is gone (killed mid-build). */
function sweepParts() {
  const root = proxyRoot();
  if (root) for (const n of readdirSync(proxyDir())) {
    const pid = n.endsWith(".lock") ? lockPid(join(proxyDir(), n)) : partPid(n);
    if (pid !== null && !alive(pid)) remove(root, join(proxyDir(), n), 0);
  }
}

/** The proxy files (by name: nothing else in the folder is counted or removed), least recently used first, each with its real path. */
function proxies(root = proxyDir()) {
  const d = proxyDir();
  let names: string[];
  try { names = readdirSync(d); } catch { return []; }
  return names.filter((n) => NAME.test(n)).map((n) => ({ f: join(d, n), real: join(root, n), st: lstatSync(join(d, n), { throwIfNoEntry: false }) }))
    .filter((x) => x.st?.isFile()).map((x) => ({ ...x, st: x.st! })).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
}

/** Keep the proxies under AGENTCUT_PROXY_MAX_MB: the least recently used go first; the one just built, those an open read holds and one held open (Windows) stay. */
function cap(keep: string) {
  const root = proxyRoot();
  if (!root) return;
  const all = proxies(root), hold = heldFiles();
  let total = all.reduce((t, x) => t + x.st.size, 0);
  for (const x of all) {
    if (total <= maxBytes()) break;
    if (x.f === keep || hold.has(x.real) || !remove(root, x.f, 0)) continue;
    total -= x.st.size;
  }
}

const mbOf = (n: number) => +(n / (1 << 20)).toFixed(2);
/** The proxies' count, size and budget, and whether a cleanup may remove them (cache.ts cacheInfo). A linked proxies folder is not scanned and is
 *  reported refused (no proxy is made or removed there) rather than failing the whole info. */
export function proxyInfo() {
  let root: string | null = null, refused;
  try { root = proxyRoot(); } catch (e) { if (!(e instanceof EditError)) throw e; refused = e.toJSON(); }
  const all = root ? proxies(root) : [];
  return { dir: proxyDir(), files: all.length, mb: mbOf(all.reduce((t, x) => t + x.st.size, 0)), max_mb: maxMb(), oldest_days: all.length ? +((Date.now() - all[0].st.mtimeMs) / 864e5).toFixed(2) : null,
    removable: !refused, ...(refused ? { refused } : {}) };
}

/** Remove every proxy no open read holds (dryRun: name them, remove nothing); the next interactive read of a source builds its proxy again. One another
 *  process holds open (Windows) is waited for IN_USE_WAIT_MS for the whole prune, then left and listed in in_use. A linked proxies folder is refused. */
export function pruneProxies(dryRun: boolean) {
  const root = proxyRoot(), hold = heldFiles(), out: typeof all = [], kept: string[] = [], busy: string[] = [], all = root ? proxies(root) : [], until = Date.now() + IN_USE_WAIT_MS;
  for (const x of all) {
    if (hold.has(x.real) || x.f === building?.file) { kept.push(x.f); continue; }
    if (!dryRun && !remove(root!, x.f, until)) { busy.push(x.f); continue; }
    out.push(x);
  }
  return { ...(dryRun ? { dry_run: true } : {}), removed: { files: out.length, mb: mbOf(out.reduce((t, x) => t + x.st.size, 0)) }, removed_referenced: 0, removed_stale: 0,
    files: out.map((x) => x.f), held: kept, in_use: busy, left: { files: all.length - out.length, mb: mbOf(all.reduce((t, x) => t + x.st.size, 0) - out.reduce((t, x) => t + x.st.size, 0)) } };
}
