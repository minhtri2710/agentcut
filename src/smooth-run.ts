// Makes a smooth slow motion file (smooth.ts plans it, vision.ts names and caches it): the planned source frames on an even grid from 0,
// converted to 8-bit BT.709 first when the source is HDR (minterpolate would cut 10-bit to 8 without saying so), then FFmpeg's minterpolate
// with its default settings: motion compensated, and its scene-change detection repeats a frame at a cut instead of mixing two shots.
import { totalmem } from "node:os";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { filterPath, inputSeek } from "./media.ts";
import { usesLut } from "./color.ts";
import { holdLut, lutFile } from "./hdr-lut.ts";
import { releaseFile } from "./holds.ts";
import { conversionChain, EditError } from "./model.ts";
import { run, spawnChild, stopOnAbort } from "./proc.ts";

/** Everything about the made file that is not the source's bytes; part of its cache name, with the FFmpeg that makes it. */
export interface SmoothJob {
  path: string; from: number; frames: number; factor: number;
  /** the source's frame rate, as a fraction */
  rate: [number, number];
  container_start: number; pre: number; video_start: number;
  pix_fmt: "yuv420p" | "yuv444p";
  /** the matrix the source is read with (media.ts FrameSource), tagged before any conversion */
  matrix?: string;
  /** an HDR source's conversion to BT.709 (color.ts conversionFor) */
  convert?: string;
  /** an RGB source: converted to YUV with the BT.709 matrix */
  rgb?: boolean;
}
/** x264 as the proxies are made (proxy.ts), with no B-frames: nothing is held back, so a read needs no allowance for it. */
export const SMOOTH_ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-bf", "0"];

/** What the FFmpeg process making the frames was measured to hold, per pixel of the picture: 1.0 GB at 1080x1920, 3.9 GB at 4K. */
const BYTES_PER_PIXEL = 500;
/** The source sizes the frames can be made for on this machine. */
export function requireMakeable(w: number, h: number) {
  if (w % 2 || h % 2) throw new EditError(`smooth slow motion needs an even picture size, and the source is ${w}x${h}`, "unsupported", "scale or crop it to even numbers with ffmpeg and relink_asset");
  const need = BYTES_PER_PIXEL * w * h, have = totalmem();
  if (need > have * 0.6)
    throw new EditError(`smooth slow motion of a ${w}x${h} source needs about ${(need / 1e9).toFixed(1)} GB of memory, and this machine has ${(have / 1e9).toFixed(1)} GB`, "unsupported",
      "scale the source down first (for example ffmpeg -i in.mov -vf scale=1920:-2 out.mp4) and relink_asset, or turn smooth_slow_motion off");
}

/** The source's frames must lie on the even grid the slot math names: one per slot, within a quarter of a slot. */
async function requireEvenFrames(j: SmoothJob, signal?: AbortSignal) {
  const fps = j.rate[0] / j.rate[1], begin = j.container_start + j.from, end = begin + (j.frames - 1) / fps;
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "V:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0",
    "-read_intervals", `${Math.max(0, begin - 1).toFixed(6)}%${(end + 1).toFixed(6)}`, ...inp(j.path)], { signal, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new EditError(`cannot read the frame times of ${j.path}: ${r.stderr.slice(0, 300)}`, "decode_failed");
  const slots = r.stdout.split("\n").map((l) => (Number.parseFloat(l) - begin) * fps).filter((k) => k > -0.5 && k < j.frames - 0.5).sort((a, b) => a - b);
  // the file may end up to two frames short of its recorded length: the last frame holds there, as a playing clip holds it
  if (slots.length < j.frames - 2 || slots.some((k, i) => Math.abs(k - i) > 0.25))
    throw new EditError(`smooth slow motion needs evenly spaced frames, and ${j.path} has a variable frame rate or missing frames between ${begin.toFixed(2)} and ${end.toFixed(2)} s`, "unsupported",
      `convert it to a constant rate (ffmpeg -i in.mp4 -vf fps=${Math.round(fps)} -c:v libx264 -crf 16 out.mp4) and relink_asset, or turn smooth_slow_motion off`);
}

function args(j: SmoothJob, out: string): string[] {
  const [num, den] = j.rate, made = num * j.factor, total = j.frames * j.factor;
  const seek = inputSeek(j.from, j.pre, j.video_start);
  const vf = ["settb=1/1000000", `setpts=PTS+(${(-j.from - j.container_start).toFixed(6)})/TB`,
    ...(j.matrix ? [`setparams=colorspace=${j.matrix}`] : []),
    `fps=${num}/${den}:start_time=0`, `trim=end_frame=${j.frames}`,
    ...(j.convert ? [...conversionChain(j.convert, usesLut(j.convert) ? filterPath(lutFile(j.convert)) : undefined), "scale=out_color_matrix=bt709:out_range=tv", "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv"] : []),
    ...(j.rgb ? ["scale=out_color_matrix=bt709:out_range=tv", "setparams=colorspace=bt709"] : []),
    `format=${j.pix_fmt}`,
    // minterpolate stops short of its last input frame: the last frame is repeated behind it and the output cut at the planned count
    "tpad=stop_mode=clone:stop=-1", `minterpolate=fps=${made}/${den}`, `trim=end_frame=${total}`, `settb=${den}/${made}`, "setpts=N"];
  return ["-v", "error", "-nostdin", "-copyts", ...(seek === null ? [] : ["-ss", seek.toFixed(6)]), ...inp(j.path), ...VIDEO_MAP, "-an", "-sn", "-dn",
    "-vf", vf.join(","), ...SMOOTH_ENCODE, "-g", String(Math.ceil(made / den)),
    ...(j.convert ? ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"] : []),
    "-fps_mode", "passthrough", "-progress", "pipe:1", "-nostats", "-f", "mp4", out];
}

/** Write the made file to `out` (a temp the caller commits). onFrames: made frames so far. */
export async function makeSmooth(j: SmoothJob, [w, h]: [number, number], out: string, onFrames?: (n: number) => void, signal?: AbortSignal) {
  requireMakeable(w, h);
  await requireEvenFrames(j, signal);
  signal?.throwIfAborted();
  const lut = j.convert && usesLut(j.convert) ? holdLut(j.convert) : null;
  try {
    const ch = spawnChild("ffmpeg", args(j, out), { stdio: ["ignore", "pipe", "pipe"] });
    stopOnAbort(ch, signal);
    let err = "", line = "", written = 0;
    ch.stderr!.on("data", (d) => { if (err.length < 4000) err += d; });
    ch.stdout!.on("data", (d) => {
      const lines = (line + d).split("\n");
      line = lines.pop()!;
      for (const l of lines) if (l.startsWith("frame=")) onFrames?.((written = Number(l.slice(6))));
    });
    const code = await new Promise<number | null>((ok, fail) => { ch.once("error", fail); ch.once("close", ok); });
    signal?.throwIfAborted();
    if (code !== 0 || written !== j.frames * j.factor)
      throw new EditError(`smooth slow motion failed for ${j.path}: ${code === 0 ? `ffmpeg made ${written} of ${j.frames * j.factor} frames` : err.trim().slice(-400)}`, "decode_failed",
        "check the media file decodes (probe_media); nothing was cached");
  } finally { if (lut) releaseFile(lut); }
}
