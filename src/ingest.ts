// Importing many files at once: a folder (or several paths) as one plan a person or an agent reads first
// (every file with what will happen to it, unsupported ones named with the reason), then one import of the chosen files: probed a few at a
// time, imported in one batch (one revision, one undo step). A file already in the project, or the same bytes twice, is not imported again.
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve as presolve, sep } from "node:path";
import { hashFile } from "./file-hash.ts";
import { MEDIA_EXT } from "./media.ts";
import { EditError } from "./model.ts";
import { sameFile } from "./ops.ts";
import type { Project } from "./project.ts";

export type PlanStatus = "new" | "in_project" | "duplicate" | "unsupported" | "failed" | "imported" | "skipped";
/** One file of a plan. source: its absolute path. name: where it sits under what was asked for. */
export type PlanItem = { source: string; name: string; bytes: number | null; status: PlanStatus; asset?: string; duplicate_of?: string; reason?: string };
export type Plan = { items: PlanItem[]; counts: Record<PlanStatus, number> };

/** a plan lists at most this many files, from folders at most this deep: a wrong folder (a home directory) is refused, not walked for minutes */
export const PLAN_MAX_FILES = 2000, PLAN_MAX_DEPTH = 8;
export const counts = (items: PlanItem[]) => {
  const c = { new: 0, in_project: 0, duplicate: 0, unsupported: 0, failed: 0, imported: 0, skipped: 0 };
  for (const i of items) c[i.status]++;
  return c;
};
const extOk = (name: string) => MEDIA_EXT.has(extname(name).toLowerCase());
const why = (name: string) => (extname(name).toLowerCase() === ".json" ? "a .json (Lottie) is imported only by its own path" : `not a media file AgentCut imports (${extname(name) || "no extension"})`);

/** A file name from elsewhere (a drop, a media path copied elsewhere) as a plain name in media/: NFC, no folder parts, no control or reserved characters, no leading dot, at most 200 characters with its extension kept. */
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
async function markDuplicates(items: PlanItem[], assets: { id: string; abs: string; bytes: number }[], signal?: AbortSignal) {
  const sizes = new Map<number, number>();
  for (const x of [...assets.map((a) => a.bytes), ...items.filter((i) => i.status === "new" && i.bytes !== null).map((i) => i.bytes!)]) sizes.set(x, (sizes.get(x) ?? 0) + 1);
  const seen = new Map<string, string>();
  const h = async (f: string) => (await hashFile(f, signal)).sha;
  for (const a of assets) if ((sizes.get(a.bytes) ?? 0) > 1) try { seen.set(`${a.bytes}:${await h(a.abs)}`, `asset ${a.id}`); } catch { signal?.throwIfAborted(); /* unreadable: compared by path only */ }
  for (const i of items) {
    if (i.status !== "new" || (sizes.get(i.bytes!) ?? 0) < 2) continue;
    let k: string;
    try { k = `${i.bytes}:${await h(i.source)}`; }
    catch (e: any) { signal?.throwIfAborted(); i.status = "failed"; i.reason = `cannot read it: ${e instanceof EditError ? e.message : e?.code ?? e?.message ?? e}`; continue; }
    const first = seen.get(k);
    if (first) { i.status = "duplicate"; i.duplicate_of = first; i.reason = `the same bytes as ${first}`; }
    else seen.set(k, i.name);
  }
}

/** Walk local paths: each file named is given to add (named: true), each folder is walked (symlinked folders are not followed, a link out of the
 *  folder is not taken, at most PLAN_MAX_DEPTH deep); what is skipped or cannot be listed goes to items with why. */
export function walkPaths(paths: string[], items: PlanItem[], add: (abs: string, name: string, bytes: number, named?: boolean) => void) {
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
}

/** The plan for local paths: each file named, each folder walked (symlinked folders are not followed; hidden files and other files are listed as unsupported). */
export async function planLocal(p: Project, paths: string[], signal?: AbortSignal): Promise<Plan> {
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
  walkPaths(paths, items, add);
  await markDuplicates(items, assets, signal);
  return { items, counts: counts(items) };
}
