// Audio mix: one FFmpeg filter graph (trim, tempo, reverse, processing, fades, automation, ducking) + 2-pass loudness.
import { unlinkSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { Writable } from "node:stream";
import { parseKfs, speedIntegral, speedSampler } from "./anim.ts";
import * as FX from "./audiofx.ts";
import { ease } from "./ease.ts";
import { inp } from "./ffinput.ts";
import { JOIN_FADE, joinAfter, type Places } from "./joins.ts";
import { writeFileWhenFree } from "./safe-write.ts";
import { fileStamp } from "./file-stamp.ts";
import { ffmpegVersion, filterGraphFileArgs, needFfmpeg } from "./media.ts";
import { run } from "./proc.ts";
import { type Clip, clipDur, clipStart, EditError, hasSound, isRetimed, isSpeech, PAIR, parseTime, resolve, soundOf, soundPeriod, type Timeline, totalDuration, type Track, transitionOf, visibleSpan } from "./model.ts";
import { playsFrom, transitionSpan } from "./pair.ts";

const { atempo } = FX;

// ------------------------------------------------------------------ measurement (cached per file version below)
// noiseFloor constants (see the docstring). Measured on ~21k synthetic and Linh clips: pauses, 5-30 s clips with a 300 ms lead-in, -95..-40 dBFS noise,
// dither, partly-zero windows, fades and dropouts.
const FLOOR_SILENCE_DB = -90, FLOOR_RUN = 3, FLOOR_BAND_DB = 1, FLOOR_SPAN_DB = 3;
/** Noise floor estimate in dBFS from 50 ms RMS windows; null when there is no signal. Two bounds hold in every branch: the result is never above
 * the plain 10th percentile of all windows > -100 dBFS (final window included, the estimate before the plateau rule), and it is taken from
 * the noise, not from soft speech, whenever the clip has 3+ noise-only windows above -90 dBFS and fewer than 10% of windows at or below -90
 * (see Limits).
 * Stationary noise is a flat bottom of the sorted windows (3 windows within 1 dB), speech is not. The floor is the median of the lowest such
 * run, taken with every window up to FLOOR_SPAN_DB above its start. The final window (may be partial) is ignored for the run, and so are
 * windows at or below FLOOR_SILENCE_DB (-90, under the 16-bit floor): dither or digital padding, not noise.
 * Clean recording: only when that 10th percentile is itself at or below FLOOR_SILENCE_DB are the windows below -90 the pauses, and the floor
 * is their median.
 * Limits (measured on the D-i grid, 3162 cells; each leaves the floor too LOW, i.e. less noise reduction, never extra clipping, unless noted):
 * - 3 equal dropouts inside pauses: up to 4.1 dB low; 8: up to 5.0 dB; dither or gated pauses at 3-7% of the clip, aligned to
 *   the 50 ms windows: up to 1.5 dB low; unaligned blocks (edits, mutes, gate release ramps) leave partial boundary windows below the noise,
 *   up to 6.9 dB low (measured on the earlier grid, not rerun on the D-i grid);
 * - fades baked into the source: 1 s linear up to 13.0 dB low, 1 s linear in dB up to 29.1; 2 s linear 2.5 dB low on median and up to 19.0,
 *   2 s linear in dB 16.8 on median and up to 29.9;
 * - dither or a closed upstream gate at 10% of the clip or more: the 10th percentile lands in it, so the floor is that percentile (about
 *   -91..-96 dBFS, as before) and the gate and afftdn do almost nothing;
 * - a clip with no 3 noise-only windows (150 ms) returns the 10th percentile, and so does a clean recording (noise below -90) whose lead-in
 *   is under 10% of the clip, where the lead-in counts as dither: the floor then sits on speech and can clip soft endings, but it is
 *   never higher than before. */
export async function noiseFloor(path: string, start: number, len: number, signal?: AbortSignal): Promise<number | null> {
  const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...inp(path), "-vn", "-af",
    `atrim=start=${start}:duration=${len},aresample=48000,aformat=channel_layouts=mono,asetnsamples=n=2400:p=0,` +
    "astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
    "-f", "null", "-"], { signal, maxBuffer: 1 << 28 });
  const all = [...r.stdout.matchAll(/RMS_level=(-?[\d.]+)/g)].map((m) => +m[1]).filter((x) => x > -100);
  if (!all.length) return null;
  const byLevel = (a: number[]) => a.sort((x, y) => x - y), p10 = byLevel([...all])[Math.floor(all.length * 0.1)]; // c98537e's estimate: the ceiling
  const kept = all.length > 1 ? all.slice(0, -1) : all, low = byLevel(kept.filter((x) => x <= FLOOR_SILENCE_DB));
  if (p10 <= FLOOR_SILENCE_DB) return low.length ? Math.min(low[low.length >> 1], p10) : p10;
  const v = byLevel(kept.filter((x) => x > FLOOR_SILENCE_DB));
  for (let i = 0; i + FLOOR_RUN <= v.length; i++) {
    if (v[i + FLOOR_RUN - 1] - v[i] > FLOOR_BAND_DB) continue;
    let j = i + FLOOR_RUN;
    while (j < v.length && v[j] - v[i] <= FLOOR_SPAN_DB) j++;
    return Math.min(v[i + ((j - i) >> 1)], p10);
  }
  return p10;
}

/** Integrated loudness (LUFS) of `input` args through filter chain `af`; null when too short/quiet to measure. */
async function loudness(input: string[], af: string, signal?: AbortSignal): Promise<number | null> {
  const r = await run("ffmpeg", ["-v", "info", "-nostdin", ...input, "-vn", "-af", `${af ? af + "," : ""}ebur128`, "-f", "null", "-"], { signal, maxBuffer: 1 << 28 });
  const txt = r.stderr.slice(r.stderr.lastIndexOf("Summary:"));
  const m = /I:\s+(-?[\d.]+)\s+LUFS/.exec(txt);
  return m && +m[1] > -70 ? +m[1] : null;
}

export const measureCache = new Map<string, number | null>();
function rememberMeasure(key: string, value: number | null) {
  if (!measureCache.has(key) && measureCache.size >= 1024) measureCache.delete(measureCache.keys().next().value!);
  measureCache.set(key, value);
}
async function measuredFloor(path: string, start: number, len: number, signal?: AbortSignal) {
  const st = fileStamp(path);
  if (!st) return noiseFloor(path, start, len, signal);
  const key = JSON.stringify(["floor", path, st, start, len]);
  if (measureCache.has(key)) return measureCache.get(key)!;
  const value = await noiseFloor(path, start, len, signal);
  rememberMeasure(key, value);
  return value;
}
async function measuredLoudness(path: string, input: string[], af: string, signal?: AbortSignal) {
  const st = fileStamp(path);
  if (!st) return loudness(input, af, signal);
  const key = JSON.stringify(["loud", path, st, input, af]);
  if (measureCache.has(key)) return measureCache.get(key)!;
  const value = await loudness(input, af, signal);
  rememberMeasure(key, value);
  return value;
}
const STEREO = "aformat=sample_fmts=fltp:channel_layouts=stereo";

// volume='expr':eval=frame holds one gain per audio frame (decoder frames are 85-93 ms). The duck ramp is linear in amplitude, so its dB error is steep near the ramp's end:
// 256 samples (5.3 ms) keep the music within 0.25 dB of the ducked level in the first 30 ms of the voice (worst of 7 onset offsets; 128: 0.10, 480: 1.07, 1024: 4.0 dB)
// and a fast keyframe drop within 0.02 dB (1024: 9.4 dB). Cost, user CPU on 85 voice intervals x 4 music clips vs unframed: n=128 +15%, n=256 +7%, n=480 +4..11% (within noise). Only chains with such an expression use it.
/** the loudness master's true-peak ceiling, dBTP */
const MASTER_TP = -1.5;
/** The command line a mix may grow to with extra inputs of a file it already reads (see buildAudio's feeds); one input per distinct file is always opened. */
const MIX_ARGV_BUDGET = 6000;
const GAIN_FRAME = 256, EVAL_FRAME = `asetnsamples=n=${GAIN_FRAME}:p=0`, REFRAME = "asetnsamples=n=4096:p=0"; // REFRAME: back to decoder-sized frames so amix does not poll its inputs every 256 samples
/** How finely an eased segment is sampled before it is cut into straight pieces. */
const EASE_SAMPLES = 2048;
/** A curve that leaves a key almost straight up moves far between two samples: such a gap is halved down to this many seconds. */
const EASE_MIN_GAP = 2e-5;
/** how far a straight piece may be from the curve at gain g: 1% (0.09 dB), at least 0.0005 and at most 0.005 */
const pieceTolerance = (g: number) => Math.min(0.005, Math.max(0.0005, 0.01 * Math.abs(g)));

/** A volume envelope as straight pieces: the keyframes, plus the points an eased segment needs for the lines to stay within pieceTolerance of ease().
 *  A linear segment adds none; hold is an exact step. */
function volumePoints(kfs: any[]): [number, number][] {
  const pts = parseKfs(kfs), out: [number, number][] = [[pts[0][0], pts[0][1]]];
  for (let i = 1; i < pts.length; i++) {
    const [t0, v0] = pts[i - 1], [t1, v1, e] = pts[i];
    if (e === "hold") out.push([t1, v0]);
    else if (e && e !== "linear" && t1 - t0 > 1e-9 && v0 !== v1) {
      const value = (x: number) => v0 + (v1 - v0) * ease(e, x), xs = [0], at = [v0], keep: number[] = [];
      // the samples: an even grid, halved wherever the curve leaves the line between two of them
      const sample = (a: number, va: number, b: number, vb: number) => {
        const m = (a + b) / 2, vm = value(m);
        if ((b - a) * (t1 - t0) > EASE_MIN_GAP && Math.abs((va + vb) / 2 - vm) > pieceTolerance(vm)) { sample(a, va, m, vm); sample(m, vm, b, vb); }
        else { xs.push(b); at.push(vb); }
      };
      for (let j = 1; j <= EASE_SAMPLES; j++) sample((j - 1) / EASE_SAMPLES, at[at.length - 1], j / EASE_SAMPLES, value(j / EASE_SAMPLES));
      // split each span at its worst sample until every sample is within the tolerance of its span's line
      const split = (a: number, b: number) => {
        let worst = 1, k = -1;
        for (let j = a + 1; j < b; j++) { const x = Math.abs(at[a] + ((at[b] - at[a]) * (xs[j] - xs[a])) / (xs[b] - xs[a]) - at[j]) / pieceTolerance(at[j]); if (x > worst) { worst = x; k = j; } }
        if (k < 0) return;
        split(a, k); keep.push(k); split(k, b);
      };
      split(0, xs.length - 1);
      for (const j of keep) out.push([+(t0 + (t1 - t0) * xs[j]).toFixed(6), +at[j].toFixed(6)]);
    }
    out.push([t1, v1]);
  }
  return out;
}

export function kfExpr(kfs: any[], v = "t"): string {
  const pts = volumePoints(kfs), tail = `${pts[pts.length - 1][1]}`;
  // first segment i with v < t[i+1] (times are sorted, so that test is monotone in i): binary search keeps the nesting at ~log2(N), as ffmpeg rejects expressions nested ~100 deep
  const seg = (lo: number, hi: number): string => {
    if (lo === hi) return tail;
    if (hi - lo === 1) {
      const [t0, v0] = pts[lo], [t1, v1] = pts[lo + 1];
      return `if(lt(${v},${t1}),${v0}+(${v1}-${v0})*(${v}-${t0})/${Math.max(1e-6, t1 - t0)},${tail})`;
    }
    const mid = (lo + hi) >> 1;
    return `if(lt(${v},${pts[mid][0]}),${seg(lo, mid)},${seg(mid, hi)})`;
  };
  return `if(lt(${v},${pts[0][0]}),${pts[0][1]},${seg(0, pts.length - 1)})`;
}

interface Win { base: number; w0: number; w1: number; gain: number; track: Track; fades: Fade[] }
/** clip c of a compound's nested timeline -> parent time, trimmed to the compound's visible window [w0, w1] */
function mapClip(c: Clip, w?: Win): Clip | null {
  if (!w) return c;
  const s = parseTime(c.start ?? 0), e = s + parseTime(c.duration), v = visibleSpan(s, e, w.w0, w.w1);
  if (!v) return null;
  const [a, b] = v;
  const head = a - s, tail = e - b, speed = Number(c.speed ?? 1) || 1, ramp = c.keyframes?.speed;
  // a ramped clip skips the ramp's integral over the cut head (a reversed ramp sets its in-point below)
  const skip = !ramp ? (c.reverse ? tail : head) * speed : c.reverse ? 0 : speedIntegral(ramp, head);
  const m: Clip = { ...c, start: w.base + a - w.w0, duration: b - a, in: parseTime(c.in ?? 0) + skip };
  if (ramp && c.reverse) {
    // the picture shows source lo + duration*speed - integral(t), held at the clip's own `in` (lo) once the ramp has used the segment up: the window enters the reversed segment at `end`
    // and the ramp takes it down to `low` by the window's close, so the sound covers [max(lo, low), end]; a window that enters at or past lo has no sound
    const lo = parseTime(c.in ?? 0), top = lo + (e - s) * speed, end = top - speedIntegral(ramp, head);
    if (end <= lo + 1e-6) return null;
    m.in = Math.max(lo, top - speedIntegral(ramp, b - s));
    m._span = end - m.in;
  }
  if (head > 1e-6) {
    delete m.fade_in;
    const shift = (kfs: any[]) => parseKfs(kfs).map(([t, v, e]) => [t - head, v, e]);
    if (c.keyframes?.volume) m.keyframes = { ...c.keyframes, volume: shift(c.keyframes.volume) };
    if (ramp) m.keyframes = { ...m.keyframes, speed: shift(ramp) };
  }
  if (tail > 1e-6) delete m.fade_out;
  // transition fades are windows in time: they move with the clip into the parent, and the compound's own (a transition into or out of it) reach the clips it holds
  const fades = [...(c._xf ?? []).map((x: Fade) => ({ ...x, t0: w.base + x.t0 - w.w0 })), ...w.fades.filter((x) => x.dir === "in" ? w.base + a - w.w0 < x.t0 + x.d : w.base + b - w.w0 > x.t0)];
  if (fades.length) m._xf = fades; else delete m._xf;
  return m;
}

/** A transition's sound: the clip it plays into fades in, and the clip it plays from fades out, over the same window, at equal power (quarter sine in, its
 *  cosine out: the powers sum to one; the FCPXML hand-off's Audio Crossfade). t0: the timeline second it starts, d: its length; after a fade out the clip is silent. */
type Fade = { dir: "in" | "out"; t0: number; d: number; join?: boolean };
/** The fades of the clips on one level of tracks. A pair is the renderer's (layout.ts visualPlan: pair.ts playsFrom, transitionSpan), and it crossfades its sound only
 *  when the outgoing clip ends within the transition: a storyline pair always does, nested in a compound too (make_compound keeps the times), so the rule reads
 *  the times alone. An outgoing clip that plays on past the transition (a free-track insert) keeps its whole sound, and the incoming one its own: they sum.
 *  A clip's sound is what it plays itself and what was detached from it (layout.ts soundOf); a detached piece that reaches past the transition (the lead of
 *  a J- or L-cut) is not faded. */
function crossfades(tracks: Track[]): Map<Clip, Fade[]> {
  const out = new Map<Clip, Fade[]>(), sound = soundOf(tracks), add = (c: Clip, x: Fade) => out.set(c, [...(out.get(c) ?? []), x]);
  for (const t of tracks) {
    if (t.kind === "audio") continue;
    t.clips.forEach((c, i) => {
      const spec = c.transition && PAIR.drawn(c) ? transitionOf(c) : null, p = spec ? playsFrom(t, i, PAIR) : null;
      if (!spec || !p || !PAIR.drawn(p)) return;
      const d = transitionSpan(spec.duration, clipDur(c), clipDur(p)), t0 = clipStart(c);
      if (!(d > 1e-6) || clipStart(p) + clipDur(p) > t0 + d + 1e-4) return;
      for (const x of sound(c)) if (clipStart(x) >= t0 - 1e-4) add(x, { dir: "in", t0, d });
      for (const x of sound(p)) if (clipStart(x) + clipDur(x) <= t0 + d + 1e-4) add(x, { dir: "out", t0, d });
    });
  }
  return out;
}
/** At a join (joins.ts: a stretch of the file was cut out between two touching pieces) the piece before fades out and the piece after fades in, JOIN_FADE
 *  each and never more than half a piece, so the step does not click. Nothing of the file that was cut out is read and no clip moves. A side with a fade of its
 *  own, or a transition's, keeps that one; a J or L lead makes the sounds overlap, so it is no join. */
function joinFades(tracks: Track[], out: Map<Clip, Fade[]>) {
  const at: Places<Clip> = { start: clipStart, dur: clipDur, src: (c) => parseTime(c.in ?? 0) };
  const add = (c: Clip, dir: Fade["dir"]) => {
    const own = out.get(c) ?? [];
    if (Number(c[`fade_${dir}`] ?? 0) > 0 || own.some((x) => x.dir === dir)) return;
    const d = Math.min(JOIN_FADE, clipDur(c) / 2);
    out.set(c, [...own, { dir, t0: dir === "in" ? clipStart(c) : clipStart(c) + clipDur(c) - d, d, join: true }]);
  };
  for (const t of tracks) {
    const heard = t.clips.filter((c) => c.enabled !== false);
    for (const a of heard) {
      const b = joinAfter(heard, a, at);
      if (b) { add(a, "out"); add(b, "in"); }
    }
  }
}
/** A fade as filters of a clip that starts at `start` (seconds from its own start, as the chain runs); a clip that starts inside the fade takes its curve from there */
function fadeFilters(x: Fade, start: number): string[] {
  const st = x.t0 - start;
  // a transition crossfades at equal power (quarter sine); a join is a raised cosine, flat at both ends, which clicks least
  if (st >= -1e-9) return [`afade=t=${x.dir}:st=${Math.max(0, st)}:d=${x.d}:curve=${x.join ? "hsin" : "qsin"}`];
  if (-st >= x.d) return x.dir === "in" ? [] : ["volume=0"];
  const u = `min(1,(t+${-st})/${x.d})`;
  const gain = x.join ? `(1${x.dir === "in" ? "-" : "+"}cos(PI*${u}))/2` : `${x.dir === "in" ? "sin" : "cos"}(PI/2*${u})`;
  return [EVAL_FRAME, `volume='${gain}':eval=frame`, REFRAME];
}

/** Every enabled clip on an unmuted track, compound clips flattened into parent-time clips (audio needs speed 1). */
function* flatClips(tracks: Track[], w?: Win): Generator<{ track: Track; clip: Clip; gain: number; owner: string }> {
  const xf = crossfades(tracks);
  joinFades(tracks, xf);
  for (const t of tracks) {
    if (t.muted) continue;
    const track = w ? { ...w.track, ...t } : t, gain = (w?.gain ?? 1) * Number(t.volume ?? 1);
    for (const c1 of t.clips) {
      if (c1.enabled === false) continue;
      const f = xf.get(c1), c0 = f ? { ...c1, _xf: f } : c1, c = mapClip(c0, w);
      if (!c) continue;
      if (c.type !== "compound") { yield { track, clip: c, gain, owner: c.id }; continue; }
      if (c.muted || isRetimed(c) || !Array.isArray(c.tracks)) continue;
      const w0 = parseTime(c.in ?? 0);
      for (const x of flatClips(c.tracks, { base: parseTime(c.start ?? 0), w0, w1: w0 + parseTime(c.duration), gain: gain * Number(c.volume ?? 1), track, fades: c._xf ?? [] })) yield { ...x, owner: c.id };
    }
  }
}

/** Every clip that is heard. owner: the id of the clip on the timeline it sounds from (a compound's, for a clip inside one). */
export function audioSources(tl: Timeline) {
  const out: { track: Track; clip: Clip; path: string; volume: number; owner: string }[] = [];
  for (const { track, clip: c, gain, owner } of flatClips(tl.tracks)) {
    if (!hasSound(c, tl.assets)) continue;
    const a = tl.assets[c.asset], vol = Number(c.volume ?? 1) * gain;
    if (vol > 0) out.push({ track, clip: c, path: c._stem ?? a.path, volume: vol, owner }); // _stem: the separated stem (ops-vision attachPrepared/attachStems)
  }
  return out;
}

/** The spans voice/dialogue clips are heard in: what ducking ducks against. A clip whose volume keyframes silence part of it (keep_sound) is heard only in the rest. */
export function voiceSpans(tl: Timeline): [number, number][] {
  const out: [number, number][] = [];
  for (const { track: tr, clip: c } of flatClips(tl.tracks)) {
    if (!isSpeech(tr.role) || (c.type !== "audio" && c.type !== "video")) continue;
    const s = parseTime(c.start ?? 0), d = parseTime(c.duration);
    for (const [a, b] of c.keyframes?.volume ? audible(volumePoints(c.keyframes.volume), d) : [[0, d]]) out.push([s + a, s + b]);
  }
  return out;
}
/** the parts of [0, d] where a piecewise-linear gain is above silence */
function audible(pts: [number, number][], d: number): [number, number][] {
  const EPS = 1e-3, out: [number, number][] = [], add = (a: number, b: number) => { a = Math.max(0, a); b = Math.min(d, b); if (b <= a) return; const l = out.at(-1); if (l && a <= l[1] + 1e-9) l[1] = Math.max(l[1], b); else out.push([a, b]); };
  if (pts[0][1] > EPS) add(0, pts[0][0]);
  for (let i = 0; i + 1 < pts.length; i++) {
    const [t0, v0] = pts[i], [t1, v1] = pts[i + 1];
    if (v0 > EPS && v1 > EPS) add(t0, t1);
    else if (v0 > EPS || v1 > EPS) { const x = t0 + ((EPS - v0) / (v1 - v0)) * (t1 - t0); if (v0 > EPS) add(t0, x); else add(x, t1); }
  }
  if (pts[pts.length - 1][1] > EPS) add(pts[pts.length - 1][0], d);
  return out;
}

/** A ramped clip's output span cut into runs of whole picture frames (<= 4 s) that one constant rate reproduces: at every frame the run's linear map is within 1/4 frame
 *  of the curve render.ts follows, in output time (the source-time gap divided by the slowest local speed in the run), so sound and picture drift apart by at most that.
 *  Source seconds are clip-local (from `in`); `n` is the run's length in output samples. */
function rampRuns(kfs: any[], dur: number, fps: number, sr: number) {
  const nf = Math.max(1, Math.ceil(dur * fps - 1e-9)), xs = Array.from({ length: nf + 1 }, (_, j) => Math.min(dur, j / fps)), U = speedSampler(kfs), us = xs.map((x) => U(x)), tol = 0.25 / fps;
  const runs: { u0: number; u1: number; len: number; n: number }[] = [];
  for (let a = 0; a < nf;) {
    let b = a + 1;
    for (; b < nf && xs[b + 1] - xs[a] <= 4 + 1e-9; b++) {
      const k = (us[b + 1] - us[a]) / (xs[b + 1] - xs[a]); // does one rate still reach every frame from a to b+1?
      let slow = k;
      for (let j = a; j <= b; j++) slow = Math.min(slow, (us[j + 1] - us[j]) / (xs[j + 1] - xs[j]));
      if (!(xs.slice(a + 1, b + 1).every((x, i) => Math.abs(us[a] + k * (x - xs[a]) - us[a + 1 + i]) <= tol * slow))) break;
    }
    runs.push({ u0: us[a], u1: us[b], len: xs[b] - xs[a], n: Math.round(xs[b] * sr) - Math.round(xs[a] * sr) });
    a = b;
  }
  return runs;
}

/** What a bounded mix (the UI's quick Play) leaves out. preroll: seconds of the timeline mixed before t0 and dropped, so a track bus (its compressor
 *  above all) enters t0 with the state the whole mix has; a compressor that remembers longer (audiofx.ts compressorMemory) lengthens it to its memory; a clip that starts before that is cut at the origin only when the cut plays the same samples (fromOrigin).
 *  master false: the loudness pass measures the whole programme, so it is left out; in its place a fixed limiter at its true-peak ceiling keeps the
 *  headroom (the same at every time, so ranges join with no step). The preview says its level is not the export's. */
export interface MixBounds { preroll: number; master: false }
/** The quick Play's mixes (encode.ts): the seconds of the first ones, then the rest of the range in one more, and the bounds of each, preroll being the least one (a
 *  slower compressor's memory lengthens it). An ffmpeg opens every file of its range before its first sample, so a short mix lets the sound start, and the next one
 *  puts enough sound ahead of the playhead to cover the wait for the last. */
export const PREVIEW_MIX = { lead: [2, 16], bounds: { preroll: 10, master: false } satisfies MixBounds };

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
/** The step (project samples) a bounded mix cuts a clip's head by: whole gain frames that are also a whole number of source samples, so the source is resampled from
 *  the phase the whole mix resamples it from (a cut between two source samples shifts a high tone: -12 dB of error at 9 kHz, 44.1 kHz into 48 kHz). The source's rate
 *  unknown (a video's sound, a stem): whole seconds, a whole number of samples at any rate. */
function cutUnit(sr: number, srcRate: number | undefined): number {
  if (srcRate && Number.isInteger(srcRate) && srcRate > 0) return GAIN_FRAME * (sr / gcd(GAIN_FRAME * srcRate, sr));
  return (GAIN_FRAME * sr) / gcd(GAIN_FRAME, sr);
}

/** A clip that starts before a bounded mix's origin, cut to start there. The origin is MixBounds.preroll before the played range, so the cut's short-lived
 *  filter state (EQ, tempo windows, a compressor's release) has settled again by then. Kept whole when the cut would change what is played: a level measured
 *  over the clip (denoise floor, normalize), a loop period, a speed ramp, a reverse, a tempo change (atempo's windows land elsewhere when it starts later:
 *  measured up to -0.5 dB of error on a tone), or a fade-in that is not over at the origin. A fade-out is never cut into: the cut stops where it begins
 *  (afade's curve runs from its own start, so a fade cut short would start again at full level). */
function fromOrigin(c: Clip, tr: Track, O: number, sr: number, srcRate: number | undefined): Clip {
  // cut a whole number of gain frames into the clip (its automation steps on a grid from its own start); the rest up to O is trimmed after adelay's place
  const xf: Fade[] = c._xf ?? [], s = parseTime(c.start ?? 0), outAt = Math.min(Infinity, ...xf.filter((x) => x.dir === "out").map((x) => x.t0 - s));
  const fadeAt = Math.round(Math.min(parseTime(c.duration) - Number(c.fade_out ?? 0), outAt) * sr), speed = Number(c.speed ?? 1) || 1, unit = cutUnit(sr, srcRate);
  const head = (unit * Math.floor(Math.min(O - Math.round(s * sr), fadeAt) / unit)) / sr;
  if (head <= 0 || c.loop || c.reverse || c.keyframes?.speed || c._span !== undefined || FX.denoiseStrength(c.denoise ?? tr.denoise) || FX.normalizeTarget(c.normalize ?? tr.normalize) !== null
    || speed !== 1 || Number(c.pitch ?? tr.pitch ?? 0) || Number(c.fade_in ?? 0) > head || xf.some((x) => x.dir === "in" && x.t0 + x.d - s > head)) return c;
  const m: Clip = { ...c, start: s + head, duration: parseTime(c.duration) - head, in: parseTime(c.in ?? 0) + head * speed };
  delete m.fade_in;
  if (c.keyframes?.volume) m.keyframes = { ...c.keyframes, volume: parseKfs(c.keyframes.volume).map(([t, v, e]) => [t - head, v, e]) };
  return m;
}

/** A part of the mix for a file of its own (export-bake.ts): only the clips of these owners are heard, ducked and crossfaded as in the whole mix (which is
 *  still what voices and pairs are read from), gain applied last, written as 32-bit float so nothing clips before an editor turns it down. */
export interface Stem { only: ReadonlySet<string>; gain: number }

/** `signal` stops the running ffmpeg and rejects with signal.reason. bounded: mix only the clips heard in [t0 - preroll, t1] (see MixBounds); the output is [t0, t1), a bounded one's made by one ffmpeg.
 *  out: the WAV file to write, which is returned; or, bounded only, a sink that takes the samples as 16-bit stereo PCM while they are mixed (scratch names the temporary files). */
export async function buildAudio(tl: Timeline, out: string | { sink: Writable; scratch: string }, t0 = 0, t1?: number, signal?: AbortSignal, bounded?: MixBounds, stem?: Stem): Promise<string> {
  (await needFfmpeg());
  resolve(tl);
  const T = Math.max(0.04, totalDuration(tl));
  t1 ??= T;
  const sr = Number(tl.settings.sample_rate ?? 48000), fps = Number(tl.settings.fps);
  // the mix's origin in samples: 0 for the whole mix; a bounded mix starts preroll before t0 and holds only the clips heard from there to t1
  // on the grid of EVAL_FRAME's 256-sample gain frames, so ducking and volume automation step at the samples they step at in the whole mix
  const pre = bounded ? Math.max(bounded.preroll, ...[...tl.tracks, ...audioSources(tl).map((x) => x.clip)].map((x) => FX.compressorMemory(x.compressor))) : 0;
  const O = bounded ? GAIN_FRAME * Math.floor((Math.max(0, t0 - pre) * sr) / GAIN_FRAME) : 0, off = O / sr, len = bounded ? Math.round(t1 * sr) - O : 0;
  const srcs = audioSources(tl).filter((x) => (!stem || stem.only.has(x.owner)) && (!bounded || (parseTime(x.clip.start ?? 0) < t1! && parseTime(x.clip.start ?? 0) + parseTime(x.clip.duration) > off)))
    .map((x) => (bounded ? { ...x, clip: fromOrigin(x.clip, x.track, O, sr, x.path === tl.assets[x.clip.asset]?.path ? tl.assets[x.clip.asset]?.sample_rate : undefined) } : x));
  const voice = voiceSpans(tl).sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of voice) { const l = merged[merged.length - 1]; if (l && s - l[1] < 0.5) l[1] = Math.max(l[1], e); else merged.push([s, e]); }
  const args = ["-v", "error", "-y", "-nostdin"];
  const graph: string[] = [], labels: string[] = [];
  // gain 1 outside the voice intervals; only intervals within a ramp of [from, to] matter, so a clip is not charged for the whole project's intervals
  const duck = (track: Track, from = -Infinity, to = Infinity) => {
    const r = 0.25, near = merged.filter(([a0, a1]) => a1 + r > from && a0 - r < to);
    if (!track.duck || !near.length || isSpeech(track.role)) return [];
    const g = 10 ** (Number(track.duck) / 20);
    const terms = near.map(([a0, a1]) => `clip(min((t-${(a0 - r - off).toFixed(3)})/${r},(${(a1 + r - off).toFixed(3)}-t)/${r}),0,1)`); // t counts from the mix's origin
    const maxOf = (xs: string[]): string => (xs.length === 1 ? xs[0] : `max(${maxOf(xs.slice(0, xs.length >> 1))},${maxOf(xs.slice(xs.length >> 1))})`); // balanced: ffmpeg rejects expressions nested ~100 deep
    return [EVAL_FRAME, `volume='1-${(1 - g).toFixed(4)}*${maxOf(terms)}':eval=frame`, REFRAME];
  };
  const bus = (track: Track) => [...FX.eqFilters(track.eq), ...FX.compressorFilter(track.compressor), ...FX.panFilter(track.pan)];
  const buses = new Map<Track, string[]>(); // tracks with bus processing -> their clip labels
  // One ffmpeg input (a feed) per source file, not per clip, so the command line stays short however many clips the mix holds (win32 caps it at 32767 chars):
  // asplit hands every clip's chain the stream its own input would have given it, so each chain reads the samples it read before. A shared decoder runs as far as
  // its furthest reader, and the readers behind it hold what it decoded until they play it, so clips share a feed only when each starts after the one before
  // it ends, both on the timeline and in the file; any other clip opens another feed while the command line stays under MIX_ARGV_BUDGET, and past it joins the
  // feed of its file that is free soonest (measured, 100 clips from one 10 min file in reverse file order: 628 MB through one input, 246 MB through one each).
  // A bounded mix seeks a feed to a whole second some way before the first in-point read from it, so a piece late in a long file does not decode all of it
  // first; the decoder's accurate seek drops the samples before it (checked sample for sample against the whole mix, tests/audio.ts)
  type Feed = { path: string; loop: boolean; seek: number; free: number; read: number; from: string[] };
  const feeds: Feed[] = [], feedOf: Feed[] = new Array(srcs.length), byKey = new Map<string, Feed[]>();
  const feedInput = (f: Feed) => [...(f.loop ? ["-stream_loop", "-1"] : []), ...(f.seek ? ["-ss", String(f.seek)] : []), ...inp(f.path)];
  let argvChars = args.join(" ").length;
  srcs.map((_, i) => i).sort((a, b) => parseTime(srcs[a].clip.start ?? 0) - parseTime(srcs[b].clip.start ?? 0) || a - b).forEach((i) => {
    const c = srcs[i].clip, cin = parseTime(c.in ?? 0), start = parseTime(c.start ?? 0), end = start + parseTime(c.duration), period = c.loop ? soundPeriod(tl, c) : null;
    // the source seconds the clip reads, on the feed's own clock: a clip looped by its period reads the period from the file's start
    const [r0, r1] = period !== null ? [0, period] : [cin, cin + (c.keyframes?.speed && !c.reverse ? speedIntegral(c.keyframes.speed, end - start) : c._span ?? (end - start) * (Number(c.speed ?? 1) || 1))];
    const loop = !!c.loop && period === null, seekable = !!bounded && !c.loop && !c.reverse && !c.keyframes?.speed && cin >= 4, key = JSON.stringify([srcs[i].path, loop, seekable]);
    const mine = byKey.get(key) ?? byKey.set(key, []).get(key)!, after = mine.filter((x) => x.free <= start + 1e-9 && x.read <= r0 + 1e-9);
    const fresh: Feed = { path: srcs[i].path, loop, seek: seekable ? Math.floor(cin - 2) : 0, free: 0, read: 0, from: [] }, cost = 1 + feedInput(fresh).join(" ").length;
    let f = after.length ? after.reduce((a, b) => (b.read > a.read ? b : a)) : mine.length && argvChars + cost > MIX_ARGV_BUDGET ? mine.reduce((a, b) => (b.free < a.free ? b : a)) : undefined;
    if (!f) {
      mine.push((f = fresh));
      feeds.push(f);
      argvChars += cost;
    }
    f.free = Math.max(f.free, end);
    f.read = Math.max(f.read, r1);
    if (seekable) f.seek = Math.min(f.seek, Math.floor(cin - 2));
    feedOf[i] = f;
  });
  const buildClip = async (s: typeof srcs[number], i: number): Promise<{ lines: string[]; onBus: boolean; track: Track }> => {
    const c = s.clip, tr = s.track, feed = feedOf[i], from = `[f${i}]`;
    const fx = (k: (typeof FX.PER_CLIP_KEYS)[number]) => c[k] ?? tr[k];
    const period = c.loop ? soundPeriod(tl, c) : null; // the picture's length for a video and its detached audio; null: the container loops in the demuxer
    const speed = Number(c.speed ?? 1) || 1, cin0 = parseTime(c.in ?? 0), dur = parseTime(c.duration), start = parseTime(c.start ?? 0);
    const seek = feed.seek, cin = cin0 - seek, input = feedInput(feed);
    // a ramped clip follows keyframes.speed alone (as render.ts does; `speed` is not read); the runs rebuild its time map before the chain below
    // reversed, the segment is duration*speed long whatever the ramp consumes: render.ts reads that segment backwards
    const runs = c.keyframes?.speed ? rampRuns(c.keyframes.speed, dur, fps, sr) : null, span = runs && !c.reverse ? runs[runs.length - 1].u1 : c._span ?? dur * speed;
    // one period cut or padded to N samples, then looped in source time (before atempo); a clip that never wraps skips it. Memory follows the period, not the clip (10 min is ~130 MB)
    const per = period === null ? 0 : Math.round(period * sr);
    const wrap = per > 0 && cin + span > period! + 1e-6 ? [`aresample=${sr}`, `atrim=end_sample=${per}`, `apad=whole_len=${per}`, `aloop=loop=-1:size=${per}`, "asetpts=PTS-STARTPTS"] : [];
    // first_pts=0: a sound that starts after 0 s in its file keeps that lead-in as silence (atrim + the rebase below would play it early); the separated stems are made the same way
    const base = ["aresample=first_pts=0", ...wrap, `atrim=start=${cin}:duration=${span}`, "asetpts=PTS-STARTPTS", ...(c.reverse ? ["areverse"] : [])];
    // atempo gives back less than it was asked when it slows down, so a fade out at a join would miss the last sound: it is flushed with silence (never with
    // more of the file, which would be heard) and cut to the clip's exact length. Only a piece at a join: every other sound stays as it was
    const flush = !runs && speed !== 1 && ((c._xf ?? []) as Fade[]).some((x) => x.join && x.dir === "out");
    const tempo = runs ? [] : flush ? ["apad=pad_dur=0.25", ...atempo(speed)] : atempo(speed);
    const head = [...base, ...tempo, `aresample=${sr}`, STEREO, ...(flush ? [`atrim=end_sample=${Math.round(dur * sr)}`] : [])]; // the plain source span: what denoise and normalize measure (a ramp changes neither level nor noise floor)
    const ch = [...head];
    if (fx("pitch")) ch.push("apad=pad_dur=0.1", ...FX.pitchFilters(fx("pitch"), sr), `atrim=duration=${dur}`); // padding lets atempo flush the clip's last samples
    const dn = FX.denoiseStrength(fx("denoise"));
    if (dn) {
      const floor = await measuredFloor(s.path, cin0, span, signal);
      if (floor !== null) ch.push(...FX.denoiseFilters(dn, floor, sr));
    }
    ch.push(...FX.eqFilters(c.eq), ...FX.compressorFilter(c.compressor), ...FX.panFilter(c.pan));
    const target = FX.normalizeTarget(fx("normalize"));
    if (target !== null) {
      const lufs = await measuredLoudness(s.path, input, ch.join(","), signal);
      if (lufs !== null) ch.push(`volume=${(target - lufs).toFixed(2)}dB`);
    }
    ch.push(`volume=${s.volume.toFixed(4)}`);
    if (c.keyframes?.volume) ch.push(EVAL_FRAME, `volume='${kfExpr(c.keyframes.volume)}':eval=frame`, REFRAME);
    if (c.fade_in) ch.push(`afade=t=in:st=0:d=${Number(c.fade_in)}`);
    if (c.fade_out) ch.push(`afade=t=out:st=${Math.max(0, dur - Number(c.fade_out))}:d=${Number(c.fade_out)}`);
    for (const x of (c._xf ?? []) as Fade[]) ch.push(...fadeFilters(x, start));
    // adelay stamps its lead-in silence from an unset pts when its first input frame is late (an in-point > 0 drops the first decoded frames), so a later atrim or amix drops it: restamp by sample count
    // a clip that starts before a bounded mix's origin runs from its own start and is cut there, so its fades, envelopes and processing match the whole mix
    const lead = Math.round(start * sr) - O;
    ch.push(lead >= 0 ? `adelay=${lead}S:all=1` : `atrim=start_sample=${-lead}`, "asetpts=N/SR/TB");
    const onBus = bus(tr).length > 0;
    if (!onBus) ch.push(...duck(tr, start, start + dur));
    const lines: string[] = [];
    if (!runs) lines.push(`${from}${ch.join(",")}[a${i}]`);
    else { // one varispeed run per label: the source span at the run's average rate, cut or padded to its exact sample count so the seams never accumulate
      // the stream goes to `sr` first (asetrate relabels samples, so it needs the project rate), is trimmed to the span once, and asegment hands each frame to exactly one run
      const N = runs.length, cuts: number[] = [];
      runs.slice(1).forEach((r) => cuts.push(Math.max((cuts[cuts.length - 1] ?? 0) + 1, Math.round(r.u0 * sr))));
      lines.push(`${from}aresample=${sr},${base.join(",")}${N > 1 ? `,asegment=samples=${cuts.join("|")}${runs.map((_, k) => `[r${i}_${k}]`).join("")}` : `[r${i}_0]`}`);
      runs.forEach((r, k) => {
        const rate = Math.round(sr * (r.u1 - r.u0) / r.len);
        lines.push(`[r${i}_${k}]asetpts=PTS-STARTPTS,asetrate=${rate},aresample=${sr},${STEREO},apad=whole_len=${r.n},atrim=end_sample=${r.n}[q${i}_${k}]`);
      });
      lines.push(`${runs.map((_, k) => `[q${i}_${k}]`).join("")}concat=n=${N}:v=0:a=1[m${i}]`, `[m${i}]${ch.slice(head.length).join(",")}[a${i}]`);
    }
    return { lines, onBus, track: tr };
  };
  const clips: Awaited<ReturnType<typeof buildClip>>[] = new Array(srcs.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= srcs.length) return;
      clips[i] = await buildClip(srcs[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(srcs.length, Math.max(1, availableParallelism())) }, worker));
  srcs.forEach((_, i) => feedOf[i].from.push(`[f${i}]`));
  feeds.forEach((f, k) => {
    args.push(...feedInput(f));
    graph.push(`[${k}:a]${f.from.length > 1 ? `asplit=${f.from.length}` : "anull"}${f.from.join("")}`);
  });
  for (const [i, clip] of clips.entries()) {
    graph.push(...clip.lines);
    if (clip.onBus) buses.set(clip.track, [...(buses.get(clip.track) ?? []), `[a${i}]`]);
    else labels.push(`[a${i}]`);
  }
  [...buses].forEach(([tr, ls], k) => {
    // ducking after the bus chain so a track compressor does not pull the ducked level back up
    const mine = srcs.filter((x) => x.track === tr), lo = Math.min(...mine.map((x) => parseTime(x.clip.start ?? 0))), hi = Math.max(...mine.map((x) => parseTime(x.clip.start ?? 0) + parseTime(x.clip.duration)));
    graph.push(`${ls.join("")}amix=inputs=${ls.length}:duration=longest:normalize=0,${[...bus(tr), ...duck(tr, lo, hi)].join(",")}[b${k}]`);
    labels.push(`[b${k}]`);
  });
  // in samples, not seconds: a time-based pad (whole_dur) sometimes ended the whole mix seconds short of the timeline when many inputs ended early (FFmpeg 9.1)
  const all = Math.round(T * sr), fit = `apad=whole_len=${bounded ? len : all},atrim=end_sample=${bounded ? len : all}`;
  if (labels.length) graph.push(`${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0,${fit}[out]`);
  else { args.push("-f", "lavfi", "-i", `anullsrc=r=${sr}:cl=stereo`); graph.push(`[0:a]${bounded ? `atrim=end_sample=${len}` : `atrim=0:${T}`}[out]`); }
  const lufs = tl.settings.loudness === undefined ? -14 : tl.settings.loudness;
  const cut = `atrim=start_sample=${Math.round(t0 * sr) - O}:end_sample=${bounded ? len : Math.round(t1 * sr)},asetpts=PTS-STARTPTS`;
  // a bounded mix measures nothing first, so its limiter and trim end the same graph and its samples leave as they are made. The mix stays float: without the
  // aformat the 16-bit output would reach back up the graph and the sum itself would be made in 16 bits
  if (bounded) graph.push(`[out]${["aformat=sample_fmts=flt", ...(lufs !== null && labels.length ? [`alimiter=limit=${(10 ** (MASTER_TP / 20)).toFixed(4)}:level=false:latency=true`] : []), cut].join(",")}[end]`);
  // the graph is read from a file, not the command line, so its size is not capped by the OS's argument limits (linux 128 KiB per argument, win32 32767 chars in all)
  const outWav = typeof out === "string" ? out : out.scratch, sink = typeof out === "string" ? undefined : out.sink;
  const raw = outWav + ".raw.wav", graphFile = outWav + ".graph.txt", pcm = ["-ac", "2", "-ar", String(sr), "-c:a"];
  try {
    await writeFileWhenFree(graphFile, graph.join(";\n"), undefined, signal);
    const target = !bounded ? [...pcm, "pcm_f32le", raw] : sink ? [...pcm, "pcm_s16le", "-f", "s16le", "pipe:1"] : [...pcm, "pcm_s16le", outWav];
    let r = await run("ffmpeg", [...args, ...filterGraphFileArgs(ffmpegVersion(), graphFile), "-map", bounded ? "[end]" : "[out]", ...target], { signal, sink });
    try { unlinkSync(graphFile); } catch { /* ignore */ }
    if (sink?.destroyed) return outWav; // the reader is gone (stopped, or failed: its own status says why)
    if (r.status !== 0) throw new EditError(`audio mix failed: ${r.stderr.trim().slice(-600)}`, "audio_failed");
    if (bounded) return outWav;
    const post: string[] = [];
    if (lufs !== null && labels.length) {
      const target = `I=${Number(lufs)}:TP=${MASTER_TP}:LRA=11`;
      const m = await run("ffmpeg", ["-v", "info", "-nostdin", ...inp(raw), "-af", `loudnorm=${target}:print_format=json`, "-f", "null", "-"], { signal });
      const js = m.stderr.match(/\{[^{}]*\}/g);
      const meas = js ? JSON.parse(js[js.length - 1]) : null;
      if (meas && meas.input_i !== "-inf" && Number(meas.input_i) > -70)
        // loudnorm (linear) holds back about 60 ms at the end of its input, which would cut the last sound of the mix: it is given silence to flush, and the trim below ends the mix where the timeline does
        post.push("apad=pad_dur=0.5", `loudnorm=${target}:measured_I=${meas.input_i}:measured_TP=${meas.input_tp}:measured_LRA=${meas.input_lra}:measured_thresh=${meas.input_thresh}:offset=${meas.target_offset}:linear=true,aresample=${sr}`);
    }
    post.push(cut, ...(stem ? [`volume=${stem.gain.toFixed(6)}:precision=float`] : []));
    r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(raw), "-af", post.join(","), ...pcm, stem ? "pcm_f32le" : "pcm_s16le", outWav], { signal });
    if (r.status !== 0) throw new EditError(`audio loudness pass failed: ${r.stderr.trim().slice(-600)}`, "audio_failed");
  } finally {
    for (const f of [graphFile, raw]) try { unlinkSync(f); } catch { /* ignore */ }
  }
  return outWav;
}
