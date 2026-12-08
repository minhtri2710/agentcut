// Audio mix: one FFmpeg filter graph (trim, tempo, reverse, processing, fades, automation, ducking) + 2-pass loudness.
import { statSync, unlinkSync } from "node:fs";
import { availableParallelism } from "node:os";
import { parseKfs, speedIntegral, speedSampler } from "./anim.ts";
import * as FX from "./audiofx.ts";
import { cutEdge, nearCut, type RemovedRange } from "./cut-ranges.ts";
import { inp } from "./ffinput.ts";
import { needFfmpeg } from "./media.ts";
import { run } from "./proc.ts";
import { type Clip, CUT_CROSSFADE_MS, EditError, hasSound, isRetimed, parseTime, resolve, soundPeriod, type Timeline, totalDuration, type Track, visibleSpan } from "./model.ts";

const { atempo } = FX;
export const measureCache = new Map<string, number | null>();
function rememberMeasure(key: string, value: number | null) {
  if (!measureCache.has(key) && measureCache.size >= 1024) measureCache.delete(measureCache.keys().next().value!);
  measureCache.set(key, value);
}
async function measuredFloor(path: string, start: number, len: number, signal?: AbortSignal) {
  let st;
  try { st = statSync(path); } catch { return FX.noiseFloor(path, start, len, signal); }
  const key = JSON.stringify(["floor", path, st.size, st.mtimeMs, start, len]);
  if (measureCache.has(key)) return measureCache.get(key)!;
  const value = await FX.noiseFloor(path, start, len, signal);
  rememberMeasure(key, value);
  return value;
}
async function measuredLoudness(path: string, input: string[], af: string, signal?: AbortSignal) {
  let st;
  try { st = statSync(path); } catch { return FX.loudness(input, af, signal); }
  const key = JSON.stringify(["loud", path, st.size, st.mtimeMs, input, af]);
  if (measureCache.has(key)) return measureCache.get(key)!;
  const value = await FX.loudness(input, af, signal);
  rememberMeasure(key, value);
  return value;
}
// The graph travels in one argv element (ffmpeg < 7 has no file form). What the OS caps, per platform: linux one argument (MAX_ARG_STRLEN 128 KiB, so the filter alone against 120000);
// win32 the whole command line (32767 chars, so the joined argv against 30000); the others (darwin, the BSDs) all args plus the environment (ARG_MAX 1 MiB, so the joined argv against 900000, leaving ~148 KB for the environment).
const ARGV_LIMITS: Record<string, { of: "filter" | "command"; max: number }> = { linux: { of: "filter", max: 120000 }, win32: { of: "command", max: 30000 }, other: { of: "command", max: 900000 } };
const STEREO = "aformat=sample_fmts=fltp:channel_layouts=stereo";

// volume='expr':eval=frame holds one gain per audio frame (decoder frames are 85-93 ms). The duck ramp is linear in amplitude, so its dB error is steep near the ramp's end:
// 256 samples (5.3 ms) keep the music within 0.25 dB of the ducked level in the first 30 ms of the voice (worst of 7 onset offsets; 128: 0.10, 480: 1.07, 1024: 4.0 dB)
// and a fast keyframe drop within 0.02 dB (1024: 9.4 dB). Cost, user CPU on 85 voice intervals x 4 music clips vs unframed: n=128 +15%, n=256 +7%, n=480 +4..11% (within noise). Only chains with such an expression use it.
const EVAL_FRAME = "asetnsamples=n=256:p=0", REFRAME = "asetnsamples=n=4096:p=0"; // REFRAME: back to decoder-sized frames so amix does not poll its inputs every 256 samples
export function kfExpr(kfs: any[], v = "t"): string {
  const pts = parseKfs(kfs), tail = `${pts[pts.length - 1][1]}`;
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

interface Win { base: number; w0: number; w1: number; gain: number; track: Track }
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
  return m;
}

/** Every enabled clip on an unmuted track, compound clips flattened into parent-time clips (audio needs speed 1). */
function* flatClips(tracks: Track[], w?: Win): Generator<{ track: Track; clip: Clip; gain: number }> {
  for (const t of tracks) {
    if (t.muted) continue;
    const track = w ? { ...w.track, ...t } : t, gain = (w?.gain ?? 1) * Number(t.volume ?? 1);
    for (const c0 of t.clips) {
      if (c0.enabled === false) continue;
      const c = mapClip(c0, w);
      if (!c) continue;
      if (c.type !== "compound") { yield { track, clip: c, gain }; continue; }
      if (c.muted || isRetimed(c) || !Array.isArray(c.tracks)) continue;
      const w0 = parseTime(c.in ?? 0);
      yield* flatClips(c.tracks, { base: parseTime(c.start ?? 0), w0, w1: w0 + parseTime(c.duration), gain: gain * Number(c.volume ?? 1), track });
    }
  }
}

export function audioSources(tl: Timeline) {
  const out: { track: Track; clip: Clip; path: string; volume: number }[] = [];
  for (const { track, clip: c, gain } of flatClips(tl.tracks)) {
    if (!hasSound(c, tl.assets)) continue;
    const a = tl.assets[c.asset], vol = Number(c.volume ?? 1) * gain;
    if (vol > 0) out.push({ track, clip: c, path: c._stem ?? a.path, volume: vol }); // _stem: the separated stem (ops-vision attachPrepared/attachStems)
  }
  return out;
}

/** The spans voice/dialogue clips cover: what ducking ducks against. */
export function voiceSpans(tl: Timeline): [number, number][] {
  const out: [number, number][] = [];
  for (const { track: tr, clip: c } of flatClips(tl.tracks))
    if ((tr.role === "voice" || tr.role === "dialogue") && (c.type === "audio" || c.type === "video")) { const s = parseTime(c.start ?? 0); out.push([s, s + parseTime(c.duration)]); }
  return out;
}

/** A ramped clip's output span cut into runs of whole picture frames (<= 4 s) that one constant rate reproduces: at every frame the run's linear map is within 1/4 frame
 *  of the curve render.ts follows, in output time (the source-time gap divided by the slowest local speed in the run), so sound and picture drift apart by at most that.
 *  Source seconds are clip-local (from `in`); `n` is the run's length in output samples. */
function rampRuns(kfs: any[], dur: number, fps: number, sr: number) {
  const nf = Math.max(1, Math.ceil(dur * fps - 1e-9)), xs = Array.from({ length: nf + 1 }, (_, j) => Math.min(dur, j / fps)), U = speedSampler(kfs, dur), us = xs.map((x) => U(x)), tol = 0.25 / fps;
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

/** `signal` stops the running ffmpeg and rejects with signal.reason. */
export async function buildAudio(tl: Timeline, outWav: string, t0 = 0, t1?: number, signal?: AbortSignal): Promise<string> {
  (await needFfmpeg());
  resolve(tl);
  const T = Math.max(0.04, totalDuration(tl));
  t1 ??= T;
  const sr = Number(tl.settings.sample_rate ?? 48000), fps = Number(tl.settings.fps);
  const srcs = audioSources(tl);
  const maxFade = Math.round(Number(tl.settings.cut_crossfade_ms ?? CUT_CROSSFADE_MS) * sr / 1000);
  const heads: number[] = [], tails: [offset: number, length: number, sourceLimit: number][] = [];
  if (maxFade > 1) {
    const starts = new Map<Track, Map<string, number[]>>();
    const key = (s: typeof srcs[number], r: RemovedRange) =>
      JSON.stringify([s.path, s.clip.asset, s.clip.cut_ranges!.group, r[0], r[1]]);
    for (const [i, s] of srcs.entries()) {
      const c = s.clip;
      if (c.fade_in || c.cut_ranges?.head?.[2] !== "seam") continue;
      const r = cutEdge(c, "head", parseTime(c.in ?? 0));
      if (!r) continue;
      let track = starts.get(s.track);
      if (!track) starts.set(s.track, track = new Map());
      const k = key(s, r), peers = track.get(k);
      if (peers) peers.push(i); else track.set(k, [i]);
    }
    if (starts.size) for (const [i, s] of srcs.entries()) {
      const l = s.clip, track = starts.get(s.track);
      if (!track || l.fade_out || l.cut_ranges?.tail?.[2] !== "seam") continue;
      const speed = Number(l.speed ?? 1), dur = parseTime(l.duration);
      const from = cutEdge(l, "tail", parseTime(l.in ?? 0) + dur * speed);
      if (!from) continue;
      const leftStart = parseTime(l.start ?? 0), end = leftStart + dur;
      for (const j of track.get(key(s, from)) ?? []) {
        if (i === j || heads[j]) continue;
        const r = srcs[j].clip, seam = parseTime(r.start ?? 0);
        if (!nearCut(end, seam)) continue;
        const n = Math.min(maxFade, Math.floor((from[1] - from[0]) / speed * sr), Math.floor(parseTime(r.duration) * sr / 2));
        if (n <= 1) continue;
        heads[j] = n;
        tails[i] = [Math.round(seam * sr) - Math.round(leftStart * sr), n, from[1]];
        break;
      }
    }
  }
  const voice = voiceSpans(tl).sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of voice) { const l = merged[merged.length - 1]; if (l && s - l[1] < 0.5) l[1] = Math.max(l[1], e); else merged.push([s, e]); }
  const args = ["-v", "error", "-y", "-nostdin"];
  const graph: string[] = [], labels: string[] = [];
  // gain 1 outside the voice intervals; only intervals within a ramp of [from, to] matter, so a clip is not charged for the whole project's intervals
  const duck = (track: Track, from = -Infinity, to = Infinity) => {
    const r = 0.25, near = merged.filter(([a0, a1]) => a1 + r > from && a0 - r < to);
    if (!track.duck || !near.length || track.role === "voice" || track.role === "dialogue") return [];
    const g = 10 ** (Number(track.duck) / 20);
    const terms = near.map(([a0, a1]) => `clip(min((t-${(a0 - r).toFixed(3)})/${r},(${(a1 + r).toFixed(3)}-t)/${r}),0,1)`);
    const maxOf = (xs: string[]): string => (xs.length === 1 ? xs[0] : `max(${maxOf(xs.slice(0, xs.length >> 1))},${maxOf(xs.slice(xs.length >> 1))})`); // balanced: ffmpeg rejects expressions nested ~100 deep
    return [EVAL_FRAME, `volume='1-${(1 - g).toFixed(4)}*${maxOf(terms)}':eval=frame`, REFRAME];
  };
  const bus = (track: Track) => [...FX.eqFilters(track.eq), ...FX.compressorFilter(track.compressor), ...FX.panFilter(track.pan)];
  const buses = new Map<Track, string[]>(); // tracks with bus processing -> their clip labels
  const buildClip = async (s: typeof srcs[number], i: number): Promise<{ input: string[]; lines: string[]; onBus: boolean; track: Track }> => {
    const c = s.clip, tr = s.track;
    const fx = (k: (typeof FX.PER_CLIP_KEYS)[number]) => c[k] ?? tr[k];
    const period = c.loop ? soundPeriod(tl, c) : null; // the picture's length for a video and its detached audio; null: the container loops in the demuxer
    const input = [...(c.loop && period === null ? ["-stream_loop", "-1"] : []), ...inp(s.path)];
    const speed = Number(c.speed ?? 1) || 1, cin = parseTime(c.in ?? 0), dur = parseTime(c.duration), start = parseTime(c.start ?? 0);
    // a ramped clip follows keyframes.speed alone (as render.ts does; `speed` is not read); the runs rebuild its time map before the chain below
    // reversed, the segment is duration*speed long whatever the ramp consumes: render.ts reads that segment backwards
    const runs = c.keyframes?.speed ? rampRuns(c.keyframes.speed, dur, fps, sr) : null, span = runs && !c.reverse ? runs[runs.length - 1].u1 : c._span ?? dur * speed;
    const headFade = heads[i], tailFade = tails[i], at = Math.round(start * sr);
    // one period cut or padded to N samples, then looped in source time (before atempo); a clip that never wraps skips it. Memory follows the period, not the clip (10 min is ~130 MB)
    const per = period === null ? 0 : Math.round(period * sr);
    const wrap = per > 0 && cin + span > period! + 1e-6 ? [`aresample=${sr}`, `atrim=end_sample=${per}`, `apad=whole_len=${per}`, `aloop=loop=-1:size=${per}`, "asetpts=PTS-STARTPTS"] : [];
    // first_pts=0: a sound that starts after 0 s in its file keeps that lead-in as silence (atrim + the rebase below would play it early); the separated stems are made the same way
    const trim = `atrim=start=${cin}:duration=${span}`;
    const base = ["aresample=first_pts=0", ...wrap, trim, "asetpts=PTS-STARTPTS", ...(c.reverse ? ["areverse"] : [])];
    const tempo = runs ? [] : atempo(speed);
    const head = [...base, ...tempo, `aresample=${sr}`, STEREO]; // the plain source span: what denoise and normalize measure (a ramp changes neither level nor noise floor)
    const ch = [...head];
    if (fx("pitch")) ch.push("apad=pad_dur=0.1", ...FX.pitchFilters(fx("pitch"), sr), `atrim=duration=${dur}`); // padding lets atempo flush the clip's last samples
    const dn = FX.denoiseStrength(fx("denoise"));
    if (dn) {
      const floor = await measuredFloor(s.path, cin, span, signal);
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
    // Opposing qsin ramps + the existing amix are a sample-aligned acrossfade. The outgoing handle plays after the cut under the incoming clip; neither clip moves.
    if (tailFade) {
      const [seam, n, limit] = tailFade, end = seam + n;
      // atempo can flush short on its last window. Give it removed source for lookahead, then keep only the exact output samples of the seam.
      const lookahead = tempo.length ? 0.125 : 0;
      ch[ch.indexOf(trim)] = `atrim=start=${cin}:duration=${Math.min(limit - cin, (end / sr + lookahead) * speed)}`;
      if (fx("pitch")) ch[ch.indexOf(`atrim=duration=${dur}`)] = `atrim=end_sample=${end}`;
      ch.push(`apad=whole_len=${end}`, `atrim=end_sample=${end}`, `afade=t=out:ss=${seam}:ns=${n}:curve=qsin`);
    }
    if (headFade) ch.push(`afade=t=in:ss=0:ns=${headFade}:curve=qsin`);
    // adelay stamps its lead-in silence from an unset pts when its first input frame is late (an in-point > 0 drops the first decoded frames), so a later atrim or amix drops it: restamp by sample count
    ch.push(`adelay=${at}S:all=1`, "asetpts=N/SR/TB");
    const onBus = bus(tr).length > 0;
    if (!onBus) ch.push(...duck(tr, start, tailFade ? start + (tailFade[0] + tailFade[1]) / sr : start + dur));
    const lines: string[] = [];
    if (!runs) lines.push(`[${i}:a]${ch.join(",")}[a${i}]`);
    else { // one varispeed run per label: the source span at the run's average rate, cut or padded to its exact sample count so the seams never accumulate
      // the stream goes to `sr` first (asetrate relabels samples, so it needs the project rate), is trimmed to the span once, and asegment hands each frame to exactly one run
      const N = runs.length, cuts: number[] = [];
      runs.slice(1).forEach((r) => cuts.push(Math.max((cuts[cuts.length - 1] ?? 0) + 1, Math.round(r.u0 * sr))));
      lines.push(`[${i}:a]aresample=${sr},${base.join(",")}${N > 1 ? `,asegment=samples=${cuts.join("|")}${runs.map((_, k) => `[r${i}_${k}]`).join("")}` : `[r${i}_0]`}`);
      runs.forEach((r, k) => {
        const rate = Math.round(sr * (r.u1 - r.u0) / r.len);
        lines.push(`[r${i}_${k}]asetpts=PTS-STARTPTS,asetrate=${rate},aresample=${sr},${STEREO},apad=whole_len=${r.n},atrim=end_sample=${r.n}[q${i}_${k}]`);
      });
      lines.push(`${runs.map((_, k) => `[q${i}_${k}]`).join("")}concat=n=${N}:v=0:a=1[m${i}]`, `[m${i}]${ch.slice(head.length).join(",")}[a${i}]`);
    }
    return { input, lines, onBus, track: tr };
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
  for (const [i, clip] of clips.entries()) {
    args.push(...clip.input);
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
  if (labels.length) graph.push(`${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0,apad=whole_dur=${T},atrim=0:${T}[out]`);
  else { args.push("-f", "lavfi", "-i", `anullsrc=r=${sr}:cl=stereo`); graph.push(`[0:a]atrim=0:${T}[out]`); }
  const raw = outWav + ".raw.wav", argv = [...args, "-filter_complex", graph.join(";"), "-map", "[out]", "-ac", "2", "-ar", String(sr), "-c:a", "pcm_f32le", raw];
  const { of, max } = ARGV_LIMITS[process.platform] ?? ARGV_LIMITS.other, size = of === "filter" ? argv[argv.indexOf("-filter_complex") + 1].length : argv.join(" ").length;
  if (size > max) {
    const ids = srcs.filter((x) => x.clip.keyframes?.speed).map((x) => x.clip.id);
    throw new EditError(`the audio mix is too large for one ffmpeg command (${size} chars, limit ${max})${ids.length ? `; speed-ramped clips: ${ids.join(", ")}` : ""}`, "too_complex",
      ids.length ? "use fewer speed keyframes or split the clip, then ramp each part" : "split the timeline into shorter renders, or use fewer clips");
  }
  try {
    let r = await run("ffmpeg", argv, { signal });
    if (r.status !== 0) throw new EditError(`audio mix failed: ${r.stderr.trim().slice(-600)}`, "audio_failed");
    const post: string[] = [];
    const lufs = tl.settings.loudness === undefined ? -14 : tl.settings.loudness;
    if (lufs !== null && labels.length) {
      const target = `I=${Number(lufs)}:TP=-1.5:LRA=11`;
      const m = await run("ffmpeg", ["-v", "info", "-nostdin", ...inp(raw), "-af", `loudnorm=${target}:print_format=json`, "-f", "null", "-"], { signal });
      const js = m.stderr.match(/\{[^{}]*\}/g);
      const meas = js ? JSON.parse(js[js.length - 1]) : null;
      if (meas && meas.input_i !== "-inf" && Number(meas.input_i) > -70)
        post.push(`loudnorm=${target}:measured_I=${meas.input_i}:measured_TP=${meas.input_tp}:measured_LRA=${meas.input_lra}:measured_thresh=${meas.input_thresh}:offset=${meas.target_offset}:linear=true,aresample=${sr}`);
    }
    post.push(`atrim=start=${t0}:end=${t1},asetpts=PTS-STARTPTS`);
    r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(raw), "-af", post.join(","), "-ac", "2", "-ar", String(sr), "-c:a", "pcm_s16le", outWav], { signal });
    if (r.status !== 0) throw new EditError(`audio loudness pass failed: ${r.stderr.trim().slice(-600)}`, "audio_failed");
  } finally {
    try { unlinkSync(raw); } catch { /* ignore */ }
  }
  return outWav;
}
