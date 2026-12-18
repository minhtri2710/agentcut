// add_composition / update_composition: a motion composition (motion.ts) written as one compound clip of ordinary layers. The compound stores {name, params, built}; update_composition
// merges new params over the stored ones and rebuilds the layers under the same ids, unless the layers were edited by hand since (their digest no longer matches `built`).
import { allClips, clipDur, EditError, findClip, newId, parseTime, resolve, round6, type Dict, type Timeline } from "./model.ts";
import { buildComposition, checkParams, compositionNames, compositionOf, COMPOSITIONS, digestOf } from "./motion.ts";
import { own } from "./own.ts";
import type { OpHelpers } from "./ops.ts";

export function registerMotionOps(h: OpHelpers) {
  const nestedIds = (tracks: Dict[]) => tracks.flatMap((t) => t.clips.map((c: Dict) => c.id as string));

  /** The media a composition names is an asset of the project, and the params keep its id (never a path): a file given by path is imported once, an id is used as it is,
   *  so a later update, a relink or a move of the project reads the asset and never the original file. Returns the params to store. */
  const withAsset = async (p: Parameters<typeof h.call>[1], tl: Timeline, params: Dict): Promise<Dict> => {
    if (typeof params.src !== "string") return params;
    const given = params.src;
    if (own(tl.assets, given)) {
      if (tl.assets[given].kind !== "image") throw new EditError(`param 'src': asset '${given}' is a ${tl.assets[given].kind}, the composition needs an image`, "bad_param", "an image asset id or an image file path");
      return params;
    }
    return { ...params, src: ((await h.call("import_media", p, tl, { path: given })).asset as string) };
  };
  const build = async (tl: Timeline, name: string, params: Dict, id: string, D: number) => {
    const s = tl.settings as Dict;
    return buildComposition(name, params, { W: Number(s.width), H: Number(s.height), D, id, asset: params.src as string | undefined });
  };

  h.op("add_composition", "Add a motion composition: a named, parameterised group of ordinary layers (text with a spring reveal per letter or word, shapes, a photo) built as one compound clip with ids '<id>_<layer>'. " +
    "Compositions: " + Object.entries(COMPOSITIONS).map(([k, d]) => `${k} (${d.doc}; params: ${Object.entries(d.params).map(([n, x]) => n + ("required" in x && x.required ? "*" : "")).join(", ")})`).join("; ") +
    ". Edit its params later with update_composition; trim, move, fade and effect it like any compound.",
    { name: compositionNames().join("|"), params: "the composition's params (unknown, missing and out-of-range ones are refused)", id: "compound id (auto cmpN; the layers are '<id>_<layer>')", track: "default: the composition's own track", at: "start", after: "start after this clip", duration: "seconds (default: the composition's own)" },
    async (p, tl, a) => {
      const def = compositionOf(a.name), params = checkParams(a.name, a.params);
      for (const k of Object.keys(a)) if (!["op", "name", "params", "id", "track", "at", "after", "duration"].includes(k)) throw new EditError(`add_composition: unknown argument '${k}'`, "bad_arg", "arguments: name, params, id, track, at, after, duration");
      const D = round6(a.duration === undefined ? def.duration : parseTime(a.duration, "duration"));
      if (!(D > 0)) throw new EditError("duration must be > 0", "bad_value");
      const id = a.id ?? newId(tl, h.PREFIX.compound);
      const stored = await withAsset(p, tl, params), tracks = await build(tl, a.name, stored, id, D);
      const used = new Set([...allClips(tl.tracks)].map((c) => c.id));
      for (const x of nestedIds(tracks)) if (used.has(x) || x === id) throw new EditError(`clip id '${x}' already exists`, "exists", "pick another composition id");
      const track = a.track ?? def.track;
      const r = await h.call("add_clip", p, tl, { type: "compound", id, track, duration: D, tracks, composition: { name: a.name, params: stored, built: digestOf(tracks) }, ...(a.at !== undefined ? { at: a.at } : {}), ...(a.after ? { after: a.after } : {}) });
      return { ...r, layers: nestedIds(tracks) };
    });

  h.op("update_composition", "Change the params of a composition clip (add_composition): the given params merge over the stored ones and its layers are rebuilt under the same ids for the clip's current length. " +
    "Refused (composition_modified) when its layers were edited by hand since: expand_compound it, or add_composition again.",
    { id: "the composition clip", params: "params to change (null removes one back to its default)" }, async (p, tl, a) => {
      const [, , c] = findClip(tl, a.id);
      if (c.type !== "compound" || !c.composition) throw new EditError(`'${c.id}' is not a composition`, "bad_type", "update_composition edits clips made by add_composition; use update_clip for the rest");
      for (const k of Object.keys(a)) if (!["op", "id", "params"].includes(k)) throw new EditError(`update_composition: unknown argument '${k}'`, "bad_arg", "arguments: id, params");
      if (c.composition.built !== digestOf(c.tracks)) throw new EditError(`the layers of '${c.id}' were edited since it was built`, "composition_modified", `expand_compound id=${c.id} to keep the edits, or remove it and add_composition again`);
      if (!a.params || typeof a.params !== "object" || Array.isArray(a.params)) throw new EditError("params must be an object", "bad_param");
      const next: Dict = { ...c.composition.params, ...a.params };
      for (const [k, v] of Object.entries(next)) if (v === null) delete next[k];
      const params = await withAsset(p, tl, checkParams(c.composition.name, next));
      const D = round6(parseTime(c.in ?? 0) + clipDur(c) * (Number(c.speed ?? 1) || 1));
      const tracks = await build(tl, c.composition.name, params, c.id, D);
      const used = new Set([...allClips(tl.tracks)].filter((x) => !nestedIds(c.tracks).includes(x.id)).map((x) => x.id));
      for (const x of nestedIds(tracks)) if (used.has(x)) throw new EditError(`clip id '${x}' already exists`, "exists");
      c.tracks = tracks;
      c.composition = { name: c.composition.name, params, built: digestOf(tracks) };
      resolve(tl);
      return { id: c.id, layers: nestedIds(tracks), params };
    });
}
