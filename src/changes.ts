// What one history step changed, as the page's activity list shows it: clips added, removed or changed (with the fields before and after), tracks,
// markers and settings. Pure: two saved timelines in, the list out. Times are timeline seconds of the state the clip is in (a removed clip: where it was),
// so a change can be found on the timeline; a clip inside a compound is placed at its compound, and so are the compound's own tracks (inside).
import { allClips, clone, EditError, isSpeech, lengthRuled, PAIR, parseTime, placeRuled, resolve, stretchedSounds, transitionOf, type Clip, type Timeline, type Track } from "./model.ts";
import { enterExitOf, speedIntegral } from "./anim.ts";
import { compressorMemory } from "./audiofx.ts";
import { clipDur, clipEnd, clipStart } from "./layout.ts";
import { playsFrom, transitionSpan } from "./pair.ts";

export type Field = { key: string; before?: string; after?: string };
export type Change = {
  kind: "added" | "removed" | "changed";
  what: "clip" | "track" | "markers" | "settings" | "assets";
  id: string;
  type?: string; // a clip's type, a track's kind
  track?: string;
  inside?: string; // the compound a clip or track is in
  t?: number; end?: number;
  fields?: Field[];
};

const MAX_TEXT = 80, MAX_CHANGES = 200;
const text = (v: unknown) => { if (v === undefined) return undefined; const s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v); return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT - 1) + "…" : s; };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** the fields of two versions of one object that differ (skip: keys compared elsewhere) */
function fields(a: Record<string, unknown>, b: Record<string, unknown>, skip: string[] = []): Field[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !skip.includes(k)).sort();
  return keys.filter((k) => !same(a[k], b[k])).map((k) => ({ key: k, before: text(a[k]), after: text(b[k]) }));
}

/** root: the top-level track the clip plays on (a nested clip: its compound's); i: its place in its track's list */
type Placed = { c: Clip; track: string; root: string; inside?: string; t: number; end: number; i: number; blend?: Blend };
/** the transition into a top-level clip as the renderer and the mix play it (pair.ts): what it plays from, its seconds, whether the sound fades too */
type Blend = { from: string; d: number; sound: boolean };
function blendOf(tr: Track, i: number): Blend | undefined {
  const c = tr.clips[i], spec = tr.kind !== "audio" && c.transition && PAIR.drawn(c) ? transitionOf(c) : null, p = spec ? playsFrom(tr, i, PAIR) : null;
  if (!spec || !p || !PAIR.drawn(p)) return undefined;
  const d = transitionSpan(spec.duration, clipDur(c), clipDur(p));
  return { from: p.id, d, sound: clipEnd(p) <= clipStart(c) + d + 1e-4 };
}
/** every clip by id, with where it plays: a top-level clip at its own time, a nested one at its compound's */
function placed(tl: Timeline): Map<string, Placed> {
  const out = new Map<string, Placed>(), r = resolve(clone(tl));
  const walk = (tracks: Track[], inside: Placed | undefined) => {
    for (const tr of tracks) for (const [i, c] of (tr.clips || []).entries()) {
      const p: Placed = inside ? { c, track: tr.id, root: inside.root, inside: inside.c.id, t: inside.t, end: inside.end, i: 0 } : { c, track: tr.id, root: tr.id, t: +clipStart(c).toFixed(3), end: +clipEnd(c).toFixed(3), i: 0 };
      if (!inside) p.blend = blendOf(tr, i);
      if (c.id && !out.has(c.id)) out.set(c.id, p);
      if (c.type === "compound" && Array.isArray(c.tracks)) walk(c.tracks, p);
    }
  };
  walk(r.tracks, undefined);
  // the fields are compared as saved: the resolved copy only places them
  const raw = new Map<string, [Clip, number]>();
  const rawWalk = (tracks: Track[]) => { for (const tr of tracks) for (const [i, c] of (tr.clips || []).entries()) { if (c.id && !raw.has(c.id)) raw.set(c.id, [c, i]); if (c.type === "compound" && Array.isArray(c.tracks)) rawWalk(c.tracks); } };
  rawWalk(tl.tracks);
  for (const [id, p] of out) { const r = raw.get(id); if (r) [p.c, p.i] = r; }
  return out;
}

/** one list of tracks -> another (the timeline's, or one compound's: inside), by id: added, removed, a setting changed, a new place in the draw order */
function trackChanges(xs: Track[], ys: Track[], inside?: string): Change[] {
  const out: Change[] = [], ta = new Map(xs.map((t) => [t.id, t])), tb = new Map(ys.map((t) => [t.id, t])), into = inside ? { inside } : {};
  const moved = movedTracks(xs, ys), ia = new Map(xs.map((t, i) => [t.id, i])), ib = new Map(ys.map((t, i) => [t.id, i]));
  for (const [id, t] of tb) {
    const o = ta.get(id);
    if (!o) out.push({ kind: "added", what: "track", id, type: t.kind, ...into });
    else {
      const f = fields(o as unknown as Record<string, unknown>, t as unknown as Record<string, unknown>, ["clips"]);
      if (moved.has(id)) f.unshift({ key: "index", before: text(ia.get(id)), after: text(ib.get(id)) });
      if (f.length) out.push({ kind: "changed", what: "track", id, type: t.kind, ...into, fields: f });
    }
  }
  for (const [id, t] of ta) if (!tb.has(id)) out.push({ kind: "removed", what: "track", id, type: t.kind, ...into });
  return out;
}

/** before -> after, clips in the order of their time (after, else before), then tracks (the timeline's, then each compound's), markers, settings; at most MAX_CHANGES, `more` says how many were left out */
export function diffTimelines(before: Timeline, after: Timeline): { changes: Change[]; more: number } {
  const A = placed(before), B = placed(after), list: Change[] = [], reordered = new Set<string>();
  const at = (p: Placed) => ({ track: p.track, ...(p.inside ? { inside: p.inside } : {}), t: p.t, end: p.end });
  // a compound's tracks are compared as the timeline's: what plays inside it, in its draw order
  const nested = [...B].flatMap(([id, b]) => { const a = A.get(id); return a && Array.isArray(a.c.tracks) && Array.isArray(b.c.tracks) ? [[id, a.c.tracks, b.c.tracks] as const] : []; });
  for (const [, xs, ys] of [["", before.tracks, after.tracks] as const, ...nested]) reorderedClips(xs, ys, reordered);
  for (const [id, b] of B) {
    const a = A.get(id);
    if (!a) list.push({ kind: "added", what: "clip", id, type: b.c.type, ...at(b) });
    else {
      const f = fields(a.c, b.c, ["tracks"]);
      if (reordered.has(id)) f.unshift({ key: "index", before: text(a.i), after: text(b.i) });
      if (a.track !== b.track) f.unshift({ key: "track", before: text(a.track), after: text(b.track) });
      if (f.length) list.push({ kind: "changed", what: "clip", id, type: b.c.type, ...at(b), fields: f });
    }
  }
  for (const [id, a] of A) if (!B.has(id)) list.push({ kind: "removed", what: "clip", id, type: a.c.type, ...at(a) });
  list.sort((x, y) => (x.t ?? 0) - (y.t ?? 0));
  list.push(...trackChanges(before.tracks, after.tracks), ...nested.flatMap(([id, xs, ys]) => trackChanges(xs, ys, id)));
  if (!same(before.markers ?? [], after.markers ?? [])) list.push({ kind: "changed", what: "markers", id: "markers", fields: [{ key: "markers", before: text(before.markers ?? []), after: text(after.markers ?? []) }] });
  const s = fields(before.settings as unknown as Record<string, unknown>, after.settings as unknown as Record<string, unknown>);
  if (s.length) list.push({ kind: "changed", what: "settings", id: "settings", fields: s });
  const aa = before.assets ?? {}, ab = after.assets ?? {}, path = (x: { path?: string } | undefined, k: string) => text(x?.path ?? k);
  const assets = [...new Set([...Object.keys(aa), ...Object.keys(ab)])].filter((k) => !same(aa[k], ab[k]))
    .map((k) => ({ key: k, ...(k in aa ? { before: path(aa[k], k) } : {}), ...(k in ab ? { after: path(ab[k], k) } : {}) }));
  if (assets.length) list.push({ kind: "changed", what: "assets", id: "assets", fields: assets }); // a relink (the record changed, the id kept) is named with its old and new file
  return { changes: list.slice(0, MAX_CHANGES), more: Math.max(0, list.length - MAX_CHANGES) };
}


/** What a UI chat run may change (ui.ts startChat): only clips that play inside range [a, b] (timeline seconds), and never a protected clip or a clip on a
 *  protected track. Fixed for the run; the run's MCP server checks every batch (api.ts apply) and the editor checks each proposal against it. */
export type Scope = { range?: [number, number]; clips?: string[]; tracks?: string[] };

/** a scope in words, as the agent reads it */
export const scopeText = (s: Scope) => [s.range ? `only clips that play within ${s.range[0]}-${s.range[1]} s (transitions and ducking included)` : "", s.clips ? `never the clips ${s.clips.join(", ")}` : "",
  s.tracks ? `nothing on the tracks ${s.tracks.join(", ")}` : ""].filter(Boolean).join("; ");

/** a scope as sent (the page, the run's env): {range?: [a, b] with 0 <= a < b, clips?: [id], tracks?: [id]}; nothing set is no scope */
export function parseScope(v: unknown): Scope | undefined {
  if (v === undefined || v === null) return undefined;
  const bad = (m: string) => new EditError(`scope ${m}`, "bad_request", "scope is {range?: [start, end] in seconds, clips?: [clip ids], tracks?: [track ids]}");
  if (typeof v !== "object" || Array.isArray(v)) throw bad("must be an object");
  const o = v as Record<string, unknown>, extra = Object.keys(o).filter((k) => k !== "range" && k !== "clips" && k !== "tracks");
  if (extra.length) throw bad(`has unknown field ${extra[0]}`);
  const ids = (k: "clips" | "tracks") => {
    const x = o[k];
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || x.some((s) => typeof s !== "string" || !s)) throw bad(`${k} must be a list of ids`);
    return x.length ? [...new Set(x as string[])] : undefined;
  };
  let range: [number, number] | undefined;
  if (o.range !== undefined && o.range !== null) {
    const r = o.range;
    if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => typeof n === "number" && Number.isFinite(n)) || !(r[0] >= 0 && r[0] < r[1])) throw bad("range must be [start, end] with 0 <= start < end");
    range = [r[0], r[1]];
  }
  const s: Scope = { ...(range ? { range } : {}), ...(ids("clips") ? { clips: ids("clips") } : {}), ...(ids("tracks") ? { tracks: ids("tracks") } : {}) };
  return Object.keys(s).length ? s : undefined;
}

/** What the person had selected in the page when they sent a chat message (ui.ts startChat): clips and the in/out marks. Context for the agent, never a limit. */
export type Selection = { clips?: string[]; range?: [number, number] };
const MAX_SELECTED = 200;

/** a selection as the page sends it; none is absent, so an empty one is refused */
export function parseSelection(v: unknown): Selection | undefined {
  if (v === undefined || v === null) return undefined;
  const bad = (m: string) => new EditError(`selection ${m}`, "bad_request", `selection is {clips?: [1 to ${MAX_SELECTED} clip ids], range?: [start, end] in seconds}, at least one of them`);
  if (typeof v !== "object" || Array.isArray(v)) throw bad("must be an object");
  const { clips, range, ...rest } = v as Record<string, unknown>;
  if (Object.keys(rest).length) throw bad(`has unknown field ${Object.keys(rest)[0]}`);
  if (clips === undefined && range === undefined) throw bad("names nothing");
  if (clips !== undefined && !(Array.isArray(clips) && clips.length && clips.length <= MAX_SELECTED && clips.every((s) => typeof s === "string" && s))) throw bad(`clips must be a list of 1 to ${MAX_SELECTED} ids`);
  if (range !== undefined && !(Array.isArray(range) && range.length === 2 && range.every((n) => typeof n === "number" && Number.isFinite(n)) && range[0] >= 0 && range[0] < range[1])) throw bad("range must be [start, end] with 0 <= start < end");
  return { ...(clips ? { clips: [...new Set(clips as string[])] } : {}), ...(range ? { range: range as [number, number] } : {}) };
}

type SelectedClip = { id: string; type: string; track: string; inside?: string; start: number; end: number };

/** the selection as the timeline holds it: each clip where it plays (a nested one at its compound's time), and the top-level clips that play in the range;
 *  throws not_found for an id that is not on the timeline */
export function selectionNote(tl: Timeline, clips: string[] = [], range?: [number, number]) {
  const all = placed(tl), unknown = clips.filter((id) => !all.has(id));
  if (unknown.length) throw new EditError(`the selection names no clip on the timeline: ${unknown.join(", ")}; nothing was sent`, "not_found", "select the clips again and resend");
  const note = (id: string): SelectedClip => { const p = all.get(id)!; return { id, type: p.c.type, track: p.track, ...(p.inside ? { inside: p.inside } : {}), start: p.t, end: p.end }; };
  return { clips: clips.map(note), ...(range ? { range: { start: range[0], end: range[1], clips: [...all].filter(([, p]) => !p.inside && p.t < range[1] && p.end > range[0]).map(([id]) => note(id)) } } : {}) };
}

/** where a change to a clip is seen or heard: [t0, t1] of it, widened by what plays beyond it (ducking around a speech clip, a track compressor after it). A
 *  transition plays inside the incoming clip's own span (from its start, on every track), so it widens nothing */
function reach(p: Placed, tracks: Map<string, Track>, t0 = p.t, t1 = p.end): [number, number] {
  const tr = tracks.get(p.root);
  const duck = tr && isSpeech(tr.role) ? 0.25 : 0, memory = tr ? compressorMemory(tr.compressor) : 0;
  return [t0 - duck, t1 + duck + memory];
}

/** the motions spread over a clip's whole length (anim.ts motionMods: they read tl / D); the others repeat in clip time */
const SPREAD = new Set(["ken_burns", "ken_burns_out", "zoom_slow", "pan_left", "pan_right", "pan_up", "pan_down"]);
/** how far before its end a clip's picture or sound depends on where the end is: its fade-out and exit animation; Infinity when all of it does (a motion spread
 *  over its length, a reversed clip read back from its end, a typewriter or words entrance timed by its length) */
function lengthReach(c: Clip): number {
  const motion = typeof c.motion === "string" ? c.motion : c.motion?.type;
  if (SPREAD.has(motion) || c.reverse) return Infinity;
  if ((["enter", "exit"] as const).some((k) => ["typewriter", "words"].includes(enterExitOf(c, k)?.type as string) && !(typeof c[k] === "object" && "duration" in c[k]))) return Infinity;
  return Math.max(parseTime(c.fade_out ?? 0), enterExitOf(c, "exit")?.duration ?? 0);
}

/** where an edit changes what clip a/b plays: only its tail when nothing but its end moved (a length that follows the timeline's end, e.g. until_end music:
 *  the fade-out moves with the end) and its picture does not depend on its length, else all of both spans */
function changedSpans(a: Placed | undefined, b: Placed | undefined, ta: Map<string, Track>, tb: Map<string, Track>, recorded: boolean): [number, number][] {
  if (a && b && !recorded && a.t === b.t && a.track === b.track && a.root === b.root && fields(a.c, b.c, ["tracks", "duration"]).length === 0) {
    const lo = Math.min(a.end, b.end) - lengthReach(a.c), hi = Math.max(a.end, b.end);
    return [reach(a, ta, Math.max(a.t, lo), hi), reach(b, tb, Math.max(b.t, lo), hi)];
  }
  return [...(a ? [reach(a, ta)] : []), ...(b ? [reach(b, tb)] : [])];
}

/** the tracks whose place among the drawn tracks changed (their draw order: sound tracks mix in any order) */
function movedTracks(before: Track[], after: Track[]): Set<string> {
  const drawn = (ts: Track[]) => ts.filter((t) => t.kind !== "audio").map((t) => t.id), xs = drawn(before), ys = drawn(after);
  const a = xs.filter((x) => ys.includes(x)), b = ys.filter((x) => xs.includes(x));
  return new Set(a.filter((x, i) => b[i] !== x));
}

/** adds to `into` the clips whose order among the clips both versions of a track hold changed (a free track's draw order, a magnetic track's sequence) */
function reorderedClips(before: Track[], after: Track[], into: Set<string>): Set<string> {
  const ob = new Map(after.map((t) => [t.id, (t.clips || []).map((c) => c.id)]));
  for (const t of before) {
    const xs = (t.clips || []).map((c) => c.id), ys = ob.get(t.id);
    if (!ys) continue;
    const common = new Set(xs.filter((x) => ys.includes(x))), a = xs.filter((x) => common.has(x)), b = ys.filter((x) => common.has(x));
    a.forEach((x, i) => { if (b[i] !== x) into.add(x); });
  }
  return into;
}

/** a media record as far as it is seen or heard: labels (annotate_moment) are for search and change no picture or sound */
const plays = (a: Timeline["assets"][string] | undefined) => { if (!a) return a; const { moments: _labels, ...rest } = a; return rest; };
/** a clip's media record changed (relink_asset: another file, the same id): the clip changes with no field of its own changed */
const recordChanged = (before: Timeline, after: Timeline, a: Placed, b: Placed) => typeof b.c.asset === "string" && !same(plays(before.assets?.[a.c.asset as string]), plays(after.assets?.[b.c.asset as string]));

/** the ways an edit from `before` to `after` leaves the scope, one message each; empty: it stays inside. Clips are compared as saved and where they play
 *  (resolved), so a change that moves a clip by a ripple, an attachment or a computed length counts as a change to that clip; on a free track the draw order counts. */
export function scopeViolations(before: Timeline, after: Timeline, s: Scope): string[] {
  const A = placed(before), B = placed(after), out: string[] = [], eps = 1e-3;
  const tracksA = new Map(before.tracks.map((t) => [t.id, t])), tracksB = new Map(after.tracks.map((t) => [t.id, t]));
  const clips = new Set(s.clips ?? []), tracks = new Set(s.tracks ?? []), [lo, hi] = s.range ?? [-Infinity, Infinity];
  const reordered = reorderedClips(before.tracks, after.tracks, new Set());
  const moved = movedTracks(before.tracks, after.tracks);
  // a compound plays what is inside it: its nested tracks (their clips, order and settings) and the media records they read are its picture and sound
  const nestedAssets = (tl: Timeline, c: Clip) => {
    const ids: string[] = [], walk = (ts: Track[]) => { for (const t of ts) for (const x of t.clips || []) { if (typeof x.asset === "string") ids.push(x.asset); if (Array.isArray(x.tracks)) walk(x.tracks); } };
    if (Array.isArray(c.tracks)) walk(c.tracks);
    return ids.map((k) => plays(tl.assets?.[k]));
  };
  const insideChanged = (a: Placed, b: Placed) => (a.c.type === "compound" || b.c.type === "compound") && (!same(a.c.tracks, b.c.tracks) || !same(nestedAssets(before, a.c), nestedAssets(after, b.c)));
  for (const id of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(id), b = B.get(id), recorded = !!a && !!b && (recordChanged(before, after, a, b) || insideChanged(a, b));
    // its partner gone, new or resized changes how a clip starts with no field or time of its own changed
    const rewired = !!a && !!b && !same(a.blend, b.blend);
    const own = !a || !b || a.track !== b.track || a.root !== b.root || a.t !== b.t || a.end !== b.end || reordered.has(id) || moved.has(b.root) || recorded || fields(a.c, b.c, ["tracks"]).length > 0;
    if (!own && !rewired) continue;
    const what = !a ? "adds" : !b ? "removes" : "changes";
    if (clips.has(id)) out.push(`it ${what} protected clip '${id}'`);
    const tr = [a?.root, b?.root].find((x) => x !== undefined && tracks.has(x));
    if (tr !== undefined) out.push(`it ${what} clip '${id}' on protected track '${tr}'`);
    const spans = own ? changedSpans(a, b, tracksA, tracksB, recorded || (!!b && moved.has(b.root))) : [];
    if (rewired) { const d = Math.max(a.blend?.d ?? 0, b.blend?.d ?? 0); spans.push(reach(a, tracksA, a.t, a.t + d), reach(b, tracksB, b.t, b.t + d)); }
    const off = s.range ? spans.find(([r0, r1]) => r0 < lo - eps || r1 > hi + eps) : undefined;
    if (off) out.push(`it ${what} clip '${id}' where it plays at ${+off[0].toFixed(3)}-${+off[1].toFixed(3)} s, outside the allowed range ${lo}-${hi} s`);
  }
  const holds = (t: Track | undefined) => !!t && (tracks.has(t.id) || (t.clips || []).some((c) => clips.has(c.id)));
  for (const id of new Set([...tracksA.keys(), ...tracksB.keys()])) {
    const ta = tracksA.get(id), tb = tracksB.get(id);
    const changed = !ta || !tb || fields(ta as unknown as Record<string, unknown>, tb as unknown as Record<string, unknown>, ["clips"]).length > 0;
    if (!changed || !ta) { if (changed && tracks.has(id)) out.push(`it adds protected track '${id}'`); else if (moved.has(id) && tracks.has(id)) out.push(`it moves protected track '${id}' in the draw order`); continue; } // a new track changes nothing that plays; a moved one, its clips (above)
    if (tracks.has(id) || holds(ta)) out.push(`it changes track '${id}', which is protected or holds a protected clip`);
    else if (s.range) out.push(`it changes track '${id}': a track's settings apply to the whole timeline, outside the allowed range`);
  }
  if (!same(before.settings, after.settings)) out.push("it changes the project settings, which apply to the whole timeline");
  if (s.range) {
    const key = (m: unknown) => JSON.stringify(m), ma = new Set((before.markers ?? []).map(key)), mb = new Set((after.markers ?? []).map(key));
    for (const m of [...(before.markers ?? []).filter((x) => !mb.has(key(x))), ...(after.markers ?? []).filter((x) => !ma.has(key(x)))])
      if (!(Number(m.t) >= lo - eps && Number(m.t) <= hi + eps)) { out.push(`it changes a marker at ${m.t} s, outside the allowed range ${lo}-${hi} s`); break; }
  }
  return out;
}

const refusal = (v: string[]) => `batch refused: ${v.slice(0, 5).join("; ")}${v.length > 5 ? `; and ${v.length - 5} more` : ""}; nothing was changed`;

/** throws out_of_scope (nothing is saved) when the edit leaves the scope */
export function checkScope(before: Timeline, after: Timeline, s: Scope | undefined) {
  if (!s) return;
  const v = scopeViolations(before, after, s);
  if (v.length) throw new EditError(refusal(v), "out_of_scope",
    "the person limited this chat's edits: change only clips inside the allowed range, never a protected clip or track (a change that moves later clips, e.g. a ripple on the main track, counts too); ask the person if the edit needs more", undefined, { scope: s });
}

/** A batch's `only` as sent (api.ts apply/propose): the ids of the existing clips it may change, possibly none; undefined is no such limit. */
export function parseOnly(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) throw new EditError("only must be a list of clip ids", "bad_request", ONLY_IDS);
  return [...new Set(v as string[])];
}
const ONLY_IDS = "only lists ids of clips on the timeline as project_info shows them (not refs like 'main#1'); [] allows new clips and markers only";

/** throws not_found when `only` names no clip of `tl`, before the batch does anything */
export function requireOnly(tl: Timeline, only: string[]) {
  const have = new Set([...allClips(tl.tracks)].map((c) => c.id)), unknown = only.filter((id) => !have.has(id));
  if (unknown.length) throw new EditError(`only names no clip on the timeline: ${unknown.join(", ")}; nothing was changed`, "not_found", ONLY_IDS);
}

/** the saved fields of each clip that the timeline computes (layout.ts resolve): a change to one of these alone only follows another edit */
function computedFields(tl: Timeline): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (tracks: Track[]) => {
    const sounds = stretchedSounds({ ...tl, tracks });
    for (const tr of tracks) for (const c of tr.clips || []) {
      out.set(c.id, [...(tr.magnetic || placeRuled(c) ? ["start"] : []), ...(lengthRuled(c) || sounds.has(c) ? ["duration"] : [])]);
      if (Array.isArray(c.tracks)) walk(c.tracks);
    }
  };
  walk(tl.tracks);
  return out;
}

/** the ways an edit from `before` to `after` changes something besides the clips in `only`, one message each; empty: it keeps to them. Clips are compared as
 *  saved, without the computed fields: a clip that only shifts or follows is unchanged (unlike a scope's range, which judges where clips play). Naming a compound
 *  covers what is inside it; a compound not named is held to the same rules inside, where also nothing may be added. New clips, tracks and markers are free. */
export function onlyViolations(before: Timeline, after: Timeline, only: string[]): string[] {
  const A = placed(before), B = placed(after), out: string[] = [], named = new Set(only);
  for (const c of allClips(before.tracks)) if (named.has(c.id) && c.tracks) for (const x of allClips(c.tracks)) named.add(x.id); // parents come first
  const ca = computedFields(before), cb = computedFields(after), reordered = new Set<string>();
  const levels: [string | undefined, Track[], Track[]][] = [[undefined, before.tracks, after.tracks]];
  for (const [id, a] of A) { const b = B.get(id); if (b && !named.has(id) && a.c.tracks && b.c.tracks) levels.push([id, a.c.tracks, b.c.tracks]); }
  const others = (ts: Track[]) => ts.map((t) => ({ ...t, clips: (t.clips || []).filter((c) => !named.has(c.id)) }));
  for (const [, xs, ys] of levels) reorderedClips(others(xs), others(ys), reordered);

  for (const [id, a] of A) {
    if (named.has(id)) continue;
    const b = B.get(id), clip = `clip '${id}'` + (a.inside ? ` (inside compound '${a.inside}')` : "") + (a.c.attach_to ? ` (attached to '${a.c.attach_to}')` : "");
    if (!b) { out.push(`it removes ${clip}`); continue; }
    if (a.track !== b.track || a.inside !== b.inside) { out.push(`it moves ${clip} off track '${a.track}'`); continue; }
    const follows = (ca.get(id) ?? []).filter((k) => cb.get(id)?.includes(k));
    const changed = fields(a.c, b.c, ["tracks", ...follows]).map((f) => f.key);
    if (recordChanged(before, after, a, b)) changed.push("media file");
    if (changed.length) out.push(`it changes ${clip}: ${changed.join(", ")}`);
    else if (reordered.has(id)) out.push(`it reorders ${clip} on track '${a.track}'`);
  }
  for (const [id, b] of B) if (!A.has(id) && b.inside && A.has(b.inside) && !named.has(b.inside)) out.push(`it adds clip '${id}' inside compound '${b.inside}'`);

  for (const [inside, xs, ys] of levels) {
    const now = new Map(ys.map((t) => [t.id, t])), had = new Set(xs.map((t) => t.id)), where = inside ? ` inside compound '${inside}'` : "";
    for (const t of xs) {
      const n = now.get(t.id);
      if (!n) out.push(`it removes track '${t.id}'${where}`);
      else if (fields(t as unknown as Record<string, unknown>, n as unknown as Record<string, unknown>, ["clips"]).length) out.push(`it changes the settings of track '${t.id}'${where}`);
    }
    for (const id of movedTracks(xs, ys)) out.push(`it changes the draw order of track '${id}'${where}`);
    if (inside) for (const t of ys) if (!had.has(t.id)) out.push(`it adds track '${t.id}'${where}`);
  }
  if (!same(before.settings, after.settings)) out.push("it changes the project settings");
  const markers = (after.markers ?? []).map((m) => JSON.stringify(m));
  for (const m of before.markers ?? []) {
    const i = markers.indexOf(JSON.stringify(m));
    if (i < 0) out.push(`it changes the marker at ${m.t} s`);
    else markers.splice(i, 1);
  }
  return out;
}

/** throws out_of_scope (nothing is saved) when the edit changes more than `only` */
export function checkOnly(before: Timeline, after: Timeline, only: string[] | undefined) {
  if (!only) return;
  const v = onlyViolations(before, after, only);
  if (v.length) throw new EditError(refusal(v), "out_of_scope",
    "this batch may change only the clips listed in only: if the person mentioned the other clip too, add its id to only; else leave it alone, or ask them (settings, existing tracks and markers cannot change while only is given)", undefined, { only });
}

/** fewest clips, and smallest share of them or of their seconds, that make a deletion large */
const LARGE_CLIPS = 3, LARGE_SHARE = 0.5;
/** where a clip sits and how it enters, not what it shows or plays: left out when a clip without media is compared by content */
const PLACING = new Set(["id", "name", "start", "duration", "attach_to", "offset", "match_duration", "end_offset", "until_end", "end_at", "group", "transition"]);

/** what a clip shows or plays, whatever its id and place: its media file, else its own content. Captions are regenerated whole (other words, other timing), so
 *  any captions clip stands for another */
function material(tl: Timeline, c: Clip): string {
  if (typeof c.asset === "string") return `media ${tl.assets?.[c.asset]?.path ?? c.asset}`;
  if (c.type === "captions") return "captions";
  return JSON.stringify(c.type === "text" ? c.text : Object.entries(c).filter(([k]) => !PLACING.has(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
}
/** the clips that show or play something: a compound's, not the compound */
const leaves = (tl: Timeline) => [...allClips(tl.tracks)].filter((c) => c.type !== "gap" && c.type !== "compound");
/** the source seconds a video or audio clip plays */
function stretch(c: Clip): [number, number] {
  const from = parseTime(c.in ?? 0), d = clipDur(c);
  return [from, from + (c.keyframes?.speed ? speedIntegral(c.keyframes.speed, d) : d * (Number(c.speed ?? 1) || 1))];
}

/** the clips of `before` that are gone from `after`: neither the id (still on the same file, or on an asset the batch relinked) nor the material is anywhere in it. So a clip that was moved, trimmed,
 *  split, renamed, put in or out of a compound or had its sound detached or reattached is not gone. both timelines resolved */
function goneClips(before: Timeline, after: Timeline, relinked: Set<string>): Clip[] {
  const left = leaves(after), ids = new Map(left.map((c) => [c.id, c])), by = new Map<string, Clip[]>();
  for (const c of left) { const k = material(after, c), list = by.get(k); if (list) list.push(c); else by.set(k, [c]); }
  return leaves(before).filter((c) => {
    const same = ids.get(c.id);
    if (same && same.type === c.type && (c.asset === undefined || (same.asset === c.asset && relinked.has(c.asset as string)) || material(after, same) === material(before, c))) return false;
    const others = by.get(material(before, c)) ?? [];
    if (c.type !== "video" && c.type !== "audio") return !others.some((x) => x.type === c.type);
    const [a0, a1] = stretch(c); // a picture lives on in a video clip; a sound also in the video it was detached from, unless that one is muted
    return !others.some((x) => {
      if (x.type !== c.type && !(c.type === "audio" && x.type === "video" && !x.muted)) return false;
      const [b0, b1] = stretch(x);
      return Math.min(a1, b1) - Math.max(a0, b0) > 0.05;
    });
  });
}

/** throws large_delete (nothing is saved) when the edit takes a large part of the timeline away: at least LARGE_CLIPS clips that are LARGE_SHARE of the clips or
 *  of their seconds, counted over all clips and again over those with media, so that many titles cannot hide the loss of the footage under them. relinked: the
 *  assets the batch points at another file with relink_asset, whose clips stay */
export function checkLargeDelete(before: Timeline, after: Timeline, relinked: Set<string>) {
  const ids = new Map(leaves(after).map((c) => [c.id, c]));
  const moved = (c: Clip) => { const x = ids.get(c.id); return x?.type !== c.type || (c.asset !== undefined && material(after, x) !== material(before, c)); };
  if (leaves(before).filter(moved).length < LARGE_CLIPS) return; // most batches: no need to resolve either side
  const was = resolve(clone(before)), gone = goneClips(was, resolve(clone(after)), relinked);
  if (gone.length < LARGE_CLIPS) return;
  const seconds = (list: Clip[]) => list.reduce((s, c) => s + clipDur(c), 0), all = leaves(was);
  for (const media of [false, true]) {
    const of = media ? all.filter((c) => typeof c.asset === "string") : all, lost = media ? gone.filter((c) => typeof c.asset === "string") : gone;
    const share = Math.max(lost.length / of.length, seconds(lost) / seconds(of));
    if (lost.length < LARGE_CLIPS || !(share >= LARGE_SHARE)) continue;
    const ids = lost.slice(0, 5).map((c) => c.id), kind = media ? "media clips" : "clips", n = +seconds(lost).toFixed(1), total = +seconds(of).toFixed(1);
    throw new EditError(`batch refused: it would delete ${lost.length} of ${of.length} ${kind}, ${n} of their ${total} s (${Math.round(share * 100)}%): ${ids.join(", ")}${lost.length > ids.length ? `, and ${lost.length - ids.length} more` : ""}; nothing was changed`,
      "large_delete", "if the person asked for this deletion, resend with allow_large_delete=true (CLI --allow-large-delete) or list every deleted clip in only; else narrow the batch",
      undefined, { deleted: { clips: lost.length, of: of.length, seconds: n, of_seconds: total, share: +share.toFixed(3), ids } });
  }
}
