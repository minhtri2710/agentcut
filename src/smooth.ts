// Smooth slow motion (clip.smooth_slow_motion): when it has work to do, and which stretch of the source its in-between frames are made
// for. Pure, so validate, the op, the job builder and the page agree. The frames are made by smooth-run.ts, run by prepare (vision.ts).
import { parseKfs, speedSampler } from "./anim.ts";
import { parseTime, type Dict } from "./parse.ts";

/** The most made frames per source frame (0.1x of a source at the video's own rate); a clip that would need more repeats some. */
export const SMOOTH_MAX_FACTOR = 10;
/** Source frames made on each side of the range the clip reads. */
const HANDLE = 2;
/** A rate this close to enough is enough: 29.97 fps footage in a 30 fps video needs no made frames. */
const NEAR = 1.005;

/** What a person or an agent is told where the choice is made. */
export const SMOOTH_WARNING = "good for camera moves and steady objects; look at hands, fast gestures and anything spinning in frames of the prepared clip before calling it done, and leave it off where they smear";

/** Why the setting cannot be used on the clip at all. */
export const SMOOTH_REFUSALS = {
  background: "background removal is on for this clip, and its matte has no in-between frames",
  loop: "the clip loops, and no frames can be made across the seam",
  alpha: "the source has transparency, which the made frames would lose",
} as const;
export type SmoothRefusal = keyof typeof SMOOTH_REFUSALS;
/** Why the setting changes nothing on the clip as it is now. */
export const SMOOTH_IDLE = {
  freeze: "the clip is frozen on one frame",
  not_slow: "the clip plays at normal or fast speed",
  enough_frames: "the source has enough frames of its own for this speed",
  unknown_rate: "the source's frame rate is unknown",
} as const;
export type SmoothIdle = keyof typeof SMOOTH_IDLE;

export function smoothRefusal(c: Dict, asset: Dict | undefined): SmoothRefusal | null {
  if (c.remove_background) return "background";
  if (c.loop === true) return "loop";
  return asset?.alpha ? "alpha" : null;
}

const minSpeed = (c: Dict) => (c.keyframes?.speed ? Math.min(...parseKfs(c.keyframes.speed).map((k) => Number(k[1]))) : Number(c.speed ?? 1));

export function smoothIdle(c: Dict, asset: Dict | undefined, fps: number): SmoothIdle | null {
  if (c.freeze) return "freeze";
  const speed = minSpeed(c);
  if (!(speed < 1)) return "not_slow";
  if (!(asset?.fps > 0)) return "unknown_rate";
  return fps / speed <= asset!.fps * NEAR ? "enough_frames" : null;
}

/** The stretch of the source to make frames for: `frames` source frames from the one at `from` (s from the container start), each followed by
 *  factor-1 made ones, so the file runs at factor x the source's rate and holds every source frame at its own time. */
export interface SmoothPlan { from: number; frames: number; factor: number }
/** `duration`: the clip's length on the timeline. Null when the setting has nothing to do (smoothIdle). */
export function smoothPlan(c: Dict, asset: Dict, duration: number, fps: number): SmoothPlan | null {
  if (smoothIdle(c, asset, fps)) return null;
  const rate = Number(asset.fps), start = Number(asset.video_start ?? 0);
  // reversed, the renderer reads back from the segment's end, duration x the scalar speed (render.ts media()), whatever a ramp adds up to
  const used = c.keyframes?.speed && !c.reverse ? speedSampler(c.keyframes.speed)(duration) : duration * (Number(c.speed ?? 1) || 1);
  const total = Math.max(1, Math.floor((Number(asset.video_duration ?? asset.duration) - start) * rate + 0.01));
  const at = parseTime(c.in ?? 0) - start, within = (k: number, low: number) => Math.min(total - 1, Math.max(low, k));
  const first = within(Math.floor(at * rate + 1e-6) - HANDLE, 0), last = within(Math.ceil((at + used) * rate - 1e-6) + HANDLE, first);
  const factor = Math.min(SMOOTH_MAX_FACTOR, Math.max(2, Math.ceil(fps / minSpeed(c) / rate - 0.01)));
  return { from: +(start + first / rate).toFixed(6), frames: last - first + 1, factor };
}

/** A rough CPU time (measured on an Apple M2, 5 s shots at 1080x1920 and 4K) and file size (detailed footage) for making `frames` pictures of w x h, shown before it starts. */
export const smoothEstimate = (w: number, h: number, frames: number) =>
  ({ seconds: Math.max(1, Math.round(7e-8 * w * h * frames)), mb: Math.max(0.1, +((0.07 * w * h * frames) / 1e6).toFixed(1)) });
