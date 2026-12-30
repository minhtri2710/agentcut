// Where two pieces of one file meet with part of the file missing between them: what remove_range, remove_silence, remove_fillers and a cut made by
// hand leave. Read from the timeline, so nothing is stored that could go stale. A leaf module (it reads only playback.ts): audio.ts, export.ts,
// ops-restore.ts and the page share it.
import { playsForward } from "./playback.ts";

/** The render's fade out and fade in at a join, seconds each: enough that a hard step does not click, too short to be heard as a fade. */
export const JOIN_FADE = 0.005;
/** timeline seconds: nearer than this, two clips touch */
const TOUCH = 1e-4;

type Piece = { [k: string]: any };
/** how the caller reads a clip's place: its start and length on the timeline, and its in-point (media seconds) */
export interface Places<C> { start: (c: C) => number; dur: (c: C) => number; src: (c: C) => number }

const speedOf = (c: Piece) => Number(c.speed ?? 1) || 1;
const isPiece = (c: Piece) => (c.type === "video" || c.type === "audio") && !!c.asset && playsForward(c);
/** one file played on: the same kind of clip of the same asset at the same speed, `b` starting where `a` ends on the timeline */
const follows = <C extends Piece>(a: C, b: C, at: Places<C>) => a !== b && isPiece(a) && isPiece(b) && a.type === b.type && a.asset === b.asset
  && speedOf(a) === speedOf(b) && Math.abs(at.start(a) + at.dur(a) - at.start(b)) <= TOUCH;
/** the media seconds between where `a` stops reading the file and where `b` starts */
const gap = <C extends Piece>(a: C, b: C, at: Places<C>) => at.src(b) - at.src(a) - at.dur(a) * speedOf(a);

/** The media seconds left out where `a` meets `b`, or null when they make no such join (a transition into `b` blends them instead; a split skips nothing). */
export function skipped<C extends Piece>(a: C, b: C, at: Places<C>): number | null {
  if (b.transition || !follows(a, b, at)) return null;
  const g = gap(a, b, at);
  return g > TOUCH ? g : null;
}

/** The piece among `clips` that `a` joins, if any. */
export const joinAfter = <C extends Piece>(clips: C[], a: C, at: Places<C>): C | undefined => clips.find((b) => skipped(a, b, at) !== null);

/** The first of the pieces that go on into `c`: `c` itself when none does. */
export function headOf<C extends Piece>(clips: C[], c: C, at: Places<C>): C {
  const seen = [c];
  for (let a: C | undefined = c; a;) {
    const b: C = a;
    a = clips.find((x) => !seen.includes(x) && follows(x, b, at) && gap(x, b, at) >= -TOUCH);
    if (a) seen.push(a);
  }
  return seen[seen.length - 1];
}

/** `first` and the pieces that go on from it, each touching the one before and reading the file from there on (joins and plain splits). */
export function run<C extends Piece>(clips: C[], first: C, at: Places<C>): C[] {
  const out = [first];
  for (let c: C | undefined = first; c;) {
    const a: C = c;
    c = clips.find((b) => !out.includes(b) && follows(a, b, at) && gap(a, b, at) >= -TOUCH);
    if (c) out.push(c);
  }
  return out;
}
