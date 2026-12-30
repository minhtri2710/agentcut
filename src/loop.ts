// The loop point: where the finished video, or a clip with loop=true, starts over. Frames on both sides of the join are drawn by the renderer and the join's
// picture difference is set against the ordinary change from one frame to the next beside it; the sound is the render's own mix, mastered to the project's
// loudness, then encoded and decoded as an .mp4 carries it, so what the listener gets (and what the encoder does at its ends) is what is measured.
import { createCanvas } from "@napi-rs/canvas";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { audioSources, buildAudio } from "./audio.ts";
import { inp } from "./ffinput.ts";
import { FORMATS } from "./formats.ts";
import { type Clip, clipDur, clipEnd, clipStart, EditError, hasSound, parseTime, soundPeriod, sourceLen, type Timeline, totalDuration } from "./model.ts";
import { run } from "./proc.ts";
import { Renderer, renderTiles } from "./render.ts";
import { removeTemp, scratchDir } from "./safe-write.ts";

/** the frames measured: this wide, and this many on each side of the join */
const WIDE = 160, SIDE = 6, BLOCK = 16;
/** picture: mean grey difference (0..255) under FLOOR is the same picture; a join over JUMP times the ordinary change is a jump */
export const FLOOR = 2, JUMP = 2.2, STILL = 0.25, MOVING = 4;
/** a side is black under this share of pixels over BRIGHT, faded under this share of the light 0.5 s further in */
const DARK = 0.03, BRIGHT = 24, FADED = 0.6, INSIDE = 0.5;
/** sound: a click is a second difference at the join over CLICK times the largest beside it and over CLICK_FLOOR (of full scale) */
export const CLICK = 2, CLICK_FLOOR = 0.02, LEVEL_DB = 12, GAP = 0.15;
const SIDE_SOUND = 0.1, CLICK_WINDOW = 0.05, SILENT = 0.001, TILE = 360;
/** seconds mixed on each side of a looped clip's wrap to see whether the whole mix is worth making */
const SCREEN = 2;

export interface PictureJoin { difference: number; ordinary: number; local_difference: number; local_ordinary: number; first_light: number; last_light: number; inside_first_light: number; inside_last_light: number }
export interface SoundJoin { step: number; beside: number; level_before_db: number; level_after_db: number; typical_db: number; silence_ms: number; tail_ms?: number }
export interface LoopPoint { id?: string; t: number; picture?: PictureJoin; sound?: SoundJoin; unchecked?: string; image?: Buffer }
export interface LoopFinding {
  type: string; t: number; id?: string; message: string; hint: string; confidence: number;
  basis: Record<string, number | string>; limits: string; fix?: { ops: Record<string, unknown>[]; label: string };
}

const r1 = (x: number) => Math.round(x * 10) / 10, r3 = (x: number) => Math.round(x * 1000) / 1000, clamp = (x: number) => Math.min(0.95, Math.max(0.3, x));
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[xs.length >> 1] : 0);

interface Grey { px: Float32Array; w: number; h: number }
/** mean absolute difference of the whole picture, and of its most changed block (a small thing that jumps moves the block, not the whole) */
function differ(a: Grey, b: Grey): [number, number] {
  let all = 0, most = 0;
  for (let y0 = 0; y0 < a.h; y0 += BLOCK) for (let x0 = 0; x0 < a.w; x0 += BLOCK) {
    let sum = 0, n = 0;
    for (let y = y0; y < Math.min(a.h, y0 + BLOCK); y++) for (let x = x0; x < Math.min(a.w, x0 + BLOCK); x++, n++) sum += Math.abs(a.px[y * a.w + x] - b.px[y * a.w + x]);
    all += sum; most = Math.max(most, sum / n);
  }
  return [all / (a.w * a.h), most];
}
const light = (g: Grey) => g.px.reduce((s, v) => s + v, 0) / g.px.length / 255;
const black = (g: Grey) => g.px.reduce((s, v) => s + (v > BRIGHT ? 1 : 0), 0) / g.px.length < DARK;

/** The join where the frames before `cut` meet the frames from `first` on (frame indices at the project's rate): for the finished video the last frames and
 *  the first, for a looped clip the frames on both sides of its wrap. */
async function pictureJoin(tl: Timeline, fps: number, ends: number, starts: number, frames: number, signal?: AbortSignal): Promise<PictureJoin> {
  const k = Math.max(1, Math.min(SIDE, Math.floor(frames / 2))), inside = Math.round(INSIDE * fps);
  const range = (from: number) => Array.from({ length: k }, (_, i) => from + i);
  const before = range(ends - k), after = range(starts), innerBefore = Math.max(0, ends - 1 - inside), innerAfter = Math.min(frames - 1, starts + inside);
  const r = new Renderer(structuredClone(tl), Math.min(1, WIDE / tl.settings.width)), got = new Map<number, Grey>();
  try {
    for (const i of [...new Set([...before, ...after, innerBefore, innerAfter])].sort((a, b) => a - b)) {
      signal?.throwIfAborted();
      const rgba = (await r.frame(i / fps)).getContext("2d").getImageData(0, 0, r.W, r.H).data, px = new Float32Array(r.W * r.H);
      for (let p = 0; p < px.length; p++) px[p] = 0.2126 * rgba[4 * p] + 0.7152 * rgba[4 * p + 1] + 0.0722 * rgba[4 * p + 2];
      got.set(i, { px, w: r.W, h: r.H });
    }
  } finally { await r.close(); }
  const steps = (list: number[]) => list.slice(1).map((i, n) => differ(got.get(list[n])!, got.get(i)!));
  const a = steps(before), b = steps(after), of = (j: 0 | 1) => Math.max(median(a.map((s) => s[j])), median(b.map((s) => s[j])));
  const last = got.get(ends - 1)!, first = got.get(starts)!, [difference, local] = differ(last, first);
  const dim = (g: Grey) => (black(g) ? 0 : light(g));
  return { difference: r1(difference), ordinary: r1(of(0)), local_difference: r1(local), local_ordinary: r1(of(1)),
    first_light: r3(dim(first)), last_light: r3(dim(last)), inside_first_light: r3(dim(got.get(innerAfter)!)), inside_last_light: r3(dim(got.get(innerBefore)!)) };
}

/** interleaved stereo float samples of a file */
async function samples(file: string, dir: string, sr: number, signal?: AbortSignal): Promise<Float32Array> {
  const raw = join(dir, "pcm.f32");
  const r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(file), "-map", "0:a", "-ac", "2", "-ar", String(sr), "-f", "f32le", raw], { signal });
  if (r.status !== 0) throw new EditError(`could not read the mixed sound: ${r.stderr.slice(-300)}`, "audio_failed");
  const b = readFileSync(raw);
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength >> 2).slice();
}

const db = (x: number) => r1(Math.max(-90, 20 * Math.log10(x || 1e-9)));
const rms = (x: Float32Array, from: number, to: number) => {
  let s = 0;
  for (let i = from * 2; i < to * 2; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, (to - from) * 2));
};

/** The join between sample frame `end` - 1 of `x` and sample frame `start` */
function soundJoin(x: Float32Array, sr: number, end: number, start: number): SoundJoin {
  const n = x.length / 2, side = Math.min(Math.round(SIDE_SOUND * sr), end, n - start), w = Math.min(Math.round(CLICK_WINDOW * sr), end, n - start);
  // the two sides laid end to end, as a player that loops plays them
  const y = new Float32Array(4 * w);
  y.set(x.subarray((end - w) * 2, end * 2), 0); y.set(x.subarray(start * 2, (start + w) * 2), 2 * w);
  let step = 0, beside = 0;
  for (let i = 1; i < 2 * w - 1; i++) for (let c = 0; c < 2; c++) {
    const d = Math.abs(y[2 * (i + 1) + c] - 2 * y[2 * i + c] + y[2 * (i - 1) + c]);
    if (i >= w - 2 && i <= w + 1) step = Math.max(step, d); else beside = Math.max(beside, d);
  }
  let quietEnd = 0, quietStart = 0;
  const quiet = (i: number) => Math.abs(x[2 * i]) < SILENT && Math.abs(x[2 * i + 1]) < SILENT;
  while (quietEnd < end && quiet(end - 1 - quietEnd)) quietEnd++;
  while (start + quietStart < n && quiet(start + quietStart)) quietStart++;
  const block = Math.round(SIDE_SOUND * sr), levels: number[] = [];
  for (let i = 0; i + block <= n; i += block) levels.push(rms(x, i, i + block));
  return { step: r3(step), beside: r3(beside), level_before_db: db(rms(x, end - side, end)), level_after_db: db(rms(x, start, start + side)), typical_db: db(median(levels)),
    silence_ms: Math.round(((quietEnd + quietStart) / sr) * 1000) };
}

/** The finished video's sound join in the decoded samples of an .mp4 holding `programme` sample frames of it. A decoder may keep the padding the AAC encoder adds
 *  after the last sample, and a player may or may not play it, so both ends are judged and the worse click is reported; padding played is silence before the start. */
export function finishedJoin(x: Float32Array, sr: number, programme: number): SoundJoin {
  const n = x.length / 2, cut = soundJoin(x, sr, Math.min(n, programme), 0);
  if (n <= programme) return { ...cut, tail_ms: r1(((n - programme) / sr) * 1000) };
  const padded = soundJoin(x, sr, n, 0), clicks = (j: SoundJoin) => (j.step > CLICK_FLOOR ? j.step / Math.max(j.beside, 0.001) : 0), worse = clicks(padded) > clicks(cut) ? padded : cut;
  return { ...cut, step: worse.step, beside: worse.beside, silence_ms: padded.silence_ms, tail_ms: r1(((n - programme) / sr) * 1000) };
}

const PICTURE_LIMITS = "compares 160 px grey frames on both sides of the join with the change from frame to frame within 0.2 s of it: a cut or a fade that is meant reads the same as a mistake; a slip of one frame in slow or grainy footage is usually not told apart";
const SOUND_LIMITS = "measures the whole mix as an .mp4 carries it (AAC, after loudness mastering; with and without the encoder's padding at the end, tail_ms as this ffmpeg decodes it), so sound played over the join can cover it, with nothing added between the two sides; a player or an app may add its own gap, fade or re-encode, which cannot be measured here";

/** Fades of `seconds` on the clips that sound at the two ends of the finished video, as one batch */
function clickFix(tl: Timeline, T: number): LoopFinding["fix"] | undefined {
  const ops: Record<string, unknown>[] = [];
  let refused = false;
  for (const { clip: c } of audioSources(tl)) {
    const set = { ...(Math.abs(clipEnd(c) - T) < 0.05 && !c.fade_out && { fade_out: 0.02 }), ...(clipStart(c) < 0.05 && !c.fade_in && { fade_in: 0.02 }) };
    const track = tl.tracks.find((tr) => tr.clips.some((x) => x.id === c.id));
    if (!Object.keys(set).length || !track) continue;
    if (track.locked) refused = true; // fading the others alone would leave the click
    else ops.push({ op: "update_clip", id: c.id, set });
  }
  return ops.length && !refused ? { ops, label: "20 ms fades on " + ops.map((o) => o.id).join(", ") } : undefined;
}

/** The findings of one join. `clip`: the looped clip it belongs to, none for the finished video. */
export function judge(p: LoopPoint, tl: Timeline, T: number, beats: number[] = []): LoopFinding[] {
  const out: LoopFinding[] = [], where = p.id ? `where ${p.id} starts over (${p.t.toFixed(2)}s)` : "at the loop point (the last frame back to the first)";
  const add = (f: Omit<LoopFinding, "t" | "id">) => out.push({ ...f, t: p.t, ...(p.id && { id: p.id }) });
  const g = p.picture;
  if (g) {
    for (const [side, at, inner] of [["last", g.last_light, g.inside_last_light], ["first", g.first_light, g.inside_first_light]] as const) {
      if (!(inner > 0 && at < FADED * inner)) continue;
      const edge = !p.id ? tl.tracks.filter((tr) => !tr.locked).flatMap((tr) => tr.clips).find((c) => (side === "last" ? c.exit && Math.abs(clipEnd(c) - T) < 0.05 : c.enter && clipStart(c) < 0.05)) : undefined;
      const field = side === "last" ? "exit" : "enter";
      add({ type: "loop_black", confidence: at === 0 ? 0.95 : r1(clamp(1 - at / inner)), message: `the ${side} frame ${at === 0 ? "is black" : `is faded (${Math.round((at / inner) * 100)}% of the light 0.5 s further in)`}: it shows as a dip ${where}`,
        hint: p.id ? "a loop goes back to the start of the file: use a file without the fade, or set loop=false" : `remove the fade at the ${side === "last" ? "end" : "start"} (the clip's ${field}, a dip transition or opacity keyframes)`,
        basis: { light: at, inside: inner, faded_under: FADED }, limits: "reads mean light of the whole picture: a dark last shot on purpose is found too",
        ...(edge && { fix: { ops: [{ op: "update_clip", id: edge.id, set: { [field]: null } }], label: `update_clip ${edge.id} ${field}=null` } }) });
    }
    const jumped = (d: number, o: number) => d > FLOOR && d > JUMP * Math.max(o, FLOOR / JUMP);
    const whole = jumped(g.difference, g.ordinary), local = jumped(g.local_difference / 3, g.local_ordinary / 3);
    // a black or faded end makes the two frames differ by itself: it is reported as that, not also as a jump
    if (out.some((f) => f.type === "loop_black")) { /* said above */ } else if (whole || local) {
      const [d, o] = whole ? [g.difference, g.ordinary] : [g.local_difference, g.local_ordinary];
      add({ type: "loop_picture_jump", confidence: r1(clamp(0.45 + d / Math.max(o, 1) / 20)), message: `the picture jumps ${where}: it changes ${d} of 255${whole ? "" : " in one part"}, where one frame to the next changes ${o}`,
        hint: p.id ? "a loop goes back to the start of the file, whatever the clip's in-point: use a file that ends where it starts, or set loop=false" : "end on the frame just before the opening picture (trim_clip the last or the first clip), or bring the opening shot back at the end",
        basis: { difference: g.difference, ordinary: g.ordinary, local_difference: g.local_difference, local_ordinary: g.local_ordinary, floor: FLOOR, times: JUMP }, limits: PICTURE_LIMITS });
    } else if (g.ordinary >= MOVING && g.difference < STILL * g.ordinary) {
      add({ type: "loop_picture_repeat", confidence: 0.5, message: `the picture holds still for a frame ${where}: the last frame repeats the first while the rest moves`,
        hint: p.id ? "use a file without its last frame, which repeats the first" : "end one frame earlier (trim_clip the last clip by one frame)",
        basis: { difference: g.difference, ordinary: g.ordinary, under: STILL }, limits: PICTURE_LIMITS });
    }
  }
  const s = p.sound;
  if (s) {
    if (s.step > CLICK_FLOOR && s.step > CLICK * s.beside) {
      const fix = p.id ? undefined : clickFix(tl, T);
      add({ type: "loop_click", confidence: r1(clamp(0.4 + Math.log10(s.step / Math.max(s.beside, 0.001)) / 2)), message: `the sound clicks ${where}: a step of ${s.step} of full scale, against ${s.beside} beside it`,
        hint: p.id ? "use a source whose end meets its start (a whole number of bars or a fade at both ends of the file)" : "give the clips at both ends a fade of a few milliseconds (fade_in, fade_out)",
        basis: { step: s.step, beside: s.beside, times: CLICK, floor: CLICK_FLOOR }, limits: SOUND_LIMITS, ...(fix && { fix }) });
    }
    const low = Math.min(s.level_before_db, s.level_after_db), high = Math.max(s.level_before_db, s.level_after_db);
    const gap = s.silence_ms > GAP * 1000 && s.typical_db > -50;
    // a side counts as dropped when it is under the other one and under what the material usually is: the space between two beats or words is not
    const drop = high > -40 && high - low > LEVEL_DB && s.typical_db - low > LEVEL_DB, dip = s.typical_db > -40 && s.typical_db - high > LEVEL_DB;
    if (gap || drop || dip) {
      add({ type: "loop_level", confidence: gap ? 0.8 : 0.5, message: gap ? `the sound stops for ${s.silence_ms} ms ${where}` : `the sound level changes ${where}: ${s.level_before_db} dBFS before, ${s.level_after_db} dBFS after (typically ${s.typical_db})`,
        hint: "shorten the fades and the silence at both ends, or let the music run through both (a level that matches at the two ends)",
        basis: { before_db: s.level_before_db, after_db: s.level_after_db, typical_db: s.typical_db, silence_ms: s.silence_ms, step_db: LEVEL_DB, gap_ms: GAP * 1000 },
        limits: "levels of the 100 ms on each side: speech that ends on a pause or a soft opening is found too. " + SOUND_LIMITS });
    }
  }
  const inside = beats.filter((b) => b >= 0 && b < T);
  if (!p.id && inside.length >= 4) {
    const beat = median(inside.slice(1).map((b, i) => b - inside[i])), across = T - inside[inside.length - 1] + inside[0], n = Math.max(1, Math.round(across / beat)), off = Math.abs(across - n * beat);
    if (beat > 0 && off > Math.max(0.2 * beat, 0.05)) add({ type: "loop_off_beat", confidence: 0.5, message: `the music loses the beat at the loop point: ${across.toFixed(2)}s from its last beat to its first, where a beat is ${beat.toFixed(2)}s`,
      hint: "make the video a whole number of beats long: trim the last clip so that it ends one beat after the last one",
      basis: { across: r3(across), beat: r3(beat), off: r3(off) }, limits: "beats are estimated from the music: a free tempo, or a bar counted from another beat, is not judged" });
  }
  return out;
}

/** The two frames at the join side by side, the last one left of the first */
async function joinImage(tl: Timeline, fps: number, ends: number, starts: number, signal?: AbortSignal): Promise<Buffer> {
  const [a, b] = await renderTiles(tl, [(ends - 1) / fps, starts / fps], TILE, false, signal);
  const gap = 8, cv = createCanvas(a.width + gap + b.width, a.height), ctx = cv.getContext("2d");
  ctx.fillStyle = "#ffd600"; ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.drawImage(a, 0, 0); ctx.drawImage(b, a.width + gap, 0);
  return cv.encode("jpeg", 88);
}

/** The sound of the finished video as an .mp4 carries it, mixed once for every join of one review; null when nothing sounds */
export interface Mix { x: Float32Array; sr: number; programme: number }
export async function renderedMix(tl: Timeline, root: string, signal?: AbortSignal): Promise<Mix | null> {
  if (!audioSources(tl).length) return null;
  const fps = Number(tl.settings.fps) || 30, seconds = Math.round(totalDuration(tl) * fps) / fps, sr = Number(tl.settings.sample_rate ?? 48000), dir = scratchDir(root, "render");
  try {
    const wav = join(dir, "mix.wav"), mp4 = join(dir, "mix.mp4");
    await buildAudio(structuredClone(tl), wav, 0, seconds, signal);
    const r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(wav), ...FORMATS[".mp4"].audio, "-t", seconds.toFixed(6), mp4], { signal });
    if (r.status !== 0) throw new EditError(`audio encode failed: ${r.stderr.slice(-300)}`, "encode_failed");
    return { x: await samples(mp4, dir, sr, signal), sr, programme: Math.round(seconds * sr) };
  } finally { await removeTemp(dir); }
}

/** The finished video's join. tl: resolved and ready to draw. */
export async function videoLoopPoint(tl: Timeline, mix: Mix | null, signal?: AbortSignal): Promise<LoopPoint> {
  const fps = Number(tl.settings.fps) || 30, n = Math.round(totalDuration(tl) * fps);
  if (n < 2) throw new EditError("the video is too short to have a loop point", "empty", "a loop point needs at least two frames");
  const out: LoopPoint = { t: r3((n - 1) / fps), picture: await pictureJoin(tl, fps, n, 0, n, signal), image: await joinImage(tl, fps, n, 0, signal) };
  if (mix) out.sound = finishedJoin(mix.x, mix.sr, mix.programme);
  return out;
}

/** The top-level clips with loop=true that play past their source's end, each with the time it first starts over (seconds of the clip) */
export function loopedClips(tl: Timeline): { clip: Clip; wrap: number; unchecked?: string }[] {
  const out: { clip: Clip; wrap: number; unchecked?: string }[] = [];
  for (const tr of tl.tracks) for (const c of tr.clips) {
    const a = c.asset ? tl.assets[c.asset] : undefined;
    if (!c.loop || c.freeze || c.enabled === false || !a || (c.type !== "video" && c.type !== "audio")) continue;
    const len = c.type === "video" ? sourceLen(a, "video") : soundPeriod(tl, c) ?? a.duration ?? 0;
    const ramp = !!c.keyframes?.speed, speed = Number(c.speed ?? 1) || 1, wrap = (len - parseTime(c.in ?? 0)) / speed;
    if (len > 0 && (ramp ? true : clipDur(c) > wrap + 1e-3 && clipStart(c) + wrap < totalDuration(tl) - 1e-3)) out.push({ clip: c, wrap, ...(ramp && { unchecked: "a speed ramp: the time it starts over is not worked out" }) });
  }
  return out;
}

/** Whether the render's mix around a looped clip's wrap could be a finding once mastered: the window is mixed without the loudness pass, which needs the whole
 *  programme, so the click floor is ten times lower (mastering may raise a quiet mix). A dip longer than the window is left to a loop check that was asked for. */
async function suspect(tl: Timeline, root: string, at: number, signal?: AbortSignal): Promise<boolean> {
  const sr = Number(tl.settings.sample_rate ?? 48000), from = Math.max(0, at - SCREEN), dir = scratchDir(root, "render");
  try {
    const wav = await buildAudio(structuredClone(tl), join(dir, "window.wav"), from, Math.min(totalDuration(tl), at + SCREEN), signal, { preroll: SCREEN, master: false });
    const x = await samples(wav, dir, sr, signal), cut = Math.round((at - from) * sr);
    if (cut <= 0 || cut >= x.length / 2) return false;
    const s = soundJoin(x, sr, cut, cut);
    return (s.step > CLICK * s.beside && s.step > CLICK_FLOOR / 10) || s.silence_ms > GAP * 1000
      || Math.max(s.level_before_db, s.level_after_db, s.typical_db) - Math.min(s.level_before_db, s.level_after_db) > LEVEL_DB;
  } finally { await removeTemp(dir); }
}

/** A looped clip's join: its picture alone and whole, so nothing laid over it is judged with it; its sound as the video plays it at that moment */
export async function clipLoopPoint(tl: Timeline, root: string, mix: () => Promise<Mix | null>, { clip: c, wrap, unchecked }: ReturnType<typeof loopedClips>[number], asked: boolean, signal?: AbortSignal): Promise<LoopPoint> {
  if (unchecked) return { id: c.id, t: r3(clipStart(c)), unchecked };
  const out: LoopPoint = { id: c.id, t: r3(clipStart(c) + wrap) };
  if (c.type === "video" && !tl.tracks.find((tr) => tr.clips.includes(c))?.hidden) {
    const fps = Number(tl.settings.fps) || 30, speed = Number(c.speed ?? 1) || 1, frames = Math.ceil((wrap + INSIDE + SIDE / fps) * fps), starts = Math.ceil(wrap * fps - 1e-6);
    const own = { id: c.id, type: c.type, asset: c.asset, start: 0, duration: frames / fps, in: c.in ?? 0, speed, loop: true, fit: "contain" } as Clip;
    const alone: Timeline = { ...tl, settings: { ...tl.settings, effects: [] }, markers: [], tracks: [{ id: "loop", kind: "video", clips: [own] }] as Timeline["tracks"] };
    out.picture = await pictureJoin(alone, fps, starts, starts, frames, signal);
    out.image = await joinImage(alone, fps, starts, starts, signal);
  }
  const heard = hasSound(c, tl.assets) && audioSources(tl).some((x) => x.clip.id === c.id);
  // unasked, the whole mix is made only when there is something to report: the picture, or a window of the mix that may hold a finding
  if (heard && (asked || judge(out, tl, totalDuration(tl)).length || await suspect(tl, root, clipStart(c) + wrap, signal))) {
    const m = await mix(), cut = m ? Math.round((clipStart(c) + wrap) * m.sr) : 0;
    if (m && cut > 0 && cut < m.x.length / 2) out.sound = soundJoin(m.x, m.sr, cut, cut);
  }
  return out;
}
