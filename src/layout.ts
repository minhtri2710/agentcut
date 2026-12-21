// Timeline layout resolution: magnetic tracks, connected clips (attach_to), computed lengths (match_duration, until_end, end_at),
// free-track draw order, and played-cut mapping for transcription.
import { drawn } from "./clip-types.ts";
import { playsFrom, pairOps, TRANSITION_SECONDS, transitionSpan } from "./pair.ts";
import { playsForward } from "./playback.ts";
import { type Anim, EditError, normAnim, parseTime } from "./parse.ts";
import { allClips, type Clip, clone, detachedFrom, fieldsFor, iterClips, linkedAudio, subTimeline, type Timeline, type Track } from "./schema.ts";

export const clipStart = (c: Clip) => parseTime(c.start ?? 0);
export const clipDur = (c: Clip) => parseTime(c.duration ?? 0);
export const clipEnd = (c: Clip) => clipStart(c) + clipDur(c);
/** The clips whose beats the cut follows: audio or video clips on music-role tracks that are heard (a muted track or a disabled clip is not). */
export const musicClips = (tl: Timeline): Clip[] => tl.tracks.filter((t) => t.role === "music" && !t.muted).flatMap((t) => t.clips).filter((c) => c.enabled !== false && !!tl.assets[c.asset] && (c.type === "audio" || c.type === "video"));
/** Where a music clip's source beats (seconds in its file) fall on the timeline: through its start, in-point and speed, only those it plays. */
export function beatsOnTimeline(c: Clip, source: number[]): number[] {
  const cin = parseTime(c.in ?? 0), sp = Number(c.speed ?? 1) || 1, s = clipStart(c), e = clipEnd(c);
  return source.map((x) => s + (x - cin) / sp).filter((t) => t >= s - 1e-6 && t <= e + 1e-6);
}
export const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
/** The transition into `c`, its length defaulted (TRANSITION_SECONDS), or null. */
export const transitionOf = (c: Clip | undefined): Anim | null => (c ? normAnim(c.transition, TRANSITION_SECONDS) : null);

/** How the clips of a resolved timeline play the sound of one asset: `cut` lists [in, out, start, speed] (ms), ordered by start; `unmapped` names non-linear clips. */
export function playedCut(tl: Timeline, asset: string): { cut: number[][]; unmapped: string[] } {
  const cut: number[][] = [], unmapped: string[] = [], ms = (x: number) => +x.toFixed(3);
  for (const [, , , c] of iterClips(tl)) {
    if (c.enabled === false) continue;
    if (c.type === "compound") { if ([...allClips(c.tracks ?? [])].some((x) => (x.type === "video" || x.type === "audio") && x.asset === asset)) unmapped.push(c.id); continue; }
    if ((c.type !== "video" && c.type !== "audio") || c.asset !== asset || linkedAudio(tl, c).length) continue;
    if (!playsForward(c)) { unmapped.push(c.id); continue; }
    const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0);
    cut.push([ms(cin), ms(cin + clipDur(c) * speed), ms(clipStart(c)), speed]);
  }
  cut.sort((a, b) => a[2] - b[2] || a[0] - b[0]);
  const merged: number[][] = [];
  for (const r of cut) {
    const l = merged[merged.length - 1];
    if (l && l[3] === r[3] && Math.abs(r[0] - l[1]) < 1.5e-3 && Math.abs(r[2] - (l[2] + (l[1] - l[0]) / l[3])) < 1.5e-3) l[1] = r[1]; else merged.push([...r]);
  }
  return { cut: merged, unmapped };
}

/** Words in source seconds as the segments of `cut` play them. */
export function wordsOnTimeline<W extends { start: number; end: number }>(words: W[], cut: number[][]): W[] {
  const ms = (x: number) => +x.toFixed(3);
  return cut.flatMap(([cin, out, start, speed]) => words.filter((w) => { const m = (w.start + w.end) / 2; return m >= cin && m < out; })
    .map((w) => ({ ...w, start: ms(start + (Math.max(w.start, cin) - cin) / speed), end: ms(start + (Math.min(w.end, out) - cin) / speed) }))).sort((a, b) => a.start - b.start);
}

/** Whether a stored cut (any JSON) equals the one played now, within a millisecond. */
export const sameCut = (stored: unknown, now: number[][]) =>
  Array.isArray(stored) && stored.length === now.length && stored.every((r, i) => Array.isArray(r) && r.length === 4 && r.every((x, j) => Math.abs(x - now[i][j]) < 1.5e-3));

export function resolve(tl: Timeline): Timeline {
  for (const [, , , c] of iterClips(tl)) if (c.type === "compound" && Array.isArray(c.tracks)) resolve(subTimeline(tl, c));
  layout(tl);
  const { len, pos } = movesWithUntilEnd(tl);
  const top = new Map(tl.tracks.flatMap((tr) => tr.clips).map((c) => [c.id, c]));
  const followsEndAt = (c: Clip) => { for (let x = top.get(lengthTarget(c)!), seen = new Set<Clip>(); x && !seen.has(x); x = top.get(lengthTarget(x)!)) { if (x.end_at !== undefined) return true; seen.add(x); } return false; };
  let end = 0, any = false;
  for (const [, , , c] of iterClips(tl)) {
    if (c.until_end) any = true;
    else if (c.enabled === false || pos.has(c)) continue;
    else if (c.end_at !== undefined) { const t = top.get(c.end_at); end = Math.max(end, clipStart(c) + 0.1, t && t !== c && !pos.has(t) ? clipStart(t) : 0); }
    else end = Math.max(end, len.has(c) || followsEndAt(c) ? clipStart(c) + 0.1 : clipEnd(c));
  }
  if (any) {
    const sounds = [...stretchedSounds(tl)].map(([a, v]) => [v, a, clipDur(a) - clipDur(v)] as const);
    resolveMagnetic(tl, end);
    resolveAttached(tl);
    for (const tr of tl.tracks) if (!tr.magnetic) for (const c of tr.clips) if (c.until_end) c.duration = round6(Math.max(0.1, end - clipStart(c)));
    for (const [v, a, lead] of sounds) a.duration = round6(Math.max(0.1, clipDur(v) + lead));
    resolveLengths(tl);
  }
  let endAt = false;
  for (const tr of tl.tracks) if (!tr.magnetic) for (const c of tr.clips) {
    const t = c.end_at === undefined ? undefined : top.get(c.end_at);
    if (t && t !== c) { c.duration = round6(Math.max(0.1, clipStart(t) - clipStart(c))); endAt = true; }
  }
  if (endAt) resolveLengths(tl);
  return tl;
}

function layout(tl: Timeline) {
  resolveLengths(tl);
  resolveMagnetic(tl);
  resolveAttached(tl);
}

function settleChains(tl: Timeline, dependsOn: (c: Clip) => string | undefined, settle: (c: Clip, t: Clip) => void) {
  const byId = new Map<string, Clip>(), done = new Set<Clip>();
  for (const [, , , c] of iterClips(tl)) byId.set(c.id, c);
  const visit = (c: Clip) => {
    if (done.has(c)) return;
    done.add(c);
    const id = dependsOn(c), t = id === undefined ? undefined : byId.get(id);
    if (!t || t === c) return;
    visit(t);
    settle(c, t);
  };
  for (const [, , , c] of iterClips(tl)) visit(c);
}

/** The clips that play a clip's own sound, on one level of tracks (a compound's tracks are a level of their own): the clip, and the audio detached from it
 *  (detachedFrom), which carries the sound of a video muted by detach_audio. What a transition into or out of the clip fades (audio.ts crossfades). */
export function soundOf(tracks: Track[]): (c: Clip) => Clip[] {
  const pieces = new Map<string, Clip[]>();
  for (const t of tracks) for (const x of t.clips) if (x.type === "audio" && x.attach_to) pieces.set(x.attach_to, [...(pieces.get(x.attach_to) ?? []), x]);
  return (c) => [c, ...(pieces.get(c.id) ?? []).filter((x) => detachedFrom(x, c))];
}

/** The detached sounds that stretch with an until_end picture, keeping their length difference (a J/L-cut lead), each mapped to its picture:
 *  the one forward piece, with no length rule of its own, of a forward until_end video. resolve computes their length, as it does a length rule's. */
export function stretchedSounds(tl: Timeline): Map<Clip, Clip> {
  const out = new Map<Clip, Clip>();
  for (const [, , , v] of iterClips(tl)) {
    if (v.type !== "video" || !v.until_end || v.reverse) continue;
    const pieces = linkedAudio(tl, v), a = pieces.length === 1 ? pieces[0][1] : undefined;
    if (a && !a.reverse && !lengthRuled(a)) out.set(a, v);
  }
  return out;
}

function movesWithUntilEnd(tl: Timeline): { len: Set<Clip>; pos: Set<Clip> } {
  const byId = new Map<string, Clip>(), len = new Set<Clip>(), pos = new Set<Clip>();
  for (const [, , , c] of iterClips(tl)) { byId.set(c.id, c); if (c.until_end) len.add(c); }
  for (const a of stretchedSounds(tl).keys()) len.add(a);
  for (let grew = true; grew;) {
    grew = false;
    const add = (set: Set<Clip>, c: Clip) => { if (!set.has(c)) { set.add(c); grew = true; } };
    for (const tr of tl.tracks) tr.clips.forEach((c, i) => {
      const prev = tr.clips[i - 1], target = byId.get(lengthTarget(c)!), at = byId.get(c.attach_to!);
      if (target && len.has(target)) add(len, c);
      if (at && pos.has(at)) add(pos, c);
      if (tr.magnetic && prev && (len.has(prev) || pos.has(prev))) add(pos, c);
    });
  }
  return { len, pos };
}

export const lengthTarget = (c: Clip) => (typeof c.match_duration === "string" ? c.match_duration : c.match_duration === true ? c.attach_to : undefined);

function resolveLengths(tl: Timeline) {
  settleChains(tl, lengthTarget, (c, t) => {
    const off = typeof c.match_duration === "string" ? 0 : parseTime(c.offset ?? 0);
    c.duration = round6(Math.max(0.1, clipDur(t) - off - parseTime(c.end_offset ?? 0)));
  });
}

export const computedDuration = (c: Clip) => typeof c.match_duration === "string" || (c.match_duration === true && !!c.attach_to);
export const hasSourceTime = (c: Clip) => "in" in fieldsFor(c.type);

export function ownDuration(c: Clip) {
  if (typeof c.match_duration === "string") throw new EditError(`'${c.id}' has a computed duration`, "computed_duration", `its length follows '${c.match_duration}': change end_offset, or update_clip id=${c.id} match_duration=null first`);
  if (c.match_duration === true && c.attach_to) throw new EditError(`'${c.id}' has a computed duration`, "computed_duration", `its length follows its attach_to target '${c.attach_to}': change offset or end_offset, or update_clip id=${c.id} match_duration=null first`);
  dropLengthRules(c, false);
}

/** The clip fields that name another clip by id, and what the field does: "place" puts the clip where its target is (it goes with its target,
 *  or is cut loose); "length" sets its length (a clip whose target goes keeps its last length). match_duration names a clip only as a string: true
 *  follows attach_to. Every rewrite of clip ids and every dangling-id check reads this table. */
export const CLIP_REFS = { attach_to: "place", match_duration: "length", end_at: "length" } as const;
export type ClipRef = keyof typeof CLIP_REFS;
export const REF_FIELDS = Object.keys(CLIP_REFS) as ClipRef[];
const LENGTH_REFS = REF_FIELDS.filter((k) => CLIP_REFS[k] === "length");
/** A length rule other than the clip's own duration: until_end, or a set length reference (match_duration true follows attach_to). */
export const lengthRuled = (c: Clip) => !!c.until_end || LENGTH_REFS.some((k) => c[k] !== undefined && c[k] !== false);
/** Placed by another clip (attached), so its stored start is not its own. */
export const placeRuled = (c: Clip) => REF_FIELDS.some((k) => CLIP_REFS[k] === "place" && !!c[k]);
/** Drop every length rule but a computed match_duration (`computed`: drop that too, with its end_offset); the resolved length stays as a plain duration. */
export function dropLengthRules(c: Clip, computed: boolean) {
  if (computed) delete c.end_offset;
  for (const k of LENGTH_REFS) if (k !== "match_duration" || computed) delete c[k];
  delete c.until_end;
}
/** The id field `k` of `c` names, if any. */
export const refOf = (c: Clip, k: ClipRef): string | undefined => (typeof c[k] === "string" ? c[k] : undefined);
/** Point every reference to a clip that `to` renames at its new id. */
export function retarget(c: Clip, to: (id: string) => string | undefined) {
  for (const k of REF_FIELDS) { const id = refOf(c, k), n = id === undefined ? undefined : to(id); if (n !== undefined) c[k] = n; }
}

export function unfollow(clips: Iterable<Clip>, gone: (id: string) => boolean): string[] {
  const out: string[] = [];
  for (const c of clips) for (const k of REF_FIELDS) {
    const id = refOf(c, k);
    if (CLIP_REFS[k] !== "length" || id === undefined || !gone(id)) continue;
    delete c[k];
    if (k === "match_duration") delete c.end_offset;
    out.push(c.id);
  }
  return out;
}

/** pair.ts with resolved clip times */
export const PAIR = pairOps<Clip>(clipStart, clipDur);

/** Draw order and actual transition edges of a resolved track. Resources belong to the consumer. */
export function* visualPlan(tr: Track, skipText = false) {
  if (tr.hidden || tr.kind === "audio") return;
  const at = skipText ? { ...PAIR, drawn: (c: Clip) => drawn(c, true) } : PAIR;
  for (const [i, clip] of tr.clips.entries()) {
    if (!at.drawn(clip)) continue;
    const prev = clip.transition ? playsFrom(tr, i, at) : null;
    yield { clip, start: clipStart(clip), duration: clipDur(clip), prev: prev && at.drawn(prev) ? prev : null } as const;
  }
}

export function reposition(tr: Track, c: Clip) {
  if (tr.magnetic) return;
  const i = tr.clips.indexOf(c), s = clipStart(c), prev = tr.clips[i - 1], next = tr.clips[i + 1];
  if ((!prev || clipStart(prev) <= s) && (!next || s <= clipStart(next))) return;
  tr.clips.splice(i, 1);
  const j = tr.clips.findIndex((x, at) => clipStart(x) > s || (clipStart(x) === s && at >= i));
  tr.clips.splice(j < 0 ? tr.clips.length : j, 0, c);
}

function resolveAttached(tl: Timeline) {
  settleChains(tl, (c) => c.attach_to, (c, t) => { c.start = round6(Math.max(0, clipStart(t) + parseTime(c.offset ?? 0))); });
}

function resolveMagnetic(tl: Timeline, end?: number) {
  for (const tr of tl.tracks) {
    if (!tr.magnetic) continue;
    let t = 0;
    tr.clips.forEach((c, i) => {
      const spec = i > 0 ? transitionOf(c) : null;
      const over = spec ? transitionSpan(spec.duration, c.until_end ? Infinity : clipDur(c), clipDur(tr.clips[i - 1])) : 0; // until_end: its length follows the overlap
      const start = Math.max(0, t - over);
      c.start = round6(start);
      if (end !== undefined && c.until_end) c.duration = round6(Math.max(0.1, end - c.start, over));
      t = start + clipDur(c);
    });
  }
}

export function totalDuration(tl: Timeline): number {
  if (tl.settings?.duration) return parseTime(tl.settings.duration);
  let end = 0;
  for (const [, , , c] of iterClips(tl)) if (c.enabled !== false) end = Math.max(end, clipEnd(c));
  return round6(end);
}

/** A timeline with no duration has no frame to show. */
export const emptyTimeline = (what: string) => new EditError(`the timeline is empty: ${what}`, "empty", "add clips first");

/** A time outside a timeline that has a duration, as the error every frame request gives: the hint names the last frame that exists. */
export const outsideTimeline = (tl: Timeline, T: number, message: string, name: string) => new EditError(message, "bad_value",
  `a frame is one point in time: use 0 <= ${name} < ${+T.toFixed(3)} (the duration); the last frame starts at ${+Math.max(0, T - 1 / tl.settings.fps).toFixed(3)}`);

/** The time of a single frame (a preview, scopes or a still): 0 <= t < duration. `name` is the argument the caller gave it as; `T`: the duration, when the caller knows it for this timeline. */
export function frameTime(tl: Timeline, t: number | string, name: string, T = totalDuration(resolve(clone(tl)))) {
  const tt = parseTime(t);
  if (!(T > 0)) throw emptyTimeline("there is no frame to show");
  if (!(tt >= 0 && tt < T)) throw outsideTimeline(tl, T, `${name} ${tt}s is outside the timeline`, name);
  return tt;
}
