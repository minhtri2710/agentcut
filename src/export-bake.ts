// The baking hand-off (export_timeline bake=true): what FCPXML / OTIO cannot carry is rendered to media files beside the project file, so the finished edit
// looks and sounds like AgentCut's render; what they carry stays native and editable. It rewrites the timeline (rendered stretches and sounds in place of the
// parts not carried) and hands that to the exporter of export.ts, so whatever is still not carried is still listed in skipped / approximated.
//
// Picture and sound are decided apart, from the findings of notCarried. Picture: on each track only the frames that need it are rendered (a clip with a
// finding, a transition the format has no form for), on transparency; the clips around keep their place, trimmed to the frames left. What needs the
// picture under it (blend modes, effects on the whole video) is rendered from the whole timeline and laid on top of the clips it covers, which stay
// below it. Sound: a clip whose sound is not carried gets a WAV of its own, mixed by buildAudio from the whole timeline (ducking and crossfades as in the render).
import { existsSync, lstatSync, readFileSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { audioSources, buildAudio } from "./audio.ts";
import { loadCanvas } from "./canvas.ts";
import { conversionOf } from "./color.ts";
import { renderVideo } from "./encode.ts";
import { exportFcpxml, exportOtio, exportTimeline, notCarried, rateOf, type Skipped } from "./export.ts";
import { inp } from "./ffinput.ts";
import {
  allClips, type Asset, type Clip, clipDur, clipStart, type Dict, EditError, isOpaqueClip, parseColor, parseTime, type Timeline, totalDuration, type Track, transitionOf, VISUAL_TYPES,
} from "./model.ts";
import { pairOps, playsFrom, transitionSpan } from "./pair.ts";
import { run } from "./proc.ts";
import { refuseSource } from "./project.ts";
import { commit, commitDir, createFile, lexists, liveTemp, removeTemp, scratchDir, stageDir } from "./safe-write.ts";

export interface Baked { file: string; clips: string[]; start_frame: number; end_frame: number; kind: "picture" | "composite" | "sound" | "background"; reasons: string[]; bytes?: number }
export interface BakeOpts {
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
  /** say what would be written, how large and how long, and write nothing */
  dryRun?: boolean;
  /** free bytes where the files go (a test's stand-in for a full disk) */
  free?: (dir: string) => number;
}

/** what stays free on the disk whatever the estimate says */
const RESERVE = 500e6;
/** file types the editors do not import */
const UNREAD = /\.(webm|mkv|gif|ogg|opus|webp|avif)$/i;
const ATTACHED = ["attach_to", "offset", "match_duration", "end_offset", "end_at", "until_end"];

interface Job extends Baked {
  asset: string;
  /** picture and composite: the timeline to draw */
  draw?: Timeline;
  /** sound: the clips heard in the file */
  only?: Set<string>;
}
interface Unit { a: number; b: number; clips: Clip[]; reasons: string[] }
interface Plan { timeline: Timeline; jobs: Job[]; notes: Skipped[]; limit: number; fps: number }

const diskFree = (dir: string) => { const s = statfsSync(dir); return s.bavail * s.bsize; };
const existing = (dir: string): string => (existsSync(dir) ? dir : existing(dirname(dir)));
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
const heard = (x: unknown) => Number(x ?? 1);

/** A name a person reads, legal on every OS (Windows reserves device names and refuses a trailing dot or space). */
function fileName(taken: Set<string>, label: string, ext: string) {
  let stem = label.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 60).replace(/[. ]+$/, "").trim() || "clip";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = "_" + stem;
  let name = stem + ext;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} ${n}${ext}`;
  taken.add(name.toLowerCase());
  return name;
}

/** The frames a picture of [start, end) seconds is on: those the renderer draws it in. */
const framesOf = (start: number, end: number, fps: number, limit: number): [number, number] => {
  const at = (t: number) => Math.max(0, Math.min(limit, Math.ceil(t * fps - 1e-6)));
  return [at(start), at(end)];
};

/** `from` minus the units, in order */
function without([a, b]: [number, number], units: Unit[]): [number, number][] {
  const left: [number, number][] = [];
  for (const u of units) {
    if (u.b <= a || u.a >= b) continue;
    if (u.a > a) left.push([a, u.a]);
    a = u.b;
  }
  if (a < b) left.push([a, b]);
  return left;
}

/** why the picture of a clip is not carried: the findings, and what the format carries but the editor would not show as the render does */
function pictureReasons(tl: Timeline, format: "fcpxml" | "otio", c: Clip, found: string[]) {
  const why = [...found], a = c.asset ? tl.assets[c.asset] : undefined;
  if (!a) return why;
  if (conversionOf(a)) why.push("HDR or wide gamut, converted as the render shows it");
  if (UNREAD.test(a.path ?? "")) why.push("a file type editors do not import");
  if (format === "otio" && a.width && a.height && Math.abs(a.width / a.height - tl.settings.width / tl.settings.height) > 1e-3) why.push("framing (OTIO carries no fit)");
  return why;
}

export function planBake(tl: Timeline, format: "fcpxml" | "otio", media: string, gain: number): Plan {
  const rate = rateOf(tl.settings.fps), fps = rate.fps, W = Number(tl.settings.width), H = Number(tl.settings.height);
  // the render draws round(duration x the project's fps) frames; times are frames of the exact NTSC rate from here on
  const limit = Math.round(totalDuration(tl) * Number(tl.settings.fps));
  const parts = notCarried(tl, format);
  const notes: Skipped[] = [], jobs: Job[] = [], names = new Set<string>();
  const assets: Record<string, Asset> = { ...tl.assets };
  const ids = new Set([...tl.tracks.map((t) => t.id), ...Array.from(allClips(tl.tracks), (c) => c.id), ...Object.keys(assets)]);
  const fresh = (base: string) => { let id = base; for (let n = 2; ids.has(id); n++) id = `${base}${n}`; ids.add(id); return id; };
  const job = (j: Omit<Job, "file" | "asset">, label: string, ext: string): Job => {
    const made: Job = { ...j, file: join(media, fileName(names, label, ext)), asset: fresh("baked") };
    const seconds = (j.end_frame - j.start_frame) / fps;
    assets[made.asset] = ext === ".wav" ? { path: made.file, kind: "audio", duration: seconds, has_audio: true, sample_rate: Number(tl.settings.sample_rate ?? 48000), channels: 2 }
      : ext === ".png" ? { path: made.file, kind: "image", width: W, height: H }
      : { path: made.file, kind: "video", duration: seconds, width: W, height: H, fps };
    jobs.push(made);
    return made;
  };
  const videoClip = (j: Job, name: string): Clip => ({ id: fresh(`${j.clips[0] ?? "composite"}~baked`), name, type: "video", asset: j.asset, start: j.start_frame / fps, duration: (j.end_frame - j.start_frame) / fps });

  const mi = tl.tracks.findIndex((t) => t.magnetic && (t.kind ?? "video") !== "audio");
  const sources = audioSources(tl);
  const opaque = parseColor(tl.settings.background ?? "#000000")[3] === 255;
  const settings: Dict = { ...tl.settings, fps: tl.settings.fps };
  delete settings.motion_blur; // every movement is rendered, blurred as the render blurs it
  const drawTimeline = (tracks: Track[], over: Dict): Timeline => ({
    ...tl, settings: { ...tl.settings, fps, duration: limit / fps, loudness: null, ...over }, markers: [],
    tracks: tracks.filter((t) => (t.kind ?? "video") !== "audio").map((t) => ({
      ...t, magnetic: false, muted: true,
      clips: t.clips.map((c) => { const x = { ...c }; for (const k of ATTACHED) delete x[k]; return x; }),
    })),
  });

  /** per top-level clip: where its picture ends up, so its sound can follow */
  const placed = new Map<string, { clip: Clip; whole: boolean }[]>();
  const video: { from: number; tracks: Track[] }[] = [];
  tl.tracks.forEach((tr, ti) => {
    if ((tr.kind ?? "video") === "audio") return;
    if (tr.hidden) { // not drawn: left as the exporter writes it
      const clips = tr.clips.map((c) => ({ ...c }));
      for (const c of clips) placed.set(c.id, [{ clip: c, whole: false }]);
      video.push({ from: ti, tracks: [{ ...tr, clips }] });
      return;
    }
    const span = (c: Clip) => framesOf(clipStart(c), clipStart(c) + clipDur(c), fps, limit);
    const draws = (c: Clip) => c.enabled !== false && VISUAL_TYPES.has(c.type);
    const reasons = new Map(tr.clips.filter(draws).map((c) => [c, pictureReasons(tl, format, c, parts.get(c.id)?.picture ?? [])]));
    const units = new Map<Clip, Unit>();
    for (const [c, why] of reasons) if (why.length) units.set(c, { a: span(c)[0], b: span(c)[1], clips: [c], reasons: why });
    const windows: Unit[] = [], dissolves = new Set<Clip>();
    const ops = pairOps(clipStart, clipDur);
    tr.clips.forEach((c, i) => {
      const spec = draws(c) ? transitionOf(c) : null, prev = spec ? playsFrom(tr, i, ops) : null;
      if (!spec || !prev) return;
      const d = transitionSpan(spec.duration, clipDur(c), clipDur(prev));
      const [a, b] = framesOf(clipStart(c), clipStart(c) + d, fps, limit);
      if (a >= b) return;
      const from = draws(prev) ? prev : null;
      // the one transition the format has: it stays editable. Its curve is linear there, so only a crossfade asked to be linear is the render's
      if (ti === mi && from && tr.clips[i - 1] === from && spec.type === "crossfade" && (!spec.ease || spec.ease === "linear") && !units.has(from) && !units.has(c)
        && isOpaqueClip(tl, from) && isOpaqueClip(tl, c)) {
        dissolves.add(c);
        if (!spec.ease) notes.push({ id: c.id, type: "transition", reason: "kept as the editor's cross dissolve, which is linear; the render eases in and out, so frames inside it differ (set the transition's ease to linear for the same picture)" });
        return;
      }
      const out = from && units.get(from), into = units.get(c);
      if (out && into && span(from!)[1] <= b) out.b = into.a = a + Math.floor((b - a) / 2); // two rendered neighbours: a file each, cut in the middle
      else if (!out && !into) windows.push({ a, b, clips: from ? [from, c] : [c], reasons: [`transition '${spec.type}'`] });
      // one side is rendered anyway: its file covers the whole transition, which the other side alone cannot show
      else if (out) out.b = Math.max(out.b, b);
    });
    const merged: Unit[] = [];
    for (const u of [...units.values(), ...windows].filter((u) => u.a < u.b).sort((x, y) => x.a - y.a)) {
      const last = merged.at(-1);
      if (last && u.a < last.b) { last.b = Math.max(last.b, u.b); last.clips = [...new Set([...last.clips, ...u.clips])]; last.reasons = [...new Set([...last.reasons, ...u.reasons])]; }
      else merged.push({ ...u });
    }

    const items: { at: number; clip: Clip }[] = [];
    const draw = merged.length ? drawTimeline([tr], { background: "#00000000", effects: [] }) : undefined;
    for (const u of merged) {
      const label = u.clips.map((c) => c.name ?? c.id);
      const transition = u.clips.length > 1 && windows.some((w) => w.a === u.a && w.b === u.b);
      const j = job({ clips: u.clips.map((c) => c.id), start_frame: u.a, end_frame: u.b, kind: "picture", reasons: u.reasons, draw },
        transition ? `transition ${label.join(" to ")}` : label.join(" + "), ".mov");
      items.push({ at: tr.clips.indexOf(u.clips[0]), clip: videoClip(j, `${label.join(" + ")} (baked)`) });
    }
    tr.clips.forEach((c, i) => {
      if (c.type === "gap" || c.type === "audio") return; // the exporter makes its own gaps; a sound clip on a video track is placed with the sounds
      const whole = span(c), left = without(whole, merged);
      placed.set(c.id, left.map(([a, b], n) => {
        const x: Clip = { ...c, id: n ? fresh(`${c.id}~${n + 1}`) : c.id, start: a / fps, duration: (b - a) / fps };
        if (c.asset && tl.assets[c.asset]?.kind === "video") x.in = Math.max(0, parseTime(c.in ?? 0) + (a / fps - clipStart(c)) * Number(c.speed ?? 1));
        if (!dissolves.has(c)) delete x.transition;
        if (opaque) delete x.blend; // covered by the composite below
        else if (c.blend && c.blend !== "normal") notes.push({ id: c.id, type: "blend", reason: `blend '${c.blend}' is not baked: the background is transparent` });
        items.push({ at: i, clip: x });
        return { clip: x, whole: left.length === 1 && a === whole[0] && b === whole[1] };
      }));
      if (c.type === "text" && format === "fcpxml" && draws(c) && !units.has(c)) notes.push({ id: c.id, type: "text", reason: "kept as an editable title: the editor's own title template lays it out, so it looks different from the render" });
    });
    if (ti === mi) { video.push({ from: ti, tracks: [{ ...tr, clips: items.map((x) => x.clip).sort((a, b) => clipStart(a) - clipStart(b)) }] }); return; }
    // on a free track the list order is the draw order: clips that overlap go on tracks of their own, the later above
    const layers: Clip[][] = [];
    for (const { clip } of items.sort((a, b) => a.at - b.at)) {
      const over = (c: Clip) => clipStart(c) < clipStart(clip) + clipDur(clip) - 1e-9 && clipStart(clip) < clipStart(c) + clipDur(c) - 1e-9;
      let k = layers.length;
      while (k > 0 && !layers[k - 1].some(over)) k--;
      (layers[k] ??= []).push(clip);
    }
    video.push({ from: ti, tracks: (layers.length ? layers : [[]]).map((clips, k) => ({ ...tr, id: k ? fresh(`${tr.id}#${k + 1}`) : tr.id, clips })) });
  });

  // ---- what needs the picture under it: drawn from the whole timeline, on top of the tracks it covers
  const composites: { a: number; b: number; top: number; fx: boolean; clips: string[]; reasons: string[] }[] = [];
  if (opaque) {
    tl.tracks.forEach((tr, ti) => {
      if (tr.hidden || (tr.kind ?? "video") === "audio") return;
      for (const c of tr.clips) if (c.enabled !== false && VISUAL_TYPES.has(c.type) && c.blend && c.blend !== "normal") {
        const [a, b] = framesOf(clipStart(c), clipStart(c) + clipDur(c), fps, limit);
        composites.push({ a, b, top: ti, fx: false, clips: [c.id], reasons: [`blend '${c.blend}'`] });
      }
    });
    for (const e of (tl.settings.effects ?? []) as Dict[]) {
      // a flash is its own length from `at` after `start`; any other effect runs for `duration`, or to the end
      const flash = e.type === "flash", at = flash ? parseTime(e.at ?? 0) : 0;
      const start = parseTime(e.start ?? 0) + Math.max(0, at);
      const length = flash ? parseTime(e.duration ?? 0.25) + Math.min(0, at) : e.duration === undefined ? Infinity : parseTime(e.duration);
      const [a, b] = framesOf(start, start + length, fps, limit);
      composites.push({ a, b, top: tl.tracks.length - 1, fx: true, clips: [], reasons: [`whole-video ${e.type}`] });
    }
    delete settings.effects;
  }
  const covers: typeof composites = [];
  for (const w of composites.filter((w) => w.a < w.b).sort((x, y) => x.a - y.a)) {
    const last = covers.at(-1);
    if (last && w.a <= last.b) {
      last.b = Math.max(last.b, w.b); last.top = Math.max(last.top, w.top); last.fx ||= w.fx;
      last.clips = [...new Set([...last.clips, ...w.clips])]; last.reasons = [...new Set([...last.reasons, ...w.reasons])];
    } else covers.push({ ...w });
  }
  covers.forEach((w, n) => {
    const top = w.fx ? tl.tracks.length - 1 : w.top;
    const j = job({ clips: w.clips, start_frame: w.a, end_frame: w.b, kind: "composite", reasons: w.reasons, draw: drawTimeline(tl.tracks.slice(0, top + 1), { effects: w.fx ? tl.settings.effects : [] }) },
      `composite ${n + 1}`, ".mov");
    const track: Track = { id: fresh(`composite${n + 1}`), kind: "video", clips: [videoClip(j, `composite ${n + 1} (covers the clips below)`)] };
    const at = video.findLastIndex((v) => v.from <= top);
    video.splice(at + 1, 0, { from: top, tracks: [track] });
    notes.push({ id: w.clips[0] ?? "settings", type: "composite", reason: `${w.reasons.join(", ")}: frames ${w.a}-${w.b} are one rendered picture laid over the clips it covers; delete it to edit them` });
  });
  if (opaque && parseColor(tl.settings.background ?? "#000000").slice(0, 3).some((v) => v > 0) && limit > 0) {
    const j = job({ clips: [], start_frame: 0, end_frame: limit, kind: "background", reasons: ["background colour"] }, "background", ".png");
    video.unshift({ from: -1, tracks: [{ id: fresh("background"), kind: "video", clips: [{ id: fresh("background-colour"), type: "image", asset: j.asset, start: 0, duration: limit / fps }] }] });
  }

  // ---- sound
  const audioTracks = new Map<string, Track>(), moved = new Map<number, Track>();
  const soundTrack = (ti: number) => {
    let t = moved.get(ti);
    if (!t) moved.set(ti, (t = { id: fresh(`${tl.tracks[ti].id}-sound`), kind: "audio", role: tl.tracks[ti].role, clips: [] }));
    return t;
  };
  for (const t of tl.tracks) if ((t.kind ?? "video") === "audio") audioTracks.set(t.id, { ...t, clips: t.clips.map((c) => ({ ...c })) });
  const mastered = tl.settings.loudness !== null && sources.length > 0;
  const mute = (c: Clip) => { for (const p of placed.get(c.id) ?? []) p.clip.muted = true; };
  const wav = (ti: number, clips: Clip[], reasons: string[], label: string) => {
    const only = new Set(clips.map((c) => c.id)), mine = sources.filter((s) => only.has(s.owner));
    const a = Math.max(0, Math.floor(Math.min(...mine.map((s) => clipStart(s.clip))) * fps + 1e-6));
    const b = Math.min(limit, Math.ceil(Math.max(...mine.map((s) => clipStart(s.clip) + parseTime(s.clip.duration))) * fps - 1e-6));
    for (const c of clips) mute(c);
    const audio = audioTracks.get(tl.tracks[ti].id);
    if (audio) audio.clips = audio.clips.filter((c) => !only.has(c.id));
    if (a >= b) return;
    const j = job({ clips: [...only], start_frame: a, end_frame: b, kind: "sound", reasons, only }, `${label} sound`, ".wav");
    soundTrack(ti).clips.push({ id: fresh(`${clips[0].id}~sound`), name: `${label} sound (baked)`, type: "audio", asset: j.asset, start: a / fps, duration: (b - a) / fps });
  };
  tl.tracks.forEach((tr, ti) => {
    const mine = tr.clips.filter((c) => sources.some((s) => s.owner === c.id));
    if (!mine.length) return;
    const why = (c: Clip) => {
      const out = [...(parts.get(c.id)?.sound ?? []), ...(parts.get(tr.id)?.sound ?? [])];
      if (c.type === "compound" && !out.includes("compound")) out.push("compound");
      if (format === "otio" && (mastered || heard(c.volume) * heard(tr.volume) !== 1)) out.push(mastered ? "loudness master (OTIO carries no gain)" : "volume (OTIO carries no gain)");
      const spots = placed.get(c.id), inPlace = !!spots && !tr.hidden && c.type !== "audio" && spots.length === 1 && spots[0].whole;
      if (!inPlace && sources.some((s) => s.owner === c.id && s.clip._xf?.some((x: { join?: boolean }) => !x.join))) out.push("crossfade");
      const a = c.asset ? tl.assets[c.asset] : undefined;
      if (a && UNREAD.test(a.path ?? "")) out.push("a file type editors do not import");
      return { reasons: [...new Set(out)], inPlace };
    };
    if (tr.compressor && mine.length) { wav(ti, mine, why(mine[0]).reasons, `${tr.name ?? tr.id} track`); return; }
    for (const c of mine) {
      const { reasons, inPlace } = why(c);
      if (reasons.length) { wav(ti, [c], reasons, c.name ?? c.id); continue; }
      const volume = heard(c.volume) * gain;
      const own = audioTracks.get(tr.id)?.clips.find((x) => x.id === c.id);
      if (own) { if (gain !== 1) own.volume = volume; continue; }
      if (inPlace) { if (gain !== 1) placed.get(c.id)![0].clip.volume = volume; continue; }
      mute(c);
      const start = clipStart(c);
      soundTrack(ti).clips.push({
        id: fresh(`${c.id}~sound`), name: c.name ?? c.id, type: "audio", asset: c.asset, in: c.in ?? 0, speed: c.speed ?? 1, start, duration: Math.min(clipDur(c), limit / fps - start),
        volume: volume * heard(tr.volume), fade_in: c.fade_in, fade_out: c.fade_out,
      });
    }
  });
  const tracks = [
    ...video.flatMap((v) => v.tracks),
    ...tl.tracks.flatMap((t, ti) => [...((t.kind ?? "video") === "audio" ? [audioTracks.get(t.id)!] : []), ...(moved.has(ti) ? [moved.get(ti)!] : [])]),
  ];
  if (jobs.length) settings.duration = limit / fps;
  return { timeline: { ...tl, settings, assets, tracks }, jobs, notes, limit, fps };
}

/** How large the files can be (ProRes at its rate for detailed footage, by the pixel; float WAV by the second: flat pictures come out far smaller) and about
 *  how long they take: a frame's drawing and encoding, and one pass of the whole mix per sound file (and for the loudness gain). */
function estimate(plan: Plan, tl: Timeline) {
  const pixels = tl.settings.width * tl.settings.height, rate = Number(tl.settings.sample_rate ?? 48000) * 8;
  const mix = 1 + 0.2 * (plan.limit / plan.fps);
  let frames = 0, bytes = 0, seconds = tl.settings.loudness === null ? 0 : 2 * mix;
  for (const j of plan.jobs) {
    const n = j.end_frame - j.start_frame;
    if (j.kind === "sound") { bytes += (n / plan.fps) * rate; seconds += mix; }
    else if (j.kind === "background") bytes += 1e5;
    else {
      frames += n;
      bytes += n * pixels * (j.kind === "composite" ? 0.35 : 0.7);
      seconds += 1 + n * (0.02 + (0.08 * pixels) / 2073600);
    }
  }
  return { files: plan.jobs.length, frames, bytes: Math.round(bytes), seconds: Math.ceil(seconds) };
}

/** The level the render's loudness pass gives the whole mix, as one gain: what the native volumes and the WAVs are scaled by. */
async function masterGain(tl: Timeline, root: string, notes: Skipped[], signal?: AbortSignal) {
  const all = new Set(audioSources(tl).map((s) => s.owner));
  if (tl.settings.loudness === null || !all.size) return 1;
  const tmp = liveTemp(scratchDir(root, "render"));
  try {
    const samples = async (name: string, stem?: { only: Set<string>; gain: number }) => {
      const wav = join(tmp, `${name}.wav`), raw = join(tmp, `${name}.raw`);
      await buildAudio(structuredClone(stem ? { ...tl, settings: { ...tl.settings, loudness: null } } : tl), wav, 0, undefined, signal, undefined, stem);
      const r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(wav), "-ac", "1", "-ar", "8000", "-f", "f32le", raw], { signal });
      if (r.status !== 0) throw new EditError(`cannot measure the mix: ${r.stderr.slice(-400)}`, "audio_failed");
      const b = readFileSync(raw);
      return new Float32Array(b.buffer, b.byteOffset, b.length >> 2);
    };
    const mixed = await samples("mixed"), plain = await samples("plain", { only: all, gain: 1 });
    let mp = 0, pp = 0, mm = 0;
    for (let i = 0; i < Math.min(mixed.length, plain.length); i++) { mp += mixed[i] * plain[i]; pp += plain[i] * plain[i]; mm += mixed[i] * mixed[i]; }
    if (!(pp > 0 && mp > 0)) return 1;
    const gain = mp / pp;
    if (Math.sqrt(Math.max(0, mm - gain * mp) / mm) > 0.1) notes.push({ id: "settings", type: "loudness", reason: "the render's loudness pass changes the level over time here (its peaks are near the ceiling): one gain is applied, so the level matches on average only" });
    return gain;
  } finally { await removeTemp(tmp); }
}

/** Whether every pixel of every frame of `file` is opaque. */
async function isSolid(file: string, signal?: AbortSignal) {
  // the lowest alpha of every frame
  const r = await run("ffmpeg", ["-v", "error", "-nostdin", ...inp(file), "-vf", "format=rgba,alphaextract,signalstats,metadata=print:key=lavfi.signalstats.YMIN:file=-", "-f", "null", "-"], { signal });
  if (r.status !== 0) throw new EditError(`cannot read the file just rendered: ${r.stderr.slice(-400)}`, "encode_failed");
  return !r.stdout.split("\n").some((l) => l.startsWith("lavfi.signalstats.YMIN=") && l.trim() !== "lavfi.signalstats.YMIN=255");
}

export async function exportBaked(tl: Timeline, format: "fcpxml" | "otio", out: string, root: string, o: BakeOpts = {}) {
  o.signal?.throwIfAborted();
  refuseSource(root, tl, out);
  if (lexists(out) && lstatSync(out).size > 0) throw new EditError(`${out} already exists`, "exists", "a baking export overwrites nothing: give a new name, or move the old file and its media folder away");
  const folder = dirname(out), stem = basename(out, extname(out));
  let media = join(folder, `${stem} media`);
  for (let n = 2; lexists(media); n++) media = join(folder, `${stem} media ${n}`);
  const { createCanvas } = await loadCanvas();
  const notes: Skipped[] = [];
  const gain = o.dryRun ? 1 : await masterGain(tl, root, notes, o.signal);
  const plan = planBake(tl, format, media, gain);
  notes.push(...plan.notes);
  const size = estimate(plan, tl);
  const listed = (): Baked[] => plan.jobs.map(({ file, clips, start_frame, end_frame, kind, reasons, bytes }) => ({ file, clips, start_frame, end_frame, kind, reasons, ...(bytes !== undefined && { bytes }) }));
  if (o.dryRun) {
    const { clips, skipped, approximated } = (format === "fcpxml" ? exportFcpxml : exportOtio)(plan.timeline);
    return { output: out, format, dry_run: true as const, clips, skipped, approximated: [...approximated, ...notes], ...(plan.jobs.length && { media }), baked: listed(), estimate: size };
  }

  const free = () => (o.free ?? diskFree)(existing(folder));
  const full = (left: number) => new EditError(`not enough disk space beside ${out}: ${gb(left)} free, about ${gb(size.bytes)} to write and ${gb(RESERVE)} to keep free`, "disk_full", "free some space, or export to another disk");
  if (plan.jobs.length && free() < size.bytes + RESERVE) throw full(free());
  const stop = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal;
  let staged: string | undefined, published = false, written = false;
  try {
    let done = 0;
    if (plan.jobs.length) staged = liveTemp(stageDir(media, root));
    for (const j of plan.jobs) {
      signal.throwIfAborted();
      if (free() < RESERVE) throw full(free());
      const file = join(staged!, basename(j.file)), frames = j.end_frame - j.start_frame;
      if (j.kind === "background") {
        const cv = createCanvas(tl.settings.width, tl.settings.height), ctx = cv.getContext("2d"), [r, g, b] = parseColor(tl.settings.background);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(0, 0, cv.width, cv.height);
        createFile(file, cv.toBuffer("image/png"));
      } else if (j.kind === "sound") {
        await buildAudio(structuredClone({ ...tl, settings: { ...tl.settings, loudness: null } }), file, j.start_frame / plan.fps, j.end_frame / plan.fps, signal, undefined, { only: j.only!, gain });
      } else {
        let seen = 0;
        const alpha = j.kind === "picture";
        const result = await renderVideo(structuredClone(j.draw!), root, file, {
          start: j.start_frame / plan.fps, end: j.end_frame / plan.fps, codec: alpha ? "prores_4444" : "prores", alpha, signal, fontDirs: [join(root, "fonts")],
          progress: (d) => {
            o.progress?.(done + d, size.frames);
            if (d - seen >= 30) { seen = d; const left = free(); if (left < RESERVE) stop.abort(full(left)); }
          },
        });
        if (result.frames !== frames) throw new EditError(`${basename(file)} has ${result.frames} frames, ${frames} expected`, "encode_failed");
        if (alpha && (await isSolid(file, signal))) { // nothing to see through: ProRes 422, about half the size
          const plain = join(staged!, "opaque.part"); // no baked file ends so
          const r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(file), "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le",
            "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv", "-f", "mov", plain], { signal });
          if (r.status !== 0) throw new EditError(`cannot write ${basename(file)}: ${r.stderr.slice(-400)}`, "encode_failed");
          commit(plain, file);
        }
        done += frames;
        o.progress?.(done, size.frames);
      }
      j.bytes = statSync(file).size;
    }
    signal.throwIfAborted();
    if (staged) { commitDir(staged, media); published = true; }
    const relative = (path: string) => (path.startsWith(media + sep) ? `${encodeURIComponent(basename(media))}/${encodeURIComponent(basename(path))}` : pathToFileURL(path).href);
    const res = await exportTimeline(plan.timeline, format, out, root, o.signal, relative);
    written = true;
    return {
      ...res, approximated: [...res.approximated, ...notes], ...(staged && { media }), baked: listed(), estimate: size,
      ...(gain !== 1 && { loudness: { gain_db: +(20 * Math.log10(gain)).toFixed(2) } }),
      next: `${res.next}${staged ? `; the rendered files are linked relative to the project file: keep the folder '${basename(media)}' beside it, and if the editor asks to relink, point it there` : ""}`,
    };
  } finally {
    if (staged) await removeTemp(staged);
    if (published && !written) await removeTemp(media);
  }
}
