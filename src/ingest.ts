// Importing many files at once: a folder (or several paths), or a public Google Drive folder, as one plan a person or an agent reads first
// (every file with what will happen to it, unsupported ones named with the reason), then one import of the chosen files: probed a few at a
// time, imported in one batch (one revision, one undo step). A file already in the project, or the same bytes twice, is not imported again.
// Drive is opt-in per call (allow_network) and reads only drive.google.com and drive.usercontent.google.com over https: no cookies, no
// other host (a redirect elsewhere is refused), bounded pages, files and redirects; the page's listing is read as JSON, never run.
import { createHash } from "node:crypto";
import { createWriteStream, linkSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve as presolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MEDIA_EXT } from "./media.ts";
import { EditError } from "./model.ts";
import { contentHash, sameFile } from "./ops.ts";
import type { Project } from "./project.ts";
import { fileStamp } from "./file-stamp.ts";
import { ensureDir, linkRefusal, notWritable, removeTemp, scratchDir, writeFile } from "./safe-write.ts";

export type PlanStatus = "new" | "in_project" | "duplicate" | "downloaded" | "unsupported" | "failed" | "imported" | "skipped";
/** One file of a plan. source: its absolute path, or drive:<id>. name: where it sits under what was asked for (a Drive folder's subfolders included).
 *  file: a Drive file's name in media/ (safeName of its Drive name). media: where it is in media/ once downloaded. */
export type PlanItem = { source: string; name: string; bytes: number | null; status: PlanStatus; asset?: string; duplicate_of?: string; reason?: string; media?: string; file?: string };
export type Plan = { items: PlanItem[]; counts: Record<PlanStatus, number>; truncated?: string[] };
export type Fetch = (url: string, init: { redirect: "manual"; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

/** a plan lists at most this many files, from folders at most this deep: a wrong folder (a home directory) is refused, not walked for minutes */
export const PLAN_MAX_FILES = 2000, PLAN_MAX_DEPTH = 8;
const DRIVE_HOSTS = new Set(["drive.google.com", "drive.usercontent.google.com"]);
const DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;
const DRIVE_FOLDER = "application/vnd.google-apps.folder";
const MAX_REDIRECTS = 5, PAGE_MAX_BYTES = 16 << 20, DRIVE_MAX_FOLDERS = 64, DRIVE_IDLE_MS = 60_000;
/** the largest file a Drive import downloads, in MB: AGENTCUT_DRIVE_MAX_MB, default 4096; 0 = no limit */
const DRIVE_MAX_MB = () => {
  const v = process.env.AGENTCUT_DRIVE_MAX_MB, n = v === undefined ? 4096 : Number(v);
  if (v?.trim() === "" || !Number.isFinite(n) || n < 0) throw new EditError(`AGENTCUT_DRIVE_MAX_MB must be a number of MB >= 0, got ${JSON.stringify(v)}`, "bad_value", "e.g. 4096; 0 = no limit");
  return n;
};

export const counts = (items: PlanItem[]) => {
  const c = { new: 0, in_project: 0, duplicate: 0, downloaded: 0, unsupported: 0, failed: 0, imported: 0, skipped: 0 };
  for (const i of items) c[i.status]++;
  return c;
};
const extOk = (name: string) => MEDIA_EXT.has(extname(name).toLowerCase());
const why = (name: string) => (extname(name).toLowerCase() === ".json" ? "a .json (Lottie) is imported only by its own path" : `not a media file AgentCut imports (${extname(name) || "no extension"})`);

/** A file name from elsewhere (a Drive listing, a drop) as a plain name in media/: NFC, no folder parts, no control or reserved characters, no leading dot, at most 200 characters with its extension kept. */
export function safeName(name: string): string {
  const n = name.normalize("NFC").replace(/[\\/\x00-\x1f\x7f:*?"<>|]/g, "_").replace(/^[.\s]+/, "").trim();
  const ext = extname(n), stem = n.slice(0, n.length - ext.length).slice(0, 200 - ext.length);
  return stem ? stem + ext : "";
}

/** The asset ids of the project's media by absolute path, size and content (content hashed only for a size another file shares). */
function projectMedia(p: Project) {
  const tl = p.load(), byPath: { id: string; abs: string; bytes: number }[] = [];
  for (const [id, a] of Object.entries(tl.assets)) {
    const abs = presolve(p.abs(a.path)), st = statSync(abs, { throwIfNoEntry: false });
    if (st?.isFile()) byPath.push({ id, abs, bytes: st.size });
  }
  return byPath;
}

/** Duplicates by bytes: files of equal size are hashed, and a later one with the same hash as an asset or an earlier file of the plan is marked. */
function markDuplicates(items: PlanItem[], assets: { id: string; abs: string; bytes: number }[]) {
  const sizes = new Map<number, number>();
  for (const x of [...assets.map((a) => a.bytes), ...items.filter((i) => i.status === "new" && i.bytes !== null).map((i) => i.bytes!)]) sizes.set(x, (sizes.get(x) ?? 0) + 1);
  const seen = new Map<string, string>(), hash = new Map<string, string>();
  const h = (f: string) => { let v = hash.get(f); if (!v) { v = contentHash(f); hash.set(f, v); } return v; };
  for (const a of assets) if ((sizes.get(a.bytes) ?? 0) > 1) try { seen.set(`${a.bytes}:${h(a.abs)}`, `asset ${a.id}`); } catch { /* unreadable: compared by path only */ }
  for (const i of items) {
    if (i.status !== "new" || (sizes.get(i.bytes!) ?? 0) < 2 || i.source.startsWith("drive:")) continue;
    let k: string;
    try { k = `${i.bytes}:${h(i.source)}`; } catch (e: any) { i.status = "failed"; i.reason = `cannot read it: ${e?.code ?? e?.message ?? e}`; continue; }
    const first = seen.get(k);
    if (first) { i.status = "duplicate"; i.duplicate_of = first; i.reason = `the same bytes as ${first}`; }
    else seen.set(k, i.name);
  }
}

/** The plan for local paths: each file named, each folder walked (symlinked folders are not followed; hidden files and other files are listed as unsupported). */
export function planLocal(p: Project, paths: string[]): Plan {
  if (!Array.isArray(paths) || !paths.length || paths.some((x) => typeof x !== "string" || !x.trim())) throw new EditError("paths must be a non-empty list of file or folder paths", "bad_value");
  const items: PlanItem[] = [], assets = projectMedia(p), seenSrc = new Set<string>();
  /** named: a path given on its own, which the probe judges; a file found by walking a folder is taken by its extension */
  const add = (abs: string, name: string, bytes: number, named = false) => {
    if (seenSrc.has(abs)) return;
    seenSrc.add(abs);
    if (items.length >= PLAN_MAX_FILES) throw new EditError(`more than ${PLAN_MAX_FILES} files under ${paths.join(", ")}`, "too_large", "import a smaller folder, or the subfolders one at a time");
    const base = basename(abs);
    if (base.startsWith(".")) return void items.push({ source: abs, name, bytes, status: "unsupported", reason: "a hidden file" });
    if (!named && !extOk(base)) return void items.push({ source: abs, name, bytes, status: "unsupported", reason: why(base) });
    const had = assets.find((a) => sameFile(a.abs, abs));
    items.push(had ? { source: abs, name, bytes, status: "in_project", asset: had.id, reason: `already imported as asset ${had.id}` } : { source: abs, name, bytes, status: "new" });
  };
  /** a link found while walking leads out of the folder that was asked for: why it is not imported (a file only reached through a link is not a file of that folder) */
  const leaves = (f: string, top: string): string | null => {
    try { const r = relative(realpathSync(top), realpathSync(f)); return r === ".." || r.startsWith(".." + sep) || isAbsolute(r) ? "a link to a file outside the folder: name that file itself to import it" : null; }
    catch { return "a link that cannot be resolved"; }
  };
  const walk = (dir: string, top: string, depth: number) => {
    if (depth > PLAN_MAX_DEPTH) throw new EditError(`${dir} is more than ${PLAN_MAX_DEPTH} folders deep`, "too_large", "import a folder nearer the files");
    let list;
    try { list = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); }
    catch (e: any) { items.push({ source: dir, name: relative(top, dir) || basename(dir), bytes: null, status: "failed", reason: `cannot list the folder: ${e?.code ?? e?.message}` }); return; }
    for (const d of list) {
      const f = join(dir, d.name), name = relative(top, f).split(sep).join("/");
      const st = lstatSync(f, { throwIfNoEntry: false });
      if (!st) continue; // removed meanwhile
      if (st.isDirectory()) { walk(f, top, depth + 1); continue; }
      if (st.isSymbolicLink()) {
        const t = statSync(f, { throwIfNoEntry: false });
        if (t?.isFile()) { const out = leaves(f, top); if (out) items.push({ source: f, name, bytes: t.size, status: "unsupported", reason: out }); else add(f, name, t.size); }
        else items.push({ source: f, name, bytes: null, status: "unsupported", reason: t?.isDirectory() ? "a symlinked folder is not followed" : "a link to nothing" });
        continue;
      }
      if (st.isFile()) add(f, name, st.size);
      else items.push({ source: f, name, bytes: null, status: "unsupported", reason: "not a regular file" });
    }
  };
  for (const raw of paths) {
    const abs = presolve(raw.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
    const st = statSync(abs, { throwIfNoEntry: false });
    if (!st) throw new EditError(`not found: ${raw}`, "not_found", "use an absolute path, or one relative to the current directory");
    if (st.isDirectory()) walk(abs, abs, 0);
    else add(abs, basename(abs), st.size, true);
  }
  markDuplicates(items, assets);
  return { items, counts: counts(items) };
}

// ---------------------------------------------------------------- Google Drive

/** The folder id of a Drive folder link (https://drive.google.com/drive/folders/<id>, also under /drive/u/N/) or a bare id. Anything else is refused. */
export function driveFolderId(link: string): string {
  const s = String(link ?? "").trim();
  if (DRIVE_ID.test(s)) return s;
  let u: URL;
  try { u = new URL(s); } catch { throw new EditError(`not a Google Drive folder link: ${JSON.stringify(s).slice(0, 120)}`, "bad_value", "e.g. https://drive.google.com/drive/folders/<id>"); }
  const m = /^\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]{10,128})\/?$/.exec(u.pathname);
  if (u.protocol !== "https:" || u.hostname !== "drive.google.com" || !m) throw new EditError(`not a Google Drive folder link: ${u.origin}${u.pathname}`, "bad_value", "only public folders on https://drive.google.com/drive/folders/<id> are read");
  return m[1];
}

/** One https GET on a Drive host: redirects are followed by hand, each to a Drive host only, at most MAX_REDIRECTS; no cookie or credential is sent. */
async function driveGet(fetchFn: Fetch, url: string, signal: AbortSignal, accept: string): Promise<Response> {
  for (let hop = 0; ; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || !DRIVE_HOSTS.has(u.hostname)) throw new EditError(`Drive sent the import to ${u.protocol}//${u.hostname}, which AgentCut does not read`, "drive_refused", `only https://${[...DRIVE_HOSTS].join(" and https://")} are read`);
    const r = await fetchFn(u.href, { redirect: "manual", signal, headers: { accept } });
    if (![301, 302, 303, 307, 308].includes(r.status)) return r;
    await r.body?.cancel();
    const to = r.headers.get("location");
    if (!to) throw new EditError(`Drive answered ${r.status} with no location`, "drive_failed");
    if (hop + 1 > MAX_REDIRECTS) throw new EditError(`Drive redirected more than ${MAX_REDIRECTS} times`, "drive_failed");
    url = new URL(to, u).href;
  }
}

/** A body read up to `max` bytes (refused past it). */
async function capped(r: Response, max: number, what: string): Promise<string> {
  const declared = Number(r.headers.get("content-length"));
  if (declared > max) throw new EditError(`${what} is larger than ${max} bytes`, "too_large");
  const parts: Uint8Array[] = []; let n = 0;
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) { n += c.length; if (n > max) throw new EditError(`${what} is larger than ${max} bytes`, "too_large"); parts.push(c); }
  return Buffer.concat(parts).toString("utf8");
}

/** The JavaScript string literal Drive puts the folder listing in, decoded by its escapes only (never run). */
function unescapeJs(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\\/'"]|[^])/g, (_, e: string) => {
    if (e[0] === "x" || e[0] === "u") return String.fromCharCode(parseInt(e.slice(1), 16));
    if ("\\/'\"".includes(e)) return e;
    throw new EditError(`the Drive page holds an escape AgentCut does not read (\\${e})`, "drive_unreadable", "Drive changed its page: import the files from a local copy");
  });
}

type DriveEntry = { id: string; parent: string | null; name: string; mime: string; bytes: number | null };
/** The entries of a Drive folder page: window['_DRIVE_ivd'] holds [[entry, ...], next, ...] with entry [id, [parent], name, mime, ..., size at 13]. */
export function parseDriveFolder(html: string, folder: string): { entries: DriveEntry[]; more: boolean } {
  const m = /window\['_DRIVE_ivd'\]\s*=\s*'((?:[^'\\]|\\[^])*)'/.exec(html);
  if (!m) throw new EditError("the Drive page lists no files: the folder is not public, or Drive changed its page", "drive_unreadable", "share the folder as 'Anyone with the link', or import the files from a local copy");
  let j: unknown;
  try { j = JSON.parse(unescapeJs(m[1])); } catch (e) { if (e instanceof EditError) throw e; throw new EditError("the Drive listing is not the JSON AgentCut reads", "drive_unreadable", "import the files from a local copy"); }
  if (!Array.isArray(j) || !(j[0] === null || Array.isArray(j[0]))) throw new EditError("the Drive listing is not the shape AgentCut reads", "drive_unreadable", "import the files from a local copy");
  const entries: DriveEntry[] = [];
  for (const e of (j[0] ?? []) as unknown[]) {
    if (!Array.isArray(e) || typeof e[0] !== "string" || !DRIVE_ID.test(e[0]) || typeof e[2] !== "string" || typeof e[3] !== "string") throw new EditError("a Drive entry is not the shape AgentCut reads", "drive_unreadable", "import the files from a local copy");
    const parent = Array.isArray(e[1]) && typeof e[1][0] === "string" ? e[1][0] : null, size = e[13];
    if (parent !== folder) continue; // an entry of another folder (a shortcut's target, a shared drive's root) is not this folder's
    entries.push({ id: e[0], parent, name: e[2], mime: e[3], bytes: typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null });
  }
  return { entries, more: j[1] !== null && j[1] !== undefined };
}

/** What a Drive download leaves beside the project's history: the Drive id, the size and the sha256 of the bytes that landed in media/<file>, and the file's stat version then. A file in media/ is the Drive file
 *  of a plan only when this says so and the file still is those bytes: a name and a length are not an identity (two Drive files can share both, and so can a local file put there). */
const driveNote = (root: string, file: string) => join(root, ".agentcut", "drive", createHash("sha256").update(file).digest("hex").slice(0, 32) + ".json");
function driveKept(root: string, dest: string, id: string, bytes: number): boolean {
  try {
    const n = JSON.parse(readFileSync(driveNote(root, dest), "utf8"));
    if (n?.id !== id || n.bytes !== bytes || typeof n.sha256 !== "string") return false;
    return fileStamp(dest) === n.stamp || contentHash(dest) === n.sha256; // a stat per file; its bytes are read only when the file changed since
  } catch { return false; }
}
/** where media/ holds this Drive file already, under its safe name or the name-1, name-2... that placeInMedia gave it */
function driveCopy(root: string, media: string, safe: string, id: string, bytes: number | null): string | null {
  if (bytes === null) return null;
  const ext = extname(safe), stem = safe.slice(0, safe.length - ext.length);
  for (let i = 0; i < 100; i++) {
    const dest = join(media, i ? `${stem}-${i}${ext}` : safe), st = statSync(dest, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isFile() && st.size === bytes && driveKept(root, dest, id, bytes)) return dest;
  }
  return null;
}

/** The plan for a public Drive folder and its subfolders. A file whose safe name is already in media/ at its size is in the project (an asset) or downloaded (to import, not to download again). */
export async function planDrive(p: Project, link: string, o: { fetch?: Fetch; signal?: AbortSignal } = {}): Promise<Plan> {
  const fetchFn = o.fetch ?? (fetch as unknown as Fetch), root = driveFolderId(link), signal = o.signal ?? new AbortController().signal;
  const items: PlanItem[] = [], truncated: string[] = [], assets = projectMedia(p), media = join(p.root, "media");
  const queue: { id: string; path: string; depth: number }[] = [{ id: root, path: "", depth: 0 }];
  for (let folders = 0; queue.length; folders++) {
    const f = queue.shift()!;
    if (folders >= DRIVE_MAX_FOLDERS) { items.push({ source: `drive:${f.id}`, name: f.path || "/", bytes: null, status: "unsupported", reason: `more than ${DRIVE_MAX_FOLDERS} folders: not read` }); continue; }
    let list: ReturnType<typeof parseDriveFolder>;
    try {
      const r = await driveGet(fetchFn, `https://drive.google.com/drive/folders/${f.id}`, signal, "text/html");
      if (!r.ok) { await r.body?.cancel(); throw new EditError(`Drive answered HTTP ${r.status}`, "drive_failed", r.status === 404 ? "check the link; the folder may be private or removed" : "retry later"); }
      list = parseDriveFolder(await capped(r, PAGE_MAX_BYTES, "the Drive page"), f.id);
    } catch (e: any) {
      if (signal.aborted) throw signal.reason;
      if (f.depth === 0) throw e;
      items.push({ source: `drive:${f.id}`, name: f.path, bytes: null, status: "failed", reason: `the folder could not be read: ${e?.message ?? e}` });
      continue;
    }
    if (list.more) truncated.push(f.path || "/");
    for (const e of list.entries) {
      const name = (f.path ? f.path + "/" : "") + e.name;
      if (e.mime === DRIVE_FOLDER) {
        if (f.depth + 1 > PLAN_MAX_DEPTH) items.push({ source: `drive:${e.id}`, name, bytes: null, status: "unsupported", reason: `more than ${PLAN_MAX_DEPTH} folders deep: not read` });
        else queue.push({ id: e.id, path: name, depth: f.depth + 1 });
        continue;
      }
      const safe = safeName(e.name);
      if (e.mime.startsWith("application/vnd.google-apps.")) { items.push({ source: `drive:${e.id}`, name, bytes: null, status: "unsupported", reason: "a Google Docs file, not a media file" }); continue; }
      if (!safe || !extOk(safe)) { items.push({ source: `drive:${e.id}`, name, bytes: e.bytes, status: "unsupported", reason: why(e.name) }); continue; }
      const dest = driveCopy(p.root, media, safe, e.id, e.bytes);
      const had = dest ? assets.find((a) => sameFile(a.abs, dest)) : undefined;
      items.push(had ? { source: `drive:${e.id}`, name, bytes: e.bytes, status: "in_project", asset: had.id, media: dest!, reason: `already imported as asset ${had.id}` }
        : dest ? { source: `drive:${e.id}`, name, bytes: e.bytes, status: "downloaded", media: dest, reason: "already in media/ (the same Drive file, the same bytes): imported without downloading it again" }
          : { source: `drive:${e.id}`, name, bytes: e.bytes, status: "new", file: safe });
      if (items.length > PLAN_MAX_FILES) throw new EditError(`more than ${PLAN_MAX_FILES} files in the Drive folder`, "too_large", "import a subfolder");
    }
  }
  return { items, counts: counts(items), ...(truncated.length ? { truncated } : {}) };
}

/** `part` linked into the project's media/ under `name` (name-1, name-2... when taken; never overwrites). Returns its path. */
export function placeInMedia(root: string, part: string, name: string): string {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length), dir = ensureDir(root, join(root, "media"));
  for (let i = 0; ; i++) {
    const dest = join(dir, i ? `${stem}-${i}${ext}` : name);
    try { linkSync(part, dest); return dest; }
    catch (e: any) { if (e.code !== "EEXIST") throw notWritable(e, dir) ?? linkRefusal(e) ?? e; }
  }
}

/** Download one planned Drive file into media/ (through a scratch dir, so a half-written file is never there). onBytes: the bytes so far. */
export async function downloadDrive(p: Project, item: PlanItem, o: { fetch?: Fetch; signal?: AbortSignal; onBytes?: (n: number) => void }): Promise<string> {
  const fetchFn = o.fetch ?? (fetch as unknown as Fetch), id = item.source.slice("drive:".length), name = item.file && safeName(item.file) === item.file ? item.file : "";
  if (!DRIVE_ID.test(id) || !name) throw new EditError(`not a Drive file of a plan: ${item.source}`, "bad_value");
  const maxMb = DRIVE_MAX_MB(), max = maxMb ? maxMb * 2 ** 20 : Infinity, limit = Math.min(max, item.bytes ?? Infinity);
  if (item.bytes !== null && item.bytes > max) throw new EditError(`${item.name} is larger than the Drive limit of ${maxMb} MB`, "too_large", "download it yourself and import the local file, or raise AGENTCUT_DRIVE_MAX_MB");
  const ctl = new AbortController(), stop = () => ctl.abort(o.signal?.reason);
  o.signal?.addEventListener("abort", stop, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined, idle = false;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; ctl.abort(); }, DRIVE_IDLE_MS); timer.unref?.(); };
  const scratch = scratchDir(p.root, "upload"), part = join(scratch, "part");
  try {
    arm();
    const r = await driveGet(fetchFn, `https://drive.usercontent.google.com/download?id=${id}&export=download`, ctl.signal, "*/*");
    if (!r.ok) { await r.body?.cancel(); throw new EditError(`Drive answered HTTP ${r.status} for ${item.name}`, "drive_failed", "retry later, or download it yourself and import the local file"); }
    if (/^text\/html/i.test(r.headers.get("content-type") ?? "")) {
      await r.body?.cancel();
      throw new EditError(`Drive asked to confirm the download of ${item.name} (a large or unscanned file)`, "drive_unsupported", "AgentCut does not answer Drive's confirmation page: download the file yourself and import the local file");
    }
    if (Number(r.headers.get("content-length")) > limit) { await r.body?.cancel(); throw new EditError(`${item.name} is larger than ${item.bytes !== null && limit === item.bytes ? "its listed size" : `the Drive limit of ${maxMb} MB`}`, "too_large"); }
    let n = 0;
    const count = new Transform({ transform(c: Buffer, _e, cb) { arm(); n += c.length; if (n > limit) return cb(new EditError(`${item.name} is larger than ${limit === item.bytes ? "its listed size" : `the Drive limit of ${maxMb} MB`}`, "too_large")); o.onBytes?.(n); cb(null, c); } });
    await pipeline(Readable.fromWeb(r.body as any), count, createWriteStream(part, { flags: "wx" }), { signal: ctl.signal });
    if (item.bytes !== null && n !== item.bytes) throw new EditError(`${item.name}: got ${n} bytes, Drive lists ${item.bytes}`, "drive_failed", "the download stopped early: retry");
    o.signal?.throwIfAborted(); // a cancel that came as the last bytes did: nothing lands after it
    const sha256 = contentHash(part), placed = placeInMedia(p.root, part, name);
    writeFile(driveNote(p.root, placed), JSON.stringify({ id, bytes: n, sha256, stamp: fileStamp(placed) }), p.root);
    return placed;
  } catch (e: any) {
    if (o.signal?.aborted) throw o.signal.reason;
    if (idle) throw new EditError(`no data from Drive for ${DRIVE_IDLE_MS / 1000} s for ${item.name}`, "drive_failed", "retry later");
    throw e instanceof EditError ? e : new EditError(`could not download ${item.name}: ${e?.message ?? e}`, "drive_failed", "retry later");
  } finally {
    clearTimeout(timer); o.signal?.removeEventListener("abort", stop); ctl.abort();
    await removeTemp(scratch);
  }
}
