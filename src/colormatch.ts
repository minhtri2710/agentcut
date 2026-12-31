// match_color's measure and search: two clips' pictures are read as the renderer reads them (FrameSource), and the exposure, temperature and tint that bring one's
// CIELAB tonal thirds closest to the other's are searched through the real grade filters, then confirmed through FrameSource again.
import { GRADE_RANGES, gradeChain, type Grade, toLinear } from "./color.ts";
import { FrameSource } from "./media.ts";
import { EditError } from "./model.ts";
import { run } from "./proc.ts";

export const MATCH_FIELDS = ["exposure", "temperature", "tint"] as const;
export type MatchValues = Record<(typeof MATCH_FIELDS)[number], number>;
/** One clip's picture to measure: how the renderer reads it (color: its whole grade), the source offsets to sample, and the part to look at
 *  ([x, y, w, h] as fractions of the picture after its crop; absent: all of it). */
export interface MatchSide { id: string; source: ConstructorParameters<typeof FrameSource>[0]; offsets: number[]; region?: number[] }

/** the longest side a sampled picture is read at: statistics over it are those of the full frame */
const SIDE = 160;
const DARK_L = 8, CLIPPED_SHARE = 0.5, MIN_PIXELS = 256, GREY_CHROMA = 4;
/** How far a match of whole pictures may set each field (either way): content differs as much as light does, and past these a real pair came out blown out or
 *  with green skin. Regions on the same thing get the field's whole range. */
export const ESTIMATE_REACH: MatchValues = { exposure: 1.2, temperature: 0.6, tint: 0.35 };
/** a correction is applied only if it brings the measured difference (Delta E over the thirds) down by at least this */
export const MIN_GAIN = 0.5;

type Lab = [number, number, number];
interface Picture { px: Buffer; w: number; h: number }

/** the side's sampled frames one below the other, read with the longest side at `longest` (the measure: SIDE; the page's region picker: larger) */
export async function read(side: MatchSide, color: Grade | undefined, signal?: AbortSignal, longest = SIDE): Promise<Picture> {
  const src = new FrameSource({ ...side.source, color, fit: "contain", box: [longest, longest], pan: false, focus: undefined });
  try {
    const frames: Buffer[] = [];
    for (const u of side.offsets) frames.push(Buffer.from(await src.readAt(u, signal)));
    return { px: Buffer.concat(frames), w: src.w, h: src.h * frames.length };
  } finally { await src.close(); }
}

/** the pixel offsets of the region, in every sampled frame */
function regionOf(p: Picture, side: MatchSide): number[] {
  const n = side.offsets.length, h = p.h / n, [x, y, w, hh] = side.region ?? [0, 0, 1, 1];
  const x0 = Math.floor(x * p.w), x1 = Math.ceil((x + w) * p.w), y0 = Math.floor(y * h), y1 = Math.ceil((y + hh) * h), out: number[] = [];
  for (let k = 0; k < n; k++) for (let j = y0; j < Math.min(y1, h); j++) for (let i = x0; i < Math.min(x1, p.w); i++) {
    const at = 4 * ((k * h + j) * p.w + i);
    if (p.px[at + 3] >= 250) out.push(at);
  }
  return out;
}

const LINEAR = Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
const cube = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
function lab(r: number, g: number, b: number): Lab {
  const R = LINEAR[r], G = LINEAR[g], B = LINEAR[b];
  const fx = cube((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), fy = cube(0.2126 * R + 0.7152 * G + 0.0722 * B), fz = cube((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** The mean L, a and b of the lower, middle and upper third of these pixels' values in that channel. Thirds, not the plain mean: it alone leaves the three
 *  fields free to cancel each other (a tint at its limit against a cold temperature); measured on real footage, this spread comes closest to the best a pixel
 *  by pixel comparison finds, and unlike quantiles of 8-bit pictures it moves smoothly, which the search needs. */
function thirds(px: Buffer, at: number[]): number[] {
  const channels = [new Float32Array(at.length), new Float32Array(at.length), new Float32Array(at.length)];
  at.forEach((i, k) => lab(px[i], px[i + 1], px[i + 2]).forEach((v, c) => { channels[c][k] = v; }));
  return channels.flatMap((v) => {
    v.sort();
    return [0, 1, 2].map((t) => { const part = v.subarray(Math.floor((t * v.length) / 3), Math.floor(((t + 1) * v.length) / 3)); return part.reduce((s, x) => s + x, 0) / part.length; });
  });
}
const meanL = (px: Buffer, at: number[]) => at.reduce((s, i) => s + lab(px[i], px[i + 1], px[i + 2])[0], 0) / at.length;

/** What of a clip's picture (as it is graded now) can be measured, or why not: every opaque pixel of the region is compared
 *  (dropping each side's clipped ones would compare different parts: a warmer reference clips its brightest reds, and the match came out dark). */
function usable(p: Picture, side: MatchSide) {
  const all = regionOf(p, side);
  // reason and clip: the page says the refusal in its own language
  const refuse = (reason: "small" | "dark" | "clipped" | "grey", message: string, hint: string): never => {
    throw new EditError(`cannot match colour: ${message}`, "unmeasurable", hint, undefined, { reason, clip: side.id });
  };
  const part = `${side.region ? "the region of " : ""}'${side.id}'`;
  if (all.length < MIN_PIXELS) refuse("small", `${part} is too small to measure`, "give a larger region");
  const bright = all.filter((i) => Math.max(p.px[i], p.px[i + 1], p.px[i + 2]) >= 254).length;
  if (meanL(p.px, all) < DARK_L) refuse("dark", `${part} is too dark to measure a colour`, "give other times or a region with light in it");
  if (bright > CLIPPED_SHARE * all.length) refuse("clipped", `${part} is mostly clipped (blown out)`, "give other times or a region that is not blown out");
  // black & white is judged on the whole picture: a neutral patch is the best region there is
  const whole = regionOf(p, { ...side, region: undefined }), chroma: number[] = [];
  for (let k = 0; k < whole.length; k += 7) { const i = whole[k], v = lab(p.px[i], p.px[i + 1], p.px[i + 2]); chroma.push(Math.hypot(v[1], v[2])); }
  chroma.sort((a, b) => a - b);
  if ((chroma[Math.floor(0.95 * chroma.length)] ?? 0) < GREY_CHROMA) refuse("grey", `'${side.id}' is black and white`, "there is no colour to read; set exposure with update_clip set={color:{exposure}}");
  return all;
}

async function graded(p: Picture, color: Grade, signal?: AbortSignal): Promise<Buffer> {
  const vf = gradeChain(color);
  if (!vf.length) return p.px;
  const r = await run("ffmpeg", ["-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${p.w}x${p.h}`, "-i", "pipe:0", "-vf", [...vf, "format=rgba"].join(","),
    "-frames:v", "1", "-f", "rawvideo", "-"], { input: p.px, signal, maxBuffer: 1 << 28, binary: true });
  if (r.status !== 0) throw new EditError(`cannot grade the sample: ${r.stderr.slice(0, 300)}`, "decode_failed");
  return r.stdout;
}

/** x with a 3x3 system solved by Cramer's rule, or zero where it has no solution */
function solve3(m: number[][], v: number[]): number[] {
  const det = (a: number[][]) => a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  return Math.abs(d) < 1e-9 ? [0, 0, 0] : [0, 1, 2].map((c) => det(m.map((row, i) => row.map((x, j) => (j === c ? v[i] : x)))) / d);
}

type Range = [number, number];
const bound = (x: number[], ranges: Range[]) => x.map((v, i) => Math.max(ranges[i][0], Math.min(ranges[i][1], v)));
const values = (x: number[]) => Object.fromEntries(MATCH_FIELDS.map((k, i) => [k, +x[i].toFixed(3)])) as MatchValues;
const size = (v: number[]) => Math.hypot(...v);
/** how far the thirds are from the target's: the Delta E of each channel's mean offset, and the distance over all three thirds */
function diff(q: number[], target: number[]) {
  const d = q.map((v, i) => v - target[i]), [L, a, b] = [0, 3, 6].map((i) => +((d[i] + d[i + 1] + d[i + 2]) / 3).toFixed(2));
  return { distance: +(size(d) / Math.sqrt(3)).toFixed(2), L, a, b };
}
/** what a unit of temperature or tint must buy in the measure: without it two of them cancel each other for a hair's gain */
const PENALTY = 1.5 * Math.sqrt(3);

/** Damped Gauss-Newton over the three fields, from x, to the smallest residual(x). */
async function search(x: number[], ranges: Range[], residual: (x: number[]) => Promise<number[]>) {
  let at = await residual(x), best = size(at), damp = 0.05;
  for (let it = 0; it < 14; it++) {
    const J = await Promise.all([0, 1, 2].map(async (k) => {
      const step = x[k] + 0.15 > ranges[k][1] ? -0.15 : 0.15;
      const moved = await residual(x.map((v, i) => (i === k ? v + step : v)));
      return moved.map((v, i) => (v - at[i]) / step);
    }));
    const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
    const JJ = J.map((a, i) => J.map((b, j) => dot(a, b) + (i === j ? damp * 100 : 0)));
    const next = bound(solve3(JJ, J.map((a) => -dot(a, at))).map((d, i) => x[i] + d), ranges);
    if (next.every((v, i) => Math.abs(v - x[i]) < 0.005)) break;
    const then = await residual(next), d = size(then);
    if (d < best - 0.01) { x = next; at = then; best = d; damp /= 4; } else damp *= 8;
    if (damp > 1000) break;
  }
  return x;
}

/** The values of exposure, temperature and tint that bring clip's picture to ref's, with the difference before and after as the renderer draws them.
 *  changed false: nothing measured better than what the clip has, and set is what it has. */
export async function matchColor(clip: MatchSide, ref: MatchSide, start: number[], signal?: AbortSignal) {
  const estimate = !(clip.region && ref.region);
  const ranges = MATCH_FIELDS.map((k): Range => (estimate ? [-ESTIMATE_REACH[k], ESTIMATE_REACH[k]] : [GRADE_RANGES[k][0], GRADE_RANGES[k][1]]));
  const grade = clip.source.color ?? {};
  const refShown = await read(ref, ref.source.color, signal);
  const target = thirds(refShown.px, usable(refShown, ref));
  const shown = await read(clip, grade, signal), at = usable(shown, clip);
  // the same pixels of the ungraded picture are compared under every candidate
  const bare = await read(clip, undefined, signal);
  const withValues = (x: number[]) => ({ ...grade, ...values(x) });
  const simulated = async (x: number[]) => thirds(await graded(bare, withValues(x), signal), at);
  const cost = (q: number[], x: number[], aim: number[]) => [...q.map((v, i) => v - aim[i]), PENALTY * x[1], PENALTY * x[2]];
  const before = thirds(shown.px, at);
  let x = start, best = { x: start, q: before, cost: size(cost(before, start, target)) }, offset = target.map(() => 0);
  // the search runs on the sample graded after it is made small; what the renderer then draws corrects the target for the difference
  for (let round = 0; round < 3; round++) {
    const aim = target.map((v, i) => v - offset[i]);
    x = await search(bound(x, ranges), ranges, async (v) => cost(await simulated(v), v, aim));
    const real = thirds((await read(clip, withValues(x), signal)).px, at), c = size(cost(real, x, target));
    if (c < best.cost) best = { x, q: real, cost: c };
    const sim = await simulated(x);
    offset = real.map((v, i) => v - sim[i]);
    if (size(offset) < 0.5) break;
  }
  const was = diff(before, target), now = diff(best.q, target), changed = was.distance - now.distance >= MIN_GAIN;
  const set = values(changed ? best.x : start);
  const atLimit = changed ? MATCH_FIELDS.filter((k) => set[k] <= ranges[MATCH_FIELDS.indexOf(k)][0] + 1e-3 || set[k] >= ranges[MATCH_FIELDS.indexOf(k)][1] - 1e-3) : [];
  return { set, changed, before: was, after: changed ? now : was, at_limit: atLimit };
}
