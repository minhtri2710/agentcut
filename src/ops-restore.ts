// restore_range: put back the stretch a cut left out between two pieces (joins.ts), without undo, so later edits stay.
import { joinAfter, type Places, run, skipped } from "./joins.ts";
import { lengthRuled, retarget } from "./layout.ts";
import { type Clip, clipDur, clipEnd, clipStart, type Dict, EditError, findClip, iterClips, linkedAudio, parseTime, resolve, round6, type Timeline, type Track } from "./model.ts";
import { shiftKfs } from "./ops-edit.ts";
import type { OpHelpers } from "./ops.ts";

const AT: Places<Clip> = { start: clipStart, dur: clipDur, src: (c) => parseTime(c.in ?? 0) };
const speedOf = (c: Clip) => Number(c.speed ?? 1) || 1;
const EPS = 1e-4;

/** equal but for the microseconds that rounding each piece's times leaves */
function alike(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-5;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return a === b;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && alike((a as Dict)[k], (b as Dict)[k]));
}
/** what a cut gives each piece for itself: its place, and the ends of the whole clip (the head's fields stay on the left piece, the tail's on the right) */
const OWN = ["id", "in", "duration", "start", "offset", "transition", "enter", "fade_in", "exit", "fade_out"];
/** Are `l` and `r` still the two pieces one cut made of one clip, `shift` seconds of clip time apart? Then one clip holds both without losing an edit. */
function onePiece(l: Clip, r: Clip, shift: number): boolean {
  if (l.exit || l.fade_out || r.transition || r.enter || r.fade_in) return false;
  const a: Dict = structuredClone(l), b: Dict = structuredClone(r);
  shiftKfs(a as Clip, -shift);
  for (const k of [...OWN, ...(l.type === "audio" ? ["name"] : [])]) { delete a[k]; delete b[k]; } // a cut renames the sound's pieces after their pictures
  return alike(a, b);
}

/** Grow `l` over the `t` timeline seconds missing before `r`. When the two are one clip's pieces (and `join` allows: two sounds stay apart while their pictures do), `r` goes and what was pinned to it is pinned to `l`. */
function grow(tl: Timeline, tr: Track, l: Clip, r: Clip, t: number, join = true): boolean {
  const was = clipDur(l), pinned = [...iterClips(tl)].map(([, , , c]) => c);
  // a length that follows `r` would follow the whole clip instead: keep the two pieces then
  const ruled = pinned.some((c) => c.end_at === r.id || c.match_duration === r.id || (c.match_duration === true && c.attach_to === r.id));
  if (!join || ruled || !onePiece(l, r, was + t)) { l.duration = round6(was + t); return false; }
  l.duration = round6((parseTime(r.in ?? 0) + clipDur(r) * speedOf(r) - parseTime(l.in ?? 0)) / speedOf(l));
  for (const k of ["fade_out", "exit"]) if (r[k] !== undefined) l[k] = r[k];
  for (const c of pinned) {
    if (c.attach_to === r.id) c.offset = round6(parseTime(c.offset ?? 0) + was + t);
    retarget(c, (id) => (id === r.id ? l.id : undefined));
  }
  tr.clips.splice(tr.clips.indexOf(r), 1);
  return true;
}

export function registerRestoreOps(h: OpHelpers) {
  h.op("restore_range", "Put back the stretch a cut left out right after a clip (remove_range, remove_silence, remove_fillers or a hand cut), without undo: the clip must be followed, touching, by a later piece of the same file at the same speed. The clip grows over the stretch and the two become one again, unless a later edit set them apart; a video's detached audio follows.",
    { id: "clip id: the piece before the cut" }, (p, tl, a): Dict => {
      if (a.id === undefined || a.id === null || a.id === "") throw new EditError("missing 'id'", "missing_arg", "pass a clip id or a ref like 'main#1' (track#index, -1 = last)");
      const [tr, , l] = findClip(tl, h.resolveRef(tl, String(a.id)));
      if (l.type !== "video" && l.type !== "audio") throw new EditError("restore_range needs a video or audio clip", "bad_type");
      resolve(tl);
      const r = joinAfter(tr.clips, l, AT);
      if (!r) throw new EditError(`no stretch was cut out right after '${l.id}': no later piece of the same file, at the same speed, touches its end`, "not_a_join",
        "for the head or tail of a clip use trim_clip with a negative trim_start or trim_end (or update_clip in/duration); move_clip pieces together to close a hole; remove a transition into the next piece");
      const ruled = [l, r].find(lengthRuled);
      if (ruled) throw new EditError(`the length of '${ruled.id}' follows something else (until_end, end_at or match_duration), so it cannot take a stretch back`, "unsupported", `trim_clip id=${ruled.id} to give it a length of its own first`);
      const g = skipped(l, r, AT)!, t = g / speedOf(l);
      // the sound pieces of two pictures: the pictures were cut, so they are restored, and their sound with them
      if (l.type === "audio" && l.attach_to !== r.attach_to) {
        if (l.attach_to && r.attach_to) return h.call("restore_range", p, tl, { id: l.attach_to });
        throw new EditError(`'${l.id}' and '${r.id}' are not attached to the same picture`, "audio_misaligned", "attach or detach both, then restore");
      }

      // the detached sound of the two pictures: each layer that reaches the cut must meet there and leave out the same stretch
      const before = linkedAudio(tl, l), after = linkedAudio(tl, r), at = clipStart(r), sounds: [Track, Clip, Clip][] = [], paired = new Set<Clip>();
      for (const [atr, al] of before) for (const [other, ar] of after) {
        const ag = atr === other && !paired.has(al) && !paired.has(ar) ? skipped(al, ar, AT) : null;
        if (ag !== null && Math.abs(clipStart(ar) - at) <= EPS && Math.abs(ag / speedOf(al) - t) <= 1e-3) { sounds.push([atr, al, ar]); paired.add(al).add(ar); }
      }
      const loose = before.some(([, x]) => !paired.has(x) && clipEnd(x) > at - EPS) || after.some(([, x]) => !paired.has(x) && clipStart(x) < at + EPS);
      if (loose || (!sounds.length && (before.length || after.length))) throw new EditError(`the detached audio of '${l.id}' and '${r.id}' does not meet at the cut the way their pictures do`, "audio_misaligned",
        `line the sound up with the picture again (roll_edit, slip_clip), or attach_audio / remove_clip ${[...before, ...after].map(([, x]) => x.id).join(", ")}, then restore`);

      // on a track that keeps its own starts, the later pieces make room; checked before anything moves
      const moving = tr.magnetic ? [] : run(tr.clips, r, AT);
      const span = (c: Clip, from: number, to: number) => [clipStart(c) + from, clipStart(c) + clipDur(c) + to] as const;
      const meet = (x: readonly [number, number], y: readonly [number, number]) => Math.min(x[1], y[1]) - Math.max(x[0], y[0]) > EPS;
      if (!tr.magnetic) for (const o of tr.clips) {
        if (o === l || moving.includes(o) || o.attach_to === l.id || o.attach_to === r.id) continue;
        for (const [m, from] of [[l, 0], ...moving.map((c) => [c, t])] as [Clip, number][]) {
          if (meet(span(m, from, t), span(o, 0, 0)) && !meet(span(m, 0, 0), span(o, 0, 0)))
            throw new EditError(`restoring ${round6(t)} s would run '${m.id}' into '${o.id}' on track '${tr.id}'`, "restore_overlap", `move_clip id=${o.id} out of the way first`);
        }
      }

      const move = (c: Clip) => { if (c.attach_to) c.offset = round6(parseTime(c.offset ?? 0) + t); else c.start = round6(clipStart(c) + t); };
      for (const c of moving) move(c);
      const merged = grow(tl, tr, l, r, t);
      for (const [atr, al, ar] of sounds) grow(tl, atr, al, ar, t, merged);
      resolve(tl);
      return { id: l.id, restored_seconds: round6(t), merged };
    });
}
