// What a cut takes out of a run of pieces (joins.ts) and restore_range puts back: the later pieces close up after a cut and make room again for a restore,
// without undo, so later edits stay.
import { joinAfter, type Places, run, skipped } from "./joins.ts";
import { lengthRuled, retarget } from "./layout.ts";
import { type Clip, clipDur, clipEnd, clipStart, detachedFrom, type Dict, EditError, findClip, iterClips, linkedAudio, parseTime, resolve, round6, sourceLen, type Timeline, type Track } from "./model.ts";
import { playsForward } from "./playback.ts";
import { shiftKfs } from "./ops-edit.ts";
import type { OpHelpers } from "./ops.ts";

const AT: Places<Clip> = { start: clipStart, dur: clipDur, src: (c) => parseTime(c.in ?? 0) };
const speedOf = (c: Clip) => Number(c.speed ?? 1) || 1;
const EPS = 1e-4;

/**
 * The pieces that go on from `c` on its track, which move with its end. The run stops before the detached sound of another picture than the one `c` is pinned to:
 * that sound stays where its picture is.
 */
export function piecesAfter(tl: Timeline, tr: Track, c: Clip): Clip[] {
  const out = run(tr.clips, c, AT).slice(1);
  const other = out.findIndex((x) => x.attach_to && x.attach_to !== c.attach_to && detachedFrom(x, findClip(tl, x.attach_to)[2]));
  return other < 0 ? out : out.slice(0, other);
}

/**
 * Move `pieces` of one free track, and all that is pinned to them on any track, `d` seconds. Each must end up exactly `d` away, a piece at its own length, and
 * none over a clip of its track that it was not over before, else the whole call is refused. `cut`: the clips the calling cut itself made. Resolves `tl`.
 */
export function shiftPieces(tl: Timeline, pieces: Clip[], d: number, what: "cut" | "restore", cut: (o: Clip) => boolean = () => false) {
  if (!pieces.length || Math.abs(d) <= EPS) return;
  const all = [...iterClips(tl)].map(([tr, , , c]) => [tr, c] as const), byId = new Map(all.map(([, c]) => [c.id, c]));
  const moving = new Set(pieces), pinned = (c: Clip) => !!c.attach_to && moving.has(byId.get(c.attach_to)!);
  for (let size = 0; size < moving.size;) {
    size = moving.size;
    for (const [, c] of all) if (pinned(c)) moving.add(c);
  }
  const before = new Map(all.map(([, c]) => [c, [clipStart(c), clipEnd(c)] as const]));
  for (const c of pieces) {
    if (pinned(c)) continue; // it goes where its target goes
    if (c.attach_to) c.offset = round6(parseTime(c.offset ?? 0) + d);
    else c.start = round6(clipStart(c) + d);
  }
  resolve(tl);
  const meet = (a: readonly [number, number], b: readonly [number, number]) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > EPS;
  for (const [tr, m] of all) {
    if (!moving.has(m)) continue;
    const was = before.get(m)!;
    if (Math.abs(clipStart(m) - was[0] - d) > EPS || (pieces.includes(m) && Math.abs(clipDur(m) - (was[1] - was[0])) > EPS))
      throw new EditError(`'${m.id}' cannot move ${round6(d)} s with the pieces: it would start before 0, or its place or length follows something else`, "cannot_move",
        `give '${m.id}' a place and a length of its own first (update_clip offset, at or duration)`);
    const o = all.find(([other, x]) => other === tr && !moving.has(x) && !cut(x) && meet([clipStart(m), clipEnd(m)], [clipStart(x), clipEnd(x)]) && !meet(was, before.get(x)!))?.[1];
    if (o) throw new EditError(`moving '${m.id}' ${round6(d)} s would run it into '${o.id}' on track '${tr.id}'`, `${what}_overlap`, `move_clip id=${o.id} out of the way first`);
  }
}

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
  /** Room for `t` more seconds of `l` on a track that keeps its own starts: `moving`, the pieces after it, move right. */
  const makeRoom = (tl: Timeline, tr: Track, l: Clip, moving: Clip[], also: Clip | null, t: number) => {
    const end = clipEnd(l);
    const o = tr.clips.find((x) => x !== l && !moving.includes(x) && x.attach_to !== l.id && (!also || x.attach_to !== also.id) && clipStart(x) > end - EPS && clipStart(x) < end + t - EPS);
    if (o) throw new EditError(`restoring ${round6(t)} s would run '${l.id}' into '${o.id}' on track '${tr.id}'`, "restore_overlap", `move_clip id=${o.id} out of the way first`);
    shiftPieces(tl, moving, t, "restore");
  };
  const ruledRefusal = (c: Clip) => new EditError(`the length of '${c.id}' follows something else (until_end, end_at or match_duration), so it cannot take a stretch back`, "unsupported", `trim_clip id=${c.id} to give it a length of its own first`);

  /** `from` / `to`: the clip's own head or tail grows back to that time of its file, where no later piece is there to close a hole with (a cut at an end of a clip). */
  function regrow(tl: Timeline, tr: Track, c: Clip, head: boolean, at: unknown): Dict {
    const name = head ? "from" : "to", speed = speedOf(c), cin = parseTime(c.in ?? 0), out = cin + clipDur(c) * speed, want = parseTime(at as string);
    // what the piece that goes on into it, or from it, plays is not grown over; another use of the file beside it is no such piece
    const near = head ? tr.clips.find((x) => x !== c && run(tr.clips, x, AT)[1] === c) : run(tr.clips, c, AT)[1];
    const limit = head ? (near ? Math.min(cin, parseTime(near.in ?? 0) + clipDur(near) * speedOf(near)) : 0) : (near ? parseTime(near.in ?? 0) : sourceLen(tl.assets[c.asset], c.type));
    if (head ? !(want < cin - EPS && want >= limit - EPS) : !(want > out + EPS && want <= limit + 1e-3))
      throw new EditError(`'${c.id}' plays ${round6(cin)} to ${round6(out)} s of its file: '${name}' ${round6(want)} is not a time ${head ? "before" : "after"} that which the clip can grow to`, "bad_value",
        head ? `from ${round6(limit)} up to ${round6(cin)}` : `to above ${round6(out)}, up to ${round6(limit)}`);
    const t = (head ? cin - want : want - out) / speed;
    if (lengthRuled(c)) throw ruledRefusal(c);
    const sounds = linkedAudio(tl, c);
    const meets = sounds.filter(([, x]) => Math.abs(head ? clipStart(x) - clipStart(c) : clipEnd(x) - clipEnd(c)) <= EPS && speedOf(x) === speed && !lengthRuled(x) && (!head || parseTime(x.in ?? 0) - t * speed >= -EPS));
    if (sounds.length && !meets.length) throw new EditError(`the detached audio of '${c.id}' does not ${head ? "start" : "end"} where the picture does`, "audio_misaligned", `attach_audio or remove_clip id=${sounds[0][1].id}, then restore; undo also takes the cut back`);
    if (!tr.magnetic) makeRoom(tl, tr, c, piecesAfter(tl, tr, c), null, t);
    for (const x of [c, ...meets.map(([, x]) => x)]) {
      if (head) { x.in = round6(Math.max(0, parseTime(x.in ?? 0) - t * speed)); shiftKfs(x, t); }
      x.duration = round6(clipDur(x) + t);
    }
    resolve(tl);
    return { id: c.id, restored_seconds: round6(t), merged: false };
  }

  h.op("restore_range", "Put back the stretch a cut left out right after a clip (remove_range, remove_silence, remove_fillers, cut_words or a hand cut), without undo: the clip must be followed, touching, by a later piece of the same file at the same speed. For a stretch cut from an end of a clip give from (its head grows back to that second of the file) or to (its tail). The clip grows over the stretch and the two become one again, unless a later edit set them apart; a video's detached audio follows. On a free track the later pieces of the run move right to make room, with what is pinned to them (refused: cannot_move, restore_overlap).",
    { id: "clip id: the piece before the cut, or the piece whose own head or tail grows back", from: "s of the file, before the clip's in: the head grows back to it", to: "s of the file, after what the clip plays: the tail grows back to it" }, (p, tl, a): Dict => {
      if (a.id === undefined || a.id === null || a.id === "") throw new EditError("missing 'id'", "missing_arg", "pass a clip id or a ref like 'main#1' (track#index, -1 = last)");
      const [tr, , l] = findClip(tl, h.resolveRef(tl, String(a.id)));
      if (l.type !== "video" && l.type !== "audio") throw new EditError("restore_range needs a video or audio clip", "bad_type");
      resolve(tl);
      if (a.from !== undefined && a.to !== undefined) throw new EditError("restore_range takes from or to, not both", "bad_value", "one call for the head, another for the tail");
      if (a.from !== undefined || a.to !== undefined) {
        if (!playsForward(l)) throw new EditError(`restore_range cannot grow '${l.id}': it does not play forward at one speed`, "unsupported", "update_clip to remove reverse, freeze, loop or the speed ramp first");
        return regrow(tl, tr, l, a.from !== undefined, a.from ?? a.to);
      }
      const r = joinAfter(tr.clips, l, AT);
      if (!r) throw new EditError(`no stretch was cut out right after '${l.id}': no later piece of the same file, at the same speed, touches its end`, "not_a_join",
        "for the head or tail of a clip give restore_range from= or to= (seconds of the file); move_clip pieces together to close a hole; remove a transition into the next piece");
      const ruled = [l, r].find(lengthRuled);
      if (ruled) throw ruledRefusal(ruled);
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

      // on a track that keeps its own starts, the piece before the cut needs room, and the later pieces make it
      if (!tr.magnetic) {
        makeRoom(tl, tr, l, [r, ...piecesAfter(tl, tr, r)], r, t);
      }
      const merged = grow(tl, tr, l, r, t);
      for (const [atr, al, ar] of sounds) grow(tl, atr, al, ar, t, merged);
      resolve(tl);
      return { id: l.id, restored_seconds: round6(t), merged };
    });
}
