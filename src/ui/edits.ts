import { planFillerCuts } from "../fillers.ts";
import { headOf, joinAfter, type Places, run, skipped } from "../joins.ts";
import type { readClip } from "../takes.ts";
import { near, packKf, pts } from "./keyframes.ts";
import { dur, num, start } from "./time.ts";
import type { Clip, Dict, Op, Track } from "./types.ts";
import type { LibraryKind } from "../library-kinds.ts";

export type DragMode = "move" | "l" | "r";

/** The ops a clip drag turns into on release: move (other lane = other track; magnetic = new index) or trim an edge.
 *  dt is the dragged time; s0 and d0 are the clip's start and duration when the drag began; dest is the lane the pointer ended on. */
export function dragEdit(mode: DragMode, c: Clip, tr: Track, tracks: Track[], dest: string, dt: number, s0: number, d0: number): { ops: Op[]; label: string } {
  if (mode === "l") return { ops: [{ op: "trim_clip", id: c.id, trim_start: dt }], label: "trim_clip " + c.id };
  if (mode === "r") return { ops: [{ op: "trim_clip", id: c.id, duration: +Math.max(0.04, d0 + dt).toFixed(3) }], label: "trim_clip " + c.id };
  const dtr = tracks.filter((x) => x.id === dest)[0] || tr;
  const op: Op = { op: "move_clip", id: c.id };
  if (dest !== tr.id) op.track = dest;
  if (c.attach_to) { // a connected clip's start follows its parent: dragging changes its offset
    const batch: Op[] = [{ op: "update_clip", id: c.id, set: { offset: +(num(c.offset || 0) + dt).toFixed(3) } }];
    if (op.track) batch.unshift(op);
    return { ops: batch, label: "move " + c.id };
  }
  if (dtr.magnetic) {
    const at = s0 + dt;
    let idx = 0;
    dtr.clips.forEach((o) => { if (o.id !== c.id && start(o) + dur(o) / 2 < at + d0 / 2) idx++; });
    op.index = idx;
  } else op.at = +Math.max(0, s0 + dt).toFixed(3);
  return { ops: [op], label: "move_clip " + c.id };
}

/** A clip (its fields: an asset, or a text with a preset) dropped on a lane at time `at`: one add_clip. A magnetic track takes it at the index the drop point falls in (before every clip whose middle is later), any other track at that time. */
export function dropEdit(tr: Track, fields: Dict, at: number): Op {
  if (!tr.magnetic) return { op: "add_clip", track: tr.id, ...fields, at: +Math.max(0, at).toFixed(3) };
  return { op: "add_clip", track: tr.id, ...fields, index: tr.clips.filter((o) => start(o) + dur(o) / 2 < at).length };
}

/** A library item (library.ts LIBRARY) put on clip c, or on nothing selected (null): an effect goes on the clip or the whole video, a look becomes a picture's grade base,
 *  a transition leads into the clip, a text or caption preset restyles a clip of that type. null: the item does not go there. */
export function libEdit(kind: LibraryKind, name: string, c: Clip | null): Op | null {
  if (kind === "effect") return c ? { op: "add_effect", id: c.id, type: name } : { op: "add_effect", type: name };
  if (!c) return null;
  switch (kind) {
    case "look": return c.type === "video" || c.type === "image" ? { op: "update_clip", id: c.id, set: { color: { look: name } } } : null;
    case "transition": return { op: "add_transition", to: c.id, type: name };
    case "text": return c.type === "text" ? { op: "update_clip", id: c.id, set: { preset: name } } : null;
    case "caption": return c.type === "captions" ? { op: "update_clip", id: c.id, set: { preset: name } } : null;
    case "motion": return null; // a composition takes params: its dialog builds the op (motion.tsx)
    default: return kind satisfies never;
  }
}

/** dragging a keyframe tick by `delta` seconds moves every prop's point at time kt: one set_keyframes per prop that has one there */
export function kfMoveBatch(c: Clip, kt: number, delta: number): Op[] {
  const nt = +Math.max(0, Math.min(dur(c), kt + delta)).toFixed(3), batch: Op[] = [];
  Object.keys(c.keyframes).forEach((p) => {
    let list = pts(c.keyframes[p]);
    if (!list.some((q) => near(q[0], kt))) return;
    list = list.filter((q) => !near(q[0], nt)).map((q) => (near(q[0], kt) ? [nt, q[1], q[2]] as typeof q : q));
    batch.push({ op: "set_keyframes", id: c.id, prop: p, keyframes: packKf(list) });
  });
  return batch;
}

/** The update_clip `set` for an inspector edit: what differs from the text the box was filled with.
 *  update_clip merges dicts (keyframes replace), so a key removed inside one is sent as null. n counts the changed keys. */
export function clipPatch(was: Dict, now: Dict): { set: Dict; n: number } {
  const set: Dict = {};
  let n = 0;
  const isO = (v: any) => v && typeof v === "object" && !Array.isArray(v);
  const gone = (a: Dict, b: Dict): Dict => {
    const o = JSON.parse(JSON.stringify(b));
    Object.keys(a).forEach((k) => { if (!(k in b)) o[k] = null; else if (isO(a[k]) && isO(b[k])) o[k] = gone(a[k], b[k]); });
    return o;
  };
  Object.keys(now).forEach((k) => {
    if (k !== "id" && JSON.stringify(now[k]) !== JSON.stringify(was[k])) { set[k] = k !== "keyframes" && isO(was[k]) && isO(now[k]) ? gone(was[k], now[k]) : now[k]; n++; }
  });
  Object.keys(was).forEach((k) => { if (!(k in now)) { set[k] = null; n++; } });
  return { set, n };
}

/** The group ids to offer "Regroup" for: expand_compound stamps what it places with group.id, make_compound from=<id> takes it back.
 *  Not offered when the id is taken by a clip, nested ones included (the server would answer "exists"). */
export function regroupIds(tracks: Track[]): string[] {
  const used = new Set<string>();
  (function ids(ts: Track[]) { ts.forEach((tr) => tr.clips.forEach((c) => { used.add(c.id); if (c.type === "compound") ids(c.tracks || []); })); })(tracks);
  const seen = new Set<string>(), out: string[] = [];
  tracks.forEach((tr) => tr.clips.forEach((c) => {
    const g = c.group && c.group.id;
    if (!g || seen.has(g) || used.has(g)) return;
    seen.add(g); out.push(g);
  }));
  return out;
}

/** What a form input holds, as the field's json types read it: empty removes the field (null), "true"/"false" is a boolean where one is allowed,
 *  a numeric text a number where numbers are allowed, else the text where strings are; anything else throws bad_value. */
export function fieldValue(types: string[], raw: string): unknown {
  const s = raw.trim();
  if (s === "") return null;
  if (types.includes("boolean") && (s === "true" || s === "false")) return s === "true";
  if (types.includes("number") && !Number.isNaN(Number(s))) return Number(s);
  if (types.includes("string")) return s;
  throw { code: "bad_value", message: `expected ${types.join(" or ")}, got ${JSON.stringify(s)}` };
}

const PLACES: Places<Clip> = { start, dur, src: (c) => num(c.in || 0) };
/** how many words past an end of a clip are offered back: a whole take, not the rest of a long file the clip was taken from */
const OFFER = 30;
/** seconds: a silent end of a file this short is not kept by a cut (ops-words.ts), so a restore takes it back with the word */
const END = 0.2;
/** For each word, the restore_range that brings it back: the word lies in a stretch cut out right before or right after clip c (joins.ts), or, where no
 *  piece goes on from that end of c, just past its head or tail (the clip then grows back to it). clips: the clips of c's track; length: the file's seconds. */
export function cutOut(clips: Clip[], c: Clip, { said, cutOf }: Pick<ReturnType<typeof readClip>, "said" | "cutOf">, length: number): (Op | null)[] {
  const before = clips.find((a) => a !== c && skipped(a, c, PLACES) !== null), after = joinAfter(clips, c, PLACES);
  const gaps = [[before, c], [c, after]].flatMap(([a, b]) => (a && b ? [{ a, from: num(b.in || 0) - skipped(a, b, PLACES)!, to: num(b.in || 0) }] : []));
  const mid = (w: { start: number; end: number }) => (w.start + w.end) / 2;
  const cin = num(c.in || 0), cout = cin + dur(c) * (Number(c.speed || 1) || 1);
  const head = headOf(clips, c, PLACES) === c ? said.flatMap((w, i) => (w.end <= cin + 1e-3 ? [i] : [])).slice(-OFFER) : [];
  const tail = run(clips, c, PLACES).length === 1 ? said.flatMap((w, i) => (w.start >= cout - 1e-3 ? [i] : [])).slice(0, OFFER) : [];
  const snap = (t: number) => +(t <= END ? 0 : t >= length - END ? length : t).toFixed(3);
  return said.map((w, i) => {
    const gap = gaps.find((g) => mid(w) > g.from && mid(w) < g.to);
    if (gap) return { op: "restore_range", id: gap.a.id };
    if (head.includes(i)) return { op: "restore_range", id: c.id, from: snap(Math.min(cutOf(i, i).from, w.start)) };
    if (tail.includes(i)) return { op: "restore_range", id: c.id, to: snap(Math.max(cutOf(i, i).to, w.end)) };
    return null;
  });
}

/** the words remove_fillers would cut from clip c and those it would hear but leave in (places in words): the op's own rule over the same stretch of the media */
export function fillerMarks(c: Clip, words: { text: string; start: number; end: number }[], speech: number[][]): { cut: number[]; left: number[] } {
  const cin = num(c.in || 0), sp = Number(c.speed || 1) || 1;
  const r = planFillerCuts(words, speech, cin, cin + dur(c) * sp);
  return { cut: r.removed.map((w) => w.index), left: r.left.map((w) => w.index) };
}
