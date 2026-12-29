// A portable copy of a project: a new project folder that holds the current timeline and every file it needs: the media its clips use, the font files,
// subtitle files and LUTs its clips name, the project's own fonts/, and the cached mattes, smooth slow motion frames and stems its clips use. Every path in it is relative, so the
// folder can move to another machine and open, play, render and take edits with the originals gone. It holds the current state only: the copy
// starts at revision 0 with no history, and nothing in it names where the original was. The original is only read.
// The copy is built in a hidden folder beside the output and renamed into place when it is complete, so the output exists only whole. A copy cut short
// (a cancel, an error) removes its folder; one whose process was killed leaves the hidden folder, which the next copy into that folder removes.
import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve as presolve, sep } from "node:path";
import { safeName } from "./ingest.ts";
import { allClips, clipFileRefs, clone, EditError } from "./model.ts";
import { FONT_FILE } from "./schema.ts";
import { changed, type Hashed, hashFile, withHashes } from "./file-hash.ts";
import { fileStamp } from "./file-stamp.ts";
import { mattesFor, smoothsFor, stemsFor } from "./ops-vision.ts";
import { makeLimiter } from "./proc.ts";
import { Project } from "./project.ts";
import { alive } from "./reaper.ts";
import { ensureDir, lexists, outside, removeTemp, writeFileWhenFree, copyNew } from "./safe-write.ts";
import { outputFiles } from "./vision.ts";

export type Omitted = { kind: "asset" | "font" | "srt" | "lut" | "cache" | "fonts_dir"; id?: string; clip?: string; name: string; reason: string };
type Src = { abs: string; size: number; id: string };
type Copy = { from: string; to: string; bytes: number; role: string };

/** The regular file a stored path names (relative: in the project; a link is followed), or null when there is none to read. */
function fileOf(p: Project, stored: string): Src | null {
  const abs = presolve(p.abs(stored));
  try { const st = statSync(abs, { bigint: true }); return st.isFile() ? { abs, size: Number(st.size), id: `${st.dev}:${st.ino}` } : null; } catch { return null; }
}

/** Where each file goes in the copy. One inside the project keeps its relative path (except under .agentcut/, renders/ and previews/, which are not
 *  copied); one from outside goes into `dir` under a safe name, name-1, name-2... when another file has it (compared without case: a case-insensitive
 *  volume). The same file, or the same bytes, named twice is placed once. */
class Layout {
  private taken = new Set<string>();
  private byKey = new Map<string, string>();
  private hashes = new Map<string, Hashed>();
  constructor(private root: string, private sizes: Map<number, number>, private signal?: AbortSignal) {}
  private async key(f: Src) {
    if ((this.sizes.get(f.size) ?? 0) < 2) return `id:${f.id}`; // a size no other file has: its bytes are its own
    let h = this.hashes.get(f.abs);
    if (!h) { h = await hashFile(f.abs, this.signal); this.hashes.set(f.abs, h); }
    return `sha:${f.size}:${h.sha}`;
  }
  /** a file whose bytes placed it that has been written since: one copy may no longer stand for both files */
  rewritten() { return [...this.hashes].find(([path, h]) => fileStamp(path) !== h.stamp)?.[0]; }
  /** a name for a file the copy cannot hold (missing): nothing placed has it, and nothing placed later can take it. The same stored path is one name. */
  reserve(key: string, name: string, dir: string): string {
    const had = this.byKey.get("missing:" + key);
    if (had) return had;
    const ext = extname(name), stem = name.slice(0, name.length - ext.length);
    let to = "";
    for (let i = 0; ; i++) { to = `${dir}/${i ? `${stem}-${i}${ext}` : name}`; if (!this.taken.has(to.toLowerCase())) break; }
    this.taken.add(to.toLowerCase()); this.byKey.set("missing:" + key, to);
    return to;
  }
  async place(f: Src, dir: string): Promise<{ to: string; fresh: boolean }> {
    const k = await this.key(f), had = this.byKey.get(k);
    if (had) return { to: had, fresh: false };
    const rel = relative(this.root, f.abs), top = rel.split(sep)[0];
    let to = !outside(rel) && ![".agentcut", "renders", "previews"].includes(top) ? rel.split(sep).join("/") : "";
    if (!to || this.taken.has(to.toLowerCase())) {
      const name = safeName(basename(f.abs)) || `file${extname(f.abs)}`, ext = extname(name), stem = name.slice(0, name.length - ext.length);
      for (let i = 0; ; i++) { to = `${dir}/${i ? `${stem}-${i}${ext}` : name}`; if (!this.taken.has(to.toLowerCase())) break; }
    }
    this.taken.add(to.toLowerCase()); this.byKey.set(k, to);
    return { to, fresh: true };
  }
}

/** Why a file of the project's fonts/ is not carried to the copy, or null: only a regular file (a link is not followed out of the folder, so a link to a file elsewhere is left behind) that is named like a font file
 *  and starts like one (TrueType, OpenType, collection, WOFF, WOFF2). What else is in the folder is not a font the project's text can name. */
function fontRefusal(dir: string, name: string): string | null {
  const f = join(dir, name), st = lstatSync(f, { throwIfNoEntry: false });
  if (!st) return "gone";
  if (st.isSymbolicLink()) {
    let real = "";
    try { real = realpathSync(f); } catch { return "a link to nothing"; }
    const r = relative(realpathSync(dir), real);
    if (r === ".." || r.startsWith(".." + sep) || presolve(r) === r) return "a link to a file outside fonts/: it is not copied (copy the font into fonts/, or name it as a clip's font)";
  }
  const real = statSync(f, { throwIfNoEntry: false });
  if (!real?.isFile()) return "not a regular file in fonts/";
  if (!FONT_FILE.test(name)) return "not a font file (.ttf, .otf, .ttc, .woff, .woff2): it is not copied";
  const head = Buffer.alloc(4);
  try { const fd = openSync(f, "r"); try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); } } catch { return "unreadable"; }
  const tag = head.toString("latin1");
  return head.readUInt32BE(0) === 0x00010000 || ["OTTO", "ttcf", "true", "wOFF", "wOF2"].includes(tag) ? null : "does not start like a font file: it is not copied";
}

/** The images a Lottie file loads from outside itself (not embedded): they are not copied, and the result says so. */
function lottieOutside(path: string): string[] {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return (Array.isArray(j?.assets) ? j.assets : []).filter((a: any) => typeof a?.p === "string" && a.e !== 1 && !a.p.startsWith("data:")).map((a: any) => String(a.p));
  } catch { return []; }
}

/** Remove the hidden build folders of copies into `parent` whose process is gone (killed mid-copy). */
async function sweepDead(parent: string) {
  let names: string[] = [];
  try { names = readdirSync(parent); } catch { return; }
  for (const n of names) {
    const m = /^\..+\.portable-(\d+)-[0-9a-f]{12}$/.exec(n);
    if (m && !alive(Number(m[1])) && lstatSync(join(parent, n)).isDirectory()) await removeTemp(join(parent, n));
  }
}

/** A new folder is never written inside the project it is made from, except under its renders/. */
export function outsideProject(p: Project, out: string, what: string) {
  const rel = relative(p.root, out);
  if (!outside(rel) && !(rel.split(sep)[0] === "renders" && rel !== "renders")) throw new EditError(`${out} is inside the project`, "bad_value", `write ${what} outside the project, or into a folder under its renders/`);
}

/** Make the folder `out` whole or not at all: `build` fills a hidden folder beside it, which is then renamed into place. A failure or a cancel removes the
 *  hidden folder, the one a killed process left is removed by the next call into the same parent, and an existing `out` is never written into. */
export async function staged<T>(out: string, build: (tmp: string) => Promise<T>): Promise<T> {
  const parent = ensureParent(out);
  await sweepDead(parent);
  const tmp = join(parent, `.${basename(out)}.portable-${process.pid}-${randomBytes(6).toString("hex")}`);
  let ok = false;
  try {
    const made = await build(tmp);
    if (lexists(out)) throw new EditError(`${out} appeared while it was made`, "exists", "name a new folder");
    renameSync(tmp, out);
    ok = true;
    return made;
  } finally {
    if (!ok) await removeTemp(tmp);
  }
}

/** A portable copy of project `p` at the new folder `out` (outside the project, or under its renders/). includeUnused keeps assets no clip uses
 *  (the media pool); by default they are left out and listed. revision: the copy is refused (conflict) when the project is no longer at it. */
export async function packageProject(p: Project, o: { out: string; revision?: number; includeUnused?: boolean; signal?: AbortSignal; progress?: (done: number, total: number) => void }) {
  const tl0 = p.load();
  if (o.revision !== undefined) p.checkRevision(o.revision, tl0.revision);
  const out = presolve(o.out), rel = relative(p.root, out);
  if (!outside(rel) && !(rel.split(sep)[0] === "renders" && rel !== "renders")) throw new EditError(`${out} is inside the project`, "bad_value", "write the portable copy outside the project, or into a new folder under its renders/");
  if (lexists(out)) throw new EditError(`${out} already exists`, "exists", "name a new folder: a portable copy never writes into or over an existing one");
  const tl = clone(tl0), omitted: Omitted[] = [], warnings: string[] = [], copies: Copy[] = [];
  const used = new Set([...allClips(tl.tracks)].map((c) => c.asset).filter((a): a is string => typeof a === "string"));
  if (!o.includeUnused) for (const id of Object.keys(tl.assets)) if (!used.has(id)) { delete tl.assets[id]; omitted.push({ kind: "asset", id, name: id, reason: "no clip uses it (include_unused keeps it)" }); }

  const refs = [
    ...Object.entries(tl.assets).map(([id, a]) => ({ role: "asset" as const, id, clip: undefined as string | undefined, stored: a.path, dir: "media", set: (v: string) => { a.path = v; } })),
    ...clipFileRefs(tl.tracks).map((r) => ({ role: r.kind, id: undefined as string | undefined, clip: r.clip, stored: r.get(), dir: r.kind === "font" ? "fonts" : "media", set: r.set })),
  ].map((x) => ({ ...x, f: fileOf(p, x.stored) }));
  // the project's fonts/: the families its text may name
  const fontsDir = join(p.root, "fonts"), houseFonts: Src[] = [];
  for (const n of (() => { try { return readdirSync(fontsDir); } catch { return []; } })()) {
    const why = fontRefusal(fontsDir, n), f = why ? null : fileOf(p, join(fontsDir, n));
    if (f) houseFonts.push(f); else omitted.push({ kind: "fonts_dir", name: n, reason: why ?? "not a regular file in fonts/" });
  }
  const sizes = new Map<number, number>();
  for (const f of [...refs.flatMap((x) => (x.f ? [x.f] : [])), ...houseFonts]) sizes.set(f.size, (sizes.get(f.size) ?? 0) + 1);
  const layout = new Layout(p.root, sizes, o.signal), inside = (x: (typeof refs)[number]) => !!x.f && !outside(relative(p.root, x.f.abs));
  let shared = 0;
  // placed before any clip's font, so a font from elsewhere with the same file name takes another name instead of this family's file
  for (const f of houseFonts) { const { to, fresh } = await layout.place(f, "fonts"); if (fresh) copies.push({ from: f.abs, to, bytes: f.size, role: "fonts_dir" }); }
  // the project's own files first (they keep their names), then the other present ones, then the missing: a file that is not there is given a name no present file has
  for (const x of [...refs.filter(inside), ...refs.filter((x) => !!x.f && !inside(x)), ...refs.filter((x) => !x.f)]) {
    if (!x.f) {
      const name = safeName(basename(x.stored)) || "missing", to = layout.reserve(x.stored, name, x.dir);
      x.set(to);
      omitted.push({ kind: x.role, ...(x.id ? { id: x.id } : {}), ...(x.clip ? { clip: x.clip } : {}), name, reason: `the file is missing or unreadable: the copy names it ${to}; put the file there, or relink it` });
      continue;
    }
    const { to, fresh } = await layout.place(x.f, x.dir);
    x.set(to);
    if (fresh) copies.push({ from: x.f.abs, to, bytes: x.f.size, role: x.role }); else shared++;
    if (x.role === "asset" && tl.assets[x.id!].kind === "lottie") for (const img of lottieOutside(x.f.abs)) warnings.push(`lottie asset '${x.id}' loads an image from outside its file (${basename(img)}), which is not copied`);
  }
  // the cached mattes and stems the clips use: keyed by the bytes of their source, not its path, so they hold in the copy
  let derived: string[] = [];
  try { derived = await withHashes(() => { const at = p.absolutized(tl0); return [...mattesFor(at, p.root), ...stemsFor(at, p.root), ...smoothsFor(at, p.root)].flatMap((m) => outputFiles(m.job)); }, o.signal); }
  catch (e) { o.signal?.throwIfAborted(); if (!(e instanceof EditError)) throw e; warnings.push(`cached mattes and stems were not copied: ${e.message}`); }
  for (const f of new Set(derived)) {
    const st = lstatSync(f, { throwIfNoEntry: false });
    if (st?.isFile()) copies.push({ from: f, to: `.agentcut/cache/${basename(f)}`, bytes: st.size, role: "cache" });
    else omitted.push({ kind: "cache", name: basename(f), reason: "not computed yet: run prepare in the copy" });
  }
  tl.revision = 0;
  const body = JSON.stringify(tl, null, 2);

  const total = copies.reduce((n, c) => n + c.bytes, 0) + 1;
  let done = 0;
  await staged(out, async (tmp) => {
    const q = Project.create(tmp, { empty: true });
    const lim = makeLimiter(4);
    // every copy has ended before a failure removes the folder under them
    const ended = await Promise.allSettled(copies.map((c) => lim(async () => {
      o.signal?.throwIfAborted();
      const dest = join(q.root, ...c.to.split("/"));
      ensureDir(q.root, dirname(dest));
      await copyNew(c.from, dest, o.signal);
      done += c.bytes; o.progress?.(done, total);
    })));
    o.signal?.throwIfAborted();
    const failed = ended.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    const now = p.load().revision; // the files were read for revision tl0.revision: a project saved meanwhile may have replaced them
    if (now !== tl0.revision) p.checkRevision(tl0.revision, now);
    const rewritten = layout.rewritten();
    if (rewritten) throw changed(rewritten);
    await writeFileWhenFree(join(q.root, "project.json"), body, q.root, o.signal);
  });
  o.progress?.(total, total);
  return {
    output: out, revision: tl0.revision, files: copies.length, bytes: total - 1, shared,
    copied: copies.map((c) => ({ role: c.role, to: c.to })), omitted, warnings,
    pending: [...allClips(tl.tracks)].flatMap((c) => Object.keys(c.pending ?? {}).map((op) => `${op} ${c.id}`)),
    system_fonts: [...new Set([...allClips(tl.tracks)].flatMap((c) => (typeof c.font === "string" && !clipFileRefs([{ clips: [c] }]).length ? [c.font] : [])))],
    history: `the current state only: revision ${tl0.revision} of the original, as revision 0 with no undo history (renders/, previews/ and the history are not copied)`,
  };
}

/** The output's parent folder, made when missing. */
function ensureParent(out: string) { const d = dirname(out); mkdirSync(d, { recursive: true }); return d; }
