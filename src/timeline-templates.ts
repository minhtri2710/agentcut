import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import { home } from "./feedback.ts";
import { allClips, type Asset, type Clip, EditError, findClip, parseTime, resolve, totalDuration, type Dict, type Timeline } from "./model.ts";
import { snapshotCompound } from "./ops-compound.ts";
import type { OpHelpers } from "./ops.ts";
import type { Project } from "./project.ts";
import { checkDir, ensureDir, ensureRoot, writeFile } from "./safe-write.ts";
import { own } from "./own.ts";

const idPattern = /^[0-9a-f-]{36}$/;
const folder = () => join(resolvePath(home()), "templates");
type Entry = { version: 1; id: string; name: string; author?: string; duration: number; clip: Clip; assets: Record<string, Asset> };
export const templateDraft = Symbol("templateDraft");
const meta = ({ id, name, author, duration }: Entry) => ({ id, name, author, duration });

function read(id: string): Entry {
  if (typeof id !== "string" || !idPattern.test(id)) throw new EditError("invalid template id", "bad_value", "use an id from list_templates");
  const path = join(folder(), id + ".json");
  checkDir(resolvePath(home()), folder());
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
    throw new EditError(`template '${id}' was not found`, "not_found", "use list_templates to find an available template");
  try {
    const entry = JSON.parse(readFileSync(path, "utf8"));
    if (entry.version === 1 && entry.id === id && entry.clip?.type === "compound" && Array.isArray(entry.clip.tracks) && entry.assets && typeof entry.assets === "object") return entry;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  throw new EditError(`template '${id}' cannot be read`, "bad_template", "restore or remove its file from the user templates directory");
}

export function listTemplates() {
  checkDir(resolvePath(home()), folder());
  if (!lstatSync(folder(), { throwIfNoEntry: false })) return [];
  return readdirSync(folder(), { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith(".json") && idPattern.test(basename(f.name, ".json")))
    .map((f) => meta(read(basename(f.name, ".json")))).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function publishTemplate(entry: Entry, author: string) {
  ensureRoot(home());
  ensureDir(resolvePath(home()), folder());
  writeFile(join(folder(), entry.id + ".json"), JSON.stringify({ ...entry, author }) + "\n", resolvePath(home()));
}

function draft(p: Project, tl: Timeline, h: OpHelpers, a: Dict) {
  if (typeof a.name !== "string" || !a.name.trim() || a.name.trim().length > 120)
    throw new EditError("template name must be 1–120 characters", "bad_value", "pass name: 'Intro', for example");
  if (a.ids !== undefined ? a.start !== undefined || a.end !== undefined : a.start === undefined || a.end === undefined)
    throw new EditError("pass either ids or both start and end", "bad_arg", "use ids: ['clip1', 'clip2'] or start: 1, end: 4");
  resolve(tl);
  let selected: Set<string> | null = null, range: [number, number] | undefined;
  if (a.ids !== undefined) {
    if (!Array.isArray(a.ids) || !a.ids.length || a.ids.some((id) => typeof id !== "string" || !id.trim()))
      throw new EditError("ids must be a nonempty list of clip ids", "bad_value", "use ids: ['main#0'] or clip ids from info");
    selected = new Set(a.ids.map((id: string) => findClip(tl, h.resolveRef(tl, id.trim()))[2].id));
  } else {
    const start = parseTime(a.start), end = parseTime(a.end);
    if (!(start >= 0 && end - start >= 0.001 && end <= totalDuration(tl) + 1e-6))
      throw new EditError("template range must be inside the timeline and at least 1 ms long", "bad_range", "pass start and end in timeline time");
    range = [start, end];
  }
  const name = a.name.trim();
  const clip = snapshotCompound(tl, name, selected, range);
  const assets: Record<string, Asset> = Object.create(null);
  for (const c of allClips(clip.tracks)) {
    const asset = c.asset && own(tl.assets, c.asset);
    if (asset?.path) assets[c.asset] = { ...asset, path: p.abs(asset.path) };
    if (c.pending) throw new EditError(`'${c.id}' has a pending vision request`, "not_prepared", "run prepare before saving this template");
  }
  const entry: Entry = { version: 1, id: randomUUID(), name, duration: Number(clip.duration), clip, assets };
  return { ...meta(entry), [templateDraft]: entry };
}

export function registerTemplateOps(h: OpHelpers) {
  h.op("save_template", "Save a selection as a compound in the user template library without editing the project. Send this op alone; a dry run writes nothing.",
    { name: "template name", ids: "selected clip ids or refs (instead of a range)", start: "range start", end: "range end" }, (p, tl, a) => draft(p, tl, h, a));
  h.op("insert_template", "Insert a saved library template as an editable compound. Use at on a free track or index on a magnetic track.",
    { template: "id from list_templates / save_template", track: "destination track (main by default)", at: "time on a free track", index: "zero-based index on a magnetic track" }, (p, tl, a) => {
      const entry = read(a.template), tr = h.ensureTrack(tl, a.track ?? "main", "compound");
      if (tr.kind === "audio") throw new EditError("cannot insert a compound on an audio track", "bad_track", "pick a video track");
      if (tr.magnetic ? a.at !== undefined : a.index !== undefined)
        throw new EditError("placement does not match the track", "bad_arg", tr.magnetic ? "use index on a magnetic track" : "use at on a free track");
      if (a.index !== undefined && (!Number.isInteger(a.index) || a.index < 0 || a.index > tr.clips.length))
        throw new EditError("index is outside the track", "bad_value", `use an index from 0 to ${tr.clips.length}`);
      resolve(tl);
      const paths = new Map(Object.entries(tl.assets).map(([id, asset]) => [p.abs(asset.path), id]));
      const used = new Set([...tl.tracks.map((t) => t.id), ...Object.keys(tl.assets), ...Array.from(allClips(tl.tracks), (c) => c.id)]);
      const counters = new Map<string, number>();
      const next = (prefix: string) => {
        let n = counters.get(prefix) ?? 0;
        while (used.has(prefix + ++n)) { /* find an unused suffix */ }
        counters.set(prefix, n);
        used.add(prefix + n);
        return prefix + n;
      };
      const assets = new Map(Object.entries(entry.assets).map(([id, asset]) => {
        let dest = paths.get(asset.path);
        if (!dest) {
          dest = next("asset");
          tl.assets[dest] = { ...asset, path: p.rel(asset.path) };
          paths.set(asset.path, dest);
        }
        return [id, dest];
      }));
      const c = entry.clip, id = next("cmp");
      c.id = id;
      const names = new Map<string, string>(), groups = new Map<string, string>();
      const nested = [...allClips(c.tracks)];
      for (const x of nested) {
        const nid = next(own(h.PREFIX, x.type) ?? "clip");
        names.set(x.id, nid);
        x.id = nid;
      }
      for (const x of nested) {
        for (const field of ["attach_to", "match_duration", "end_at"]) if (names.has(x[field])) x[field] = names.get(x[field]);
        if (assets.has(x.asset)) x.asset = assets.get(x.asset);
        for (let g = x.group; g; g = g.parent) {
          const old = g.id;
          if (!groups.has(old)) groups.set(old, next("cmp"));
          g.id = groups.get(old);
        }
      }
      h.place(tl, tr, c, a);
      resolve(tl);
      return { id, template: entry.id, track: tr.id, start: c.start, duration: c.duration };
    });
}
