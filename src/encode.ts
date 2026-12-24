// Video export: frames -> FFmpeg with back-pressure; long renders are split into segments rendered by
// parallel worker processes (one Skia compositor per core pair) and joined losslessly.
// Output options (src/formats.ts): codec (auto picks by extension), alpha (transparent video where a codec keeps it), and audio-only exports that skip video entirely.
import { once } from "node:events";
import type { Writable } from "node:stream";
import { readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { extname, join } from "node:path";
import { audioSources, buildAudio, PREVIEW_MIX } from "./audio.ts";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { alphaDoc, AUDIO_FORMATS, type Codec, CODEC_NAMES, CODECS, ENCODED_EXTS, FORMATS, GIF, PREVIEW_ENCODE, QUALITY, type VideoCodec } from "./formats.ts";
import { own } from "./own.ts";
import { hasCodec, needFfmpeg, VT_PROBE_MS, videoToolbox, videoToolboxKnown } from "./media.ts";
import { endPipe, run, selfCommand, spawnChild, stopOnAbort, terminate } from "./proc.ts";
import { colourWarnings, EditError, parseColor, resolve, type Timeline, totalDuration } from "./model.ts";
import { hwDecodeWorks, Renderer } from "./render.ts";
import { refuseSource } from "./project.ts";
import { commitWhenFree, createFile, liveTemp, partSibling, removeTemp, scratchDir, sweepDeadParts } from "./safe-write.ts";


/** A VideoToolbox encoder is used when this FFmpeg has it and it did not fail its try (renderVideo awaits videoToolbox before it plans the output). */
const hasVideoToolbox = (enc: string) => process.platform === "darwin" && hasCodec("encoders", enc) && videoToolboxKnown()[enc] !== false;
function needEncoder(name: string, what: string) {
  if (!hasCodec("encoders", name)) throw new EditError(`this FFmpeg build has no ${name} encoder (needed for ${what})`, "encoder_missing",
    "install an FFmpeg build with it (e.g. a full static build) or pick another codec/format");
}

/** The conversion every video output goes through, in place of a bare -pix_fmt: the RGBA frame is converted to YUV with the BT.709 matrix and limited range, the four tags
 *  that say so are set on the frames (the encoders write them), then the pixel format is chosen. Tags and pixels agree, whatever the size. */
const bt709 = (pix: string) => ["-vf", `scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,format=${pix}`];

/** The quick Play's encoder (formats.ts PREVIEW_ENCODE) with the BT.709 conversion every video output goes through */
const PREVIEW_VIDEO = [...PREVIEW_ENCODE.encoder.slice(0, 2), ...bt709("yuv420p"), ...PREVIEW_ENCODE.encoder.slice(2)];

/** Encoder args for a video codec. `mux` are output-container args that must go on the final file (not on segments). */
function videoArgs(codec: VideoCodec, quality: string, hwEncode: boolean, alpha = false, ext = ""): { v: string[]; mux: string[] } {
  const q = QUALITY[quality]; // api.render refuses an unknown name before any encode
  const apple = ext === ".mp4" || ext === ".mov";
  switch (codec) {
    case "h264":
      if (hwEncode && hasVideoToolbox("h264_videotoolbox"))
        return { v: ["-c:v", "h264_videotoolbox", ...bt709("yuv420p"), "-q:v", String(q.vt), "-allow_sw", "1"], mux: [] };
      needEncoder("libx264", "h264");
      return { v: ["-c:v", "libx264", ...bt709("yuv420p"), "-crf", String(q.crf), "-preset", q.preset], mux: [] };
    case "hevc": {
      const mux = apple ? ["-tag:v", "hvc1"] : []; // hvc1 tag: QuickTime / Apple players refuse the default hev1
      if (hwEncode && hasVideoToolbox("hevc_videotoolbox"))
        return { v: ["-c:v", "hevc_videotoolbox", ...bt709("yuv420p"), "-q:v", String(q.vt), "-allow_sw", "1"], mux };
      needEncoder("libx265", "hevc");
      return { v: ["-c:v", "libx265", ...bt709("yuv420p"), "-crf", String(q.x265), "-preset", q.preset, "-x265-params", "log-level=error"], mux };
    }
    case "prores":
      needEncoder("prores_ks", "prores");
      return { v: ["-c:v", "prores_ks", "-profile:v", "3", ...bt709("yuv422p10le")], mux: [] };
    case "prores_4444":
      needEncoder("prores_ks", "prores_4444");
      return { v: ["-c:v", "prores_ks", "-profile:v", "4", ...bt709(alpha ? "yuva444p10le" : "yuv444p10le"), ...(alpha ? ["-alpha_bits", "16"] : [])], mux: [] };
    case "vp9":
      needEncoder("libvpx-vp9", "vp9");
      return { v: ["-c:v", "libvpx-vp9", "-b:v", "0", "-row-mt", "1", "-deadline", "realtime", "-cpu-used", "8",
        ...bt709(alpha ? "yuva420p" : "yuv420p"), "-crf", String(q.vp9)], mux: [] };
  }
}

export const ALPHA_ON_OPAQUE = "alpha is on but settings.background is opaque, so every pixel is opaque; set background to '#00000000' for a transparent export";

interface OutputPlan { codec: VideoCodec; alpha: boolean; v: string[]; mux: string[]; a: string[]; warnings: string[] }

export const isTransparent = (tl: Timeline) => parseColor(tl.settings.background ?? "#000000")[3] === 0;

/** Alpha dropped: draw on opaque black so semi-transparent edges are composited, not shown at full strength. */
export const flattenIfOpaque = (tl: Timeline, alpha: boolean): Timeline => isTransparent(tl) && !alpha ? { ...tl, settings: { ...tl.settings, background: "#000000" } } : tl;

/** Resolve codec/alpha for a video output and validate the combination (throws EditError with a hint). */
function planOutput(ext: string, tl: Timeline, o: { codec?: string; alpha?: boolean; quality?: string; hwEncode?: boolean } = {}): OutputPlan {
  const gif = ext === GIF;
  const req = (o.codec ?? "auto").toLowerCase().replace(/[-\s]/g, "_") as Codec;
  const alias: Record<string, Codec> = { h265: "hevc", x265: "hevc", x264: "h264", avc: "h264", prores4444: "prores_4444", "4444": "prores_4444", vp09: "vp9" };
  const want = (own(alias, req) ?? req) as Codec;
  if (want !== "auto" && !own(CODECS, want))
    throw new EditError(`unknown codec '${o.codec}'`, "bad_codec", `use one of: ${CODEC_NAMES.join(", ")}`);
  if (gif && want !== "auto") throw new EditError(`codec '${want}' does not apply to ${GIF}`, "bad_codec", `omit codec for ${GIF}, or export ${Object.keys(FORMATS).join("/")}`);
  const transparent = isTransparent(tl);
  const wantAlpha = o.alpha ?? transparent;
  let codec: VideoCodec = gif ? "h264" : want === "auto" ? FORMATS[ext].codec : want;
  // a transparent output on auto takes the codec that keeps alpha in its container when the default does not (.mov: ProRes 4444)
  if (want === "auto" && wantAlpha && !gif && !CODECS[codec].alpha.includes(ext)) codec = (Object.keys(CODECS) as VideoCodec[]).find((c) => CODECS[c].alpha.includes(ext)) ?? codec;
  if (!gif && !CODECS[codec].exts.includes(ext))
    throw new EditError(`codec '${codec}' can't be written to ${ext}`, "bad_codec",
      `${codec} goes in ${CODECS[codec].exts.join("/")}; for ${ext} use ${Object.entries(CODECS).filter(([, c]) => c.exts.includes(ext)).map(([k]) => k).join(" or ")} (or codec auto)`);
  const canAlpha = !gif && CODECS[codec].alpha.includes(ext);
  if (o.alpha === true && !canAlpha)
    throw new EditError(`${gif ? "gif" : `${codec} in ${ext}`} can't keep an alpha channel`, "bad_codec",
      `for transparent video export ${alphaDoc()}`);
  const alpha = wantAlpha && canAlpha;
  const warnings: string[] = [];
  if (transparent && !alpha && o.alpha !== false)
    warnings.push(`background is transparent but ${gif ? "gif" : `${codec} in ${ext}`} has no alpha: alpha dropped, frames composited on black (export ${alphaDoc()} to keep transparency)`);
  if (alpha && !transparent) warnings.push(ALPHA_ON_OPAQUE);
  const { v, mux } = videoArgs(codec, o.quality ?? "standard", !!o.hwEncode, alpha, ext);
  return { codec, alpha, v, mux: [...mux, ...(FORMATS[gif ? ".mp4" : ext]?.flags ?? [])], a: [...(FORMATS[gif ? ".mp4" : ext]?.audio ?? [])], warnings };
}

/** vt: the parent's VideoToolbox answers (videoToolboxKnown), so a worker never tries it itself. */
export interface SegmentJob { tl: Timeline; scale: number; fontDirs: string[]; t0: number; i0: number; i1: number; fps: number; v: string[]; out: string; vt: Record<string, boolean> }


/** The sound an encode muxes: a mixed file, or (fed) 16-bit stereo PCM at sr that feed writes into the encoder's fd 3 while the frames go in, then ends. */
type EncodeAudio = { a: string[] } & ({ wav: string } | { sr: number; feed: (sink: Writable, signal?: AbortSignal) => Promise<void> });

/** A gif's frame rate and width are at most these; its frames are drawn at that rate, so none is drawn to be dropped. */
const GIF_FPS = 15, GIF_WIDTH = 540;

/** Render frames [i0, i1) to `out` (video only, or muxed with audio when given). `signal` stops the encoder and ends the loop. */
export async function encodeFrames(r: Renderer, t0: number, i0: number, i1: number, v: string[], out: string,
  audio?: EncodeAudio, onFrame?: (done: number) => void, signal?: AbortSignal, fps = r.fps) {
  // frame i is the picture at t0 + i / fps; r keeps the project's own fps, which times its effects
  const n = i1 - i0, fed = audio && "feed" in audio ? audio : undefined;
  const args = ["-v", "error", "-y", "-nostdin", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${r.W}x${r.H}`, "-r", String(fps), ...inp("pipe:0")];
  if (audio) args.push(...(fed ? ["-f", "s16le", "-ar", String(fed.sr), "-ac", "2", ...inp("pipe:3")] : inp((audio as { wav: string }).wav)), "-map", "0:v", "-map", "1:a");
  args.push(...v, ...(audio ? audio.a : ["-an"]), "-t", (n / fps).toFixed(6), out);
  const enc = spawnChild("ffmpeg", args, { stdio: fed ? ["pipe", "ignore", "pipe", "pipe"] : ["pipe", "ignore", "pipe"] });
  let err = "";
  enc.stderr!.on("data", (d) => { if (err.length < 4000) err += d; });
  const exited = once(enc, "exit");
  stopOnAbort(enc, signal);
  let broken = false, failed = true, feedFailure: unknown;
  enc.stdin!.on("error", () => { broken = true; });
  // the sound is mixed while the frames are drawn; a failed mix stops the encoder, and is the error reported
  const sink = fed ? enc.stdio[3] as Writable : undefined, unfed = new AbortController();
  // an ffmpeg told to stop still waits for the sound while its pipe is open here, so the pipe is closed too, which also ends a feed waiting to write; unfed ends one still mixing
  const stopEncoder = () => { terminate(enc); sink?.destroy(); unfed.abort(); };
  sink?.on("error", () => { /* the encoder exited before reading it all: its status, or the feed's own failure, says why */ });
  const feeding = fed?.feed(sink!, signal ? AbortSignal.any([signal, unfed.signal]) : unfed.signal).catch((e) => { feedFailure = e; stopEncoder(); });
  try {
    for (let i = i0; i < i1 && !broken && !feedFailure && enc.exitCode === null && enc.signalCode === null; i++) {
      signal?.throwIfAborted();
      // a frame still being drawn when the abort comes is not waited for (a 4K frame can outlast the MCP server's stop): the loop leaves at once,
      // close() below stops its decoders (a closed renderer starts none), and the abandoned frame's own failure is dropped
      const drawn = r.frame(t0 + i / fps);
      if (signal) {
        let stop = () => {};
        const aborted = new Promise<never>((_, rej) => { stop = () => rej(signal.reason); signal.addEventListener("abort", stop, { once: true }); });
        drawn.catch(() => {});
        try { await Promise.race([drawn, aborted]); } finally { signal.removeEventListener("abort", stop); } // one listener per frame, gone when it settles
      } else await drawn;
      // a stopped or crashed encoder never drains: wake up when it exits
      if (!enc.stdin!.write(r.pixels())) await Promise.race([once(enc.stdin!, "drain").catch(() => {}), exited]);
      onFrame?.(i - i0 + 1);
    }
    failed = false;
  } catch (e) {
    throw feedFailure ?? e; // the first failure is the one reported
  } finally {
    enc.stdin!.end();
    await r.close();
    // a frame/progress error, or an abort that landed on the last frame: stop the encoder and wait for it, so the caller can delete `out` without ffmpeg touching it again
    if (failed || signal?.aborted) stopEncoder();
    await feeding;
    if (failed || signal?.aborted || feedFailure) await exited;
  }
  signal?.throwIfAborted();
  if (feedFailure) throw feedFailure;
  const [code] = await exited;
  if (code !== 0) throw new EditError(`encoder failed: ${err.slice(-600)}`, "encode_failed");
}

/** The error a worker reported in its `E <json>` stdout line, kept as is; a line that is not that JSON is a failed render that names the line. */
export function workerFailure(line: string, k: number) {
  try { const e = JSON.parse(line.slice(2)); return new EditError(e.message, e.code, e.hint, e.path); }
  catch { return new EditError(`render worker ${k} printed an unreadable error line: ${line.slice(0, 300)}`, "render_failed"); }
}

/** How to start a worker: compiled Bun binary re-invokes itself; otherwise run segment-worker with the same runtime. */
function workerCommand(): string[] {
  const c = selfCommand("segment-worker", ["__segment"], import.meta.url);
  return [c.command, ...c.args];
}

export function defaultWorkers(frames: number, fps: number) {
  const cpus = availableParallelism?.() ?? 4;
  return Math.max(1, Math.min(8, Math.floor(cpus / 2), Math.floor(frames / (fps * 3)) || 1));
}

interface RenderOpts {
  start?: number; end?: number; scale?: number; quality?: string; workers?: number; hwEncode?: boolean;
  /** The UI's quick Play (an .mp4 only): one process, a fragmented MP4 that plays while it is still written, and the sound mixed, bounded
   *  to the range in a few mixes, as the frames go (audio.ts MixBounds: no loudness master, so its level is not the export's). Its pictures are interactive ones (Renderer). */
  preview?: boolean;
  /** the file the encoder writes before it is committed as the output: a preview can be read while it grows */
  onPart?: (part: string) => void;
  fontDirs?: string[]; progress?: (done: number, total: number) => void;
  /** Abort the render: encoders and workers are stopped, the tmp dir and part file are removed, the call rejects with signal.reason. */
  signal?: AbortSignal;
  /** Video codec; "auto" (default) picks by extension (FORMATS[ext].codec; with alpha, the codec that keeps it in that container). */
  codec?: Codec | string;
  /** Keep transparency. Default: on when settings.background is fully transparent and the codec/container supports alpha. */
  alpha?: boolean;
}

/** Audio-only export: mix the range and encode it; no frames are rendered. */
async function renderAudio(tl: Timeline, root: string, output: string, ext: string, o: RenderOpts) {
  const fmt = AUDIO_FORMATS[ext];
  if (o.codec && o.codec !== "auto") throw new EditError(`codec '${o.codec}' is a video codec; ${ext} is an audio-only export`, "bad_codec", "omit codec for audio exports");
  if (o.alpha) throw new EditError(`alpha doesn't apply to audio-only ${ext}`, "bad_codec", "omit alpha, or export .mov/.webm for transparent video");
  needEncoder(fmt.args[1], ext);
  const T = totalDuration(resolve(structuredClone(tl)));
  const start = o.start ?? 0, end = Math.min(o.end ?? T, T);
  if (end - start <= 0) throw new EditError("nothing to render (duration is 0 or range empty)", "empty", "add clips or fix start/end");
  const warnings: string[] = [];
  if (!audioSources(tl).length) warnings.push("timeline has no audible clips: the export is silence");
  const began = performance.now();
  sweepDeadParts(output);
  const part = liveTemp(partSibling(output, root)), tmp = liveTemp(scratchDir(root, "render")); // part: where ffmpeg writes before it is renamed to `output`, which never holds a partial file
  try {
    const wav = await buildAudio(structuredClone(tl), join(tmp, "mix.wav"), start, end, o.signal);
    const r = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", ...inp(wav), "-map", "0:a", ...fmt.args, "-t", (end - start).toFixed(6), part], { signal: o.signal });
    if (r.status !== 0) throw new EditError(`audio encode failed: ${r.stderr.slice(-600)}`, "encode_failed");
    await commitWhenFree(part, output, o.signal);
  } finally {
    await removeTemp(tmp);
    await removeTemp(part);
  }
  const el = (performance.now() - began) / 1000;
  const res: Record<string, unknown> = {
    output, duration: +(end - start).toFixed(3), audio_only: true, codec: fmt.codec, range: [start, end],
    render_seconds: +el.toFixed(2), speed_x: +((end - start) / el).toFixed(2), size_bytes: statSync(output).size,
  };
  if (warnings.length) res.warnings = warnings;
  return res;
}

/** A written gif as ffprobe reads it: its frame delays are whole centiseconds, so its length and rate are not exactly frames / fps. */
async function gifFacts(path: string, signal?: AbortSignal) {
  const r = await run("ffprobe", ["-v", "error", "-count_packets", "-show_entries", "stream=width,height,nb_read_packets:format=duration", "-of", "json", ...inp(path)], { signal });
  if (r.status !== 0) throw new EditError(`cannot read the gif just written: ${r.stderr.slice(-400)}`, "encode_failed");
  const j = JSON.parse(r.stdout), s = j.streams[0], seconds = Number(j.format.duration), frames = Number(s.nb_read_packets);
  // fps: frames over length (ffprobe's avg_frame_rate overstates a gif's)
  return { duration: +seconds.toFixed(3), frames, width: Number(s.width), height: Number(s.height), fps: +(frames / seconds).toFixed(3) };
}

/** What a video output draws: its plan, the timeline, the scale and the frames per second. Frame profiles use it too, so they draw what a render draws. */
export function outputDraw(tl: Timeline, extension: string, o: RenderOpts = {}) {
  const ext = extension.toLowerCase(), gif = ext === GIF;
  if (!gif && !FORMATS[ext]) throw new EditError(`unsupported output format '${ext}'`, "bad_format", `use ${ENCODED_EXTS.join(", ")}`);
  const plan = planOutput(ext, tl, o);
  const fps = gif ? Math.min(Number(tl.settings.fps), GIF_FPS) : Number(tl.settings.fps);
  return { plan, tl: flattenIfOpaque(tl, plan.alpha), scale: gif ? Math.min(o.scale ?? 1, 0.5) : o.scale ?? 1, fps };
}

export async function renderVideo(tl: Timeline, root: string, output: string, o: RenderOpts = {}) {
  (await needFfmpeg());
  o.signal?.throwIfAborted();
  refuseSource(root, tl, output);
  const ext = extname(output).toLowerCase();
  if (AUDIO_FORMATS[ext]) return renderAudio(tl, root, output, ext, o);
  const gif = ext === GIF;
  // VideoToolbox is tried once per process before this render would use it, both tries at once: one that hangs or fails leaves the render (and the
  // later ones of this process) to software, with a warning
  // the encoder asked for is named from the codec, not from the plan: once its try failed the plan already holds the software one, and every later render still says why
  const codec = outputDraw(tl, ext, o).plan.codec, vtEnc = o.hwEncode && !o.preview && (codec === "h264" || codec === "hevc") && process.platform === "darwin" && hasCodec("encoders", `${codec}_videotoolbox`) ? `${codec}_videotoolbox` : null;
  const tries = Promise.all([vtEnc ? videoToolbox(vtEnc) : true, hwDecodeWorks(tl)]);
  const [encOk, decOk] = o.signal ? await Promise.race([tries, new Promise<never>((_, no) => o.signal!.addEventListener("abort", () => no(o.signal!.reason), { once: true }))]) : await tries;
  o.signal?.throwIfAborted();
  const { plan, tl: rtl, scale, fps: rate } = outputDraw(tl, ext, o);
  if (!encOk) plan.warnings.push(`VideoToolbox did not finish a test encode with ${vtEnc} within ${VT_PROBE_MS / 1000} s: encoded with ${plan.v[1]} instead (this process does not try it again)`);
  if (!decOk) plan.warnings.push(`VideoToolbox did not finish a test decode within ${VT_PROBE_MS / 1000} s: sources of 2560x1440 or more were decoded in software (this process does not try it again)`);
  const { v, mux, a } = plan;
  plan.warnings.push(...colourWarnings(tl));
  const probe = new Renderer(structuredClone(rtl), scale);
  const T = probe.duration, fps = probe.fps, W = probe.W, H = probe.H;
  probe.close();
  const start = o.start ?? 0, end = Math.min(o.end ?? T, T);
  if (end - start <= 0) throw new EditError("nothing to render (duration is 0 or range empty)", "empty", "add clips or fix start/end");
  // the frames drawn: the range in project frames, and for a gif the frames its own rate has over the same span
  const span = Math.round((end - start) * fps), n = gif ? Math.max(Math.min(span, 1), Math.round((span * rate) / fps)) : span;
  if (o.workers !== undefined && !(Number.isInteger(o.workers) && o.workers >= 1)) throw new EditError(`workers must be a whole number >= 1, got ${JSON.stringify(o.workers)}`, "bad_value");
  if (o.preview && ext !== ".mp4") throw new EditError(`a preview is an .mp4, not ${ext}`, "bad_format");
  const workers = o.preview ? 1 : o.workers ?? defaultWorkers(n, rate);
  const began = performance.now();
  // no audible clip (and a gif has no audio): no mix, no audio stream
  const audible = !gif && audioSources(tl).length > 0;
  if (!gif && !audible) plan.warnings.push("timeline has no audible clips: the video has no audio track");
  sweepDeadParts(output);
  const part = liveTemp(partSibling(output, root)), tmp = liveTemp(scratchDir(root, "render"));
  o.onPart?.(part);
  let file: Awaited<ReturnType<typeof gifFacts>> | undefined; // a gif's size, rate and length are read back from the file
  try {
    const wav = join(tmp, "mix.wav");
    const mix = async (signal?: AbortSignal) => { if (audible) await buildAudio(structuredClone(tl), wav, start, end, signal); };
    const target = gif ? join(tmp, "tmp.mp4") : part;
    if (o.preview) {
      // a keyframe every second and a fragment every PREVIEW_ENCODE.fragUs, each written out as it closes: the page plays the file while it grows, and its
      // first picture waits for the first fragment. The encoder holds no frames back (VideoToolbox buffered ~0.2 s more before the first bytes here).
      // delay_moov: the header waits for the first packets, so its edit list skips the AAC encoder's priming samples (without it the sound plays 1024 samples late)
      const sr = Number(tl.settings.sample_rate ?? 48000), frag = ["-g", String(Math.round(fps)), "-movflags", "frag_keyframe+empty_moov+default_base_moof+delay_moov", "-frag_duration", String(PREVIEW_ENCODE.fragUs), "-flush_packets", "1"];
      await encodeFrames(new Renderer(structuredClone(rtl), scale, false, true), start, 0, n, [...PREVIEW_VIDEO, ...frag], target,
        audible ? { a, sr, feed: async (sink, signal) => {
          // the mixes tile the range sample for sample (each is [round(a*sr), round(b*sr)))
          let a = start;
          for (const seconds of [...PREVIEW_MIX.lead, Infinity]) {
            const b = Math.min(end, a + seconds);
            if (b <= a + 1e-9 || sink.destroyed) break;
            await buildAudio(structuredClone(tl), { sink, scratch: join(tmp, "mix") }, a, b, signal, PREVIEW_MIX.bounds);
            a = b;
          }
          await endPipe(sink);
        } } : undefined, (d) => o.progress?.(d, n), o.signal);
    } else if (workers <= 1) {
      await mix(o.signal);
      await encodeFrames(new Renderer(structuredClone(rtl), scale), start, 0, n, [...v, ...mux], target, audible ? { wav, a } : undefined, (d) => o.progress?.(d, n), o.signal, rate);
    } else {
      // segments are joined with `-c:v copy`, so their container must carry the codec (and alpha) losslessly; .mov keeps the encoder's
      // time base, where Matroska's millisecond timestamps would round each frame and leave a joined .mp4 a few ms short of n / fps
      const segExt = ext === ".webm" || ext === ".mkv" ? ext : ".mov";
      const bounds = Array.from({ length: workers + 1 }, (_, k) => Math.round((n * k) / workers));
      const jobs: SegmentJob[] = [];
      for (let k = 0; k < workers; k++) if (bounds[k + 1] > bounds[k])
        jobs.push({ tl: rtl, scale, fontDirs: o.fontDirs ?? [], t0: start, i0: bounds[k], i1: bounds[k + 1], fps: rate, v, out: join(tmp, `seg${String(k).padStart(3, "0")}${segExt}`), vt: videoToolboxKnown() });
      const done = new Array(jobs.length).fill(0);
      const cmd = workerCommand();
      // the first failure (a worker, the audio mix, or the caller's abort) stops every other worker and the mix; all of them have exited
      // before the tmp dir is removed, and the first failure is the one reported
      const stop = new AbortController();
      const relay = () => stop.abort(o.signal!.reason);
      o.signal?.addEventListener("abort", relay, { once: true });
      let first: unknown;
      const guarded = <T,>(pr: Promise<T>) => pr.catch((e) => { first ??= e; stop.abort(); throw e; });
      await Promise.allSettled([guarded(mix(stop.signal)), ...jobs.map((job, k) => guarded((async () => {
        const jf = join(tmp, `job${k}.json`);
        createFile(jf, JSON.stringify(job));
        const p = spawnChild(cmd[0], [...cmd.slice(1), jf], { stdio: ["ignore", "pipe", "pipe"] });
        stopOnAbort(p, stop.signal);
        let err = "", buf = "", failure: EditError | undefined;
        p.stderr!.on("data", (d) => { if (err.length < 4000) err += d; });
        p.stdout!.on("data", (d) => {
          buf += d;
          const lines = buf.split("\n"); buf = lines.pop()!;
          for (const l of lines) {
            if (l.startsWith("E ")) failure = workerFailure(l, k);
            else if (l.startsWith("P ")) {
              done[k] = +l.slice(2);
              // a throw in an event handler would escape the render; once a failure is recorded, workers that are still stopping report no more progress
              if (first === undefined) try { o.progress?.(done.reduce((x, y) => x + y, 0), n); } catch (e) { first = e; stop.abort(); }
            }
          }
        });
        const [code] = await once(p, "close"); // after stdout drained, so a late "E" line is seen
        if (code !== 0) throw failure ?? new EditError(`render worker ${k} failed: ${err.slice(-800)}`, "render_failed");
      })()))]);
      o.signal?.removeEventListener("abort", relay);
      o.signal?.throwIfAborted();
      if (first) throw first;
      const list = join(tmp, "list.txt");
      // each segment's length from the frame grid (whole microseconds of its cumulative bounds, so no rounding adds up): FFmpeg 5.1 otherwise
      // places a segment after the previous one's millisecond-rounded .mov duration, which moves the later frames off the grid and can drop the last
      const us = (i: number) => Math.round((i / rate) * 1e6);
      createFile(list, jobs.map((j) => `file '${j.out.replace(/\\/g, "/").replace(/'/g, "'\\''")}'\nduration ${us(j.i1) - us(j.i0)}us\n`).join(""));
      const cc = await run("ffmpeg", ["-v", "error", "-y", "-nostdin", "-f", "concat", "-safe", "0", ...inp(list), ...(audible ? inp(wav) : []),
        "-map", "0:v", ...(audible ? ["-map", "1:a"] : []), "-c:v", "copy", ...mux, ...(audible ? a : ["-an"]), "-t", (n / rate).toFixed(6), target], { signal: o.signal });
      if (cc.status !== 0) throw new EditError(`concat failed: ${cc.stderr.slice(-600)}`, "encode_failed");
    }
    if (gif) {
      const g = await run("ffmpeg", ["-v", "error", "-y", ...inp(target), ...VIDEO_MAP, "-vf",
        `fps=${rate},scale=${Math.min(W, GIF_WIDTH)}:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse`, part], { signal: o.signal });
      if (g.status !== 0) throw new EditError(`gif conversion failed: ${g.stderr.slice(-400)}`, "encode_failed");
    }
    if (gif) file = await gifFacts(part, o.signal);
    await commitWhenFree(part, output, o.signal);
  } finally {
    await removeTemp(tmp);
    await removeTemp(part);
  }
  const el = (performance.now() - began) / 1000;
  const res: Record<string, unknown> = {
    output, ...(file ?? { duration: +(n / fps).toFixed(3), frames: n, width: W, height: H, fps }), range: [start, end], workers,
    codec: gif ? "gif" : plan.codec, alpha: plan.alpha, has_audio: audible, encoder: gif ? "gif" : o.preview ? PREVIEW_VIDEO[1] : v[1],
    render_seconds: +el.toFixed(2), speed_x: +((n / rate) / el).toFixed(2), size_bytes: statSync(output).size,
  };
  if (plan.warnings.length) res.warnings = plan.warnings;
  return res;
}
