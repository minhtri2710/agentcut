// The moment catalog: what each media file holds, measured from the file itself and searchable. One decode per file version (index) gives shot
// boundaries (FFmpeg scdet) and, 4 times a second, the picture's brightness, contrast, sharpness, motion and a near-duplicate hash, with the sound's
// level; a shot longer than MAX_PIECE seconds is cut into even pieces. The catalog is kept in .agentcut/cache under the file's version (catalogName),
// so a file replaced in place is not indexed until it is indexed again, and the old catalog is stale (cache.ts). Words come from the transcript
// kept beside it (transcriptName; the Transcript panel makes and reads the same one), faces from the subject analysis analyze_subject caches; labels
// are what a person or agent marked on the asset (annotate_moment, saved in the timeline with its author). A search matches labels, words, file names
// and the measured tags: there is no visual concept model, so a word no label or transcript holds (an animal, an action) matches nothing.
// The sound (sound.ts) gives sections (quiet, tonal, noise, mixed), onsets, clipping, a steady pulse and loudness: each onset is a moment of its own, a
// detection that is never named (a bark is a bark only by a label); speech is "unchecked" where no transcript was made.
import { setPriority } from "node:os";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { asrIdentity, currentWords, transcribe, transcribeEngine } from "./analyze.ts";
import { inp, ON_CLOCK } from "./ffinput.ts";
import { holdLut } from "./hdr-lut.ts";
import { releaseFile } from "./holds.ts";
import { filterPath, HWACCEL, preRoll, videoToolbox } from "./media.ts";
import { type Asset, clipDur, clipStart, clone, conversionChain, conversionOf, type Dict, EditError, parseTime, pictureColour, resolve, type Timeline } from "./model.ts";
import { usesLut } from "./color.ts";
import { CUT_SCORE, CUT_SIDE } from "./media.ts";
import { playsForward } from "./playback.ts";
import { CATALOG_VERSION, catalogName } from "./preview-names.ts";
import { type Catalog, catalogFile, clamp01, DUP_BITS, DUP_SHARE, nearShare, type Piece, pictureFaults, readCatalog, readWords, type Samples, sampleQuality, transcriptFile, words2 } from "./catalog.ts";
import { type Audio, type Sound, type SoundEvent, ENV, soundOf, STEP } from "./sound.ts";
import { spawnChild, stopOnAbort } from "./proc.ts";
import type { Project } from "./project.ts";
import { ensureDir, writeFileWhenFree } from "./safe-write.ts";
import * as V from "./vision.ts";
import { withHashes } from "./file-hash.ts";

/** the scdet score that counts as a sure cut */
const SURE_CUT = 30;
/** a shot shorter than this joins its neighbour; a longer one than MAX_PIECE is cut into even pieces */
const MIN_SHOT = 0.4, MAX_PIECE = 5;
/** the sound is measured mono at RATE: its level every ENV seconds (onsets), its spectrum every STEP */
const RATE = 16384;
/** the analysis gives way to playback and editing */
const NICE = 10;


const r3 = (x: number) => Math.round(x * 1000) / 1000;
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
const frameSize = (w: number, h: number): [number, number] => (w >= h ? [CUT_SIDE, even((CUT_SIDE * h) / w)] : [even((CUT_SIDE * w) / h), CUT_SIDE]);
const hex8 = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
const powerMean = (db: number[]) => (db.length ? r3(10 * Math.log10(db.reduce((s, d) => s + 10 ** (d / 10), 0) / db.length)) : null);
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

/** one grey frame: mean, contrast (standard deviation), sharpness (mean absolute Laplacian over the contrast, so a dim sharp picture is not taken for a soft one),
 *  motion (mean absolute difference from the previous sample) and a 64-bit difference hash (9x8 block means, each brighter than its right neighbour or not) */
function measure(f: Uint8Array, w: number, h: number, prev: Uint8Array | null, s: Samples) {
  const n = w * h;
  let sum = 0, sq = 0, lap = 0, diff = 0;
  for (let i = 0; i < n; i++) { const v = f[i]; sum += v; sq += v * v; }
  for (let y = 1; y < h - 1; y++) for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) lap += Math.abs(4 * f[i] - f[i - 1] - f[i + 1] - f[i - w] - f[i + w]);
  if (prev) for (let i = 0; i < n; i++) diff += Math.abs(f[i] - prev[i]);
  const mean = sum / n, std = Math.sqrt(Math.max(0, sq / n - mean * mean));
  const g: number[] = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 9; c++) {
    const x0 = Math.floor((c * w) / 9), x1 = Math.max(x0 + 1, Math.floor(((c + 1) * w) / 9)), y0 = Math.floor((r * h) / 8), y1 = Math.max(y0 + 1, Math.floor(((r + 1) * h) / 8));
    let t = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) t += f[y * w + x];
    g.push(t / ((x1 - x0) * (y1 - y0)));
  }
  let hi = 0, lo = 0;
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) { const bit = g[r * 9 + c] > g[r * 9 + c + 1] ? 1 : 0, k = r * 8 + c; if (k < 32) hi = (hi << 1) | bit; else lo = (lo << 1) | bit; }
  s.luma.push(r3(mean / 255)); s.contrast.push(r3(std / 255)); s.sharp.push(r3(lap / ((w - 2) * (h - 2)) / (std + 4))); s.motion.push(prev ? r3(diff / n / 255) : 0); s.hash.push(hex8(hi) + hex8(lo));
}

/** The one decode of a file (lut: the LUT its conversion to BT.709 reads, held by the caller): grey samples on stdout (streamed: memory does not grow with the length), cuts and sound levels on stderr. */
async function scan(abs: string, a: Asset, hw: boolean, lut: string | null, signal?: AbortSignal, onSample?: (n: number) => void) {
  const picture = a.kind === "video" || a.kind === "image", still = a.kind === "image", sound = a.kind === "audio" || (a.kind === "video" && a.has_audio === true);
  const [w, h] = picture ? frameSize(Number(a.width), Number(a.height)) : [0, 0];
  const graph: string[] = [];
  if (picture) {
    const pick = still && Number.isInteger(a.stream_group) ? `[0:g:${a.stream_group}]` : "[0:V:0]";
    // the picture as the editor shows it: read with its matrix, PQ/HLG/BT.2020 converted to BT.709, after the resize (the measures are of a 192 px grey picture)
    const { convert, matrix } = pictureColour(a, Number(a.width), Number(a.height));
    const view = [...(matrix ? [`setparams=colorspace=${matrix}`] : []), `scale=${w}:${h}:flags=area`,
      ...(convert ? conversionChain(convert, lut ? filterPath(lut) : undefined) : []), "format=gray"].join(",");
    graph.push(still ? `${pick}${view}[v]`
      : `${pick}${view},split[c][s];[c]scdet=threshold=${CUT_SCORE},nullsink;[s]fps=fps=${1 / STEP}:start_time=0[v]`);
  }
  // the first audio stream (an extra one, e.g. Apple's spatial APAC track, is what the editor does not play either): the samples as stored, every channel, for
  // clipping and loudness; mono at RATE for the level every ENV seconds and the spectrum every STEP
  const stat = (what: string) => `astats=metadata=1:reset=1:measure_overall=${what}:measure_perchannel=none,ametadata=print`;
  if (sound) graph.push(`[0:a:0]${ON_CLOCK},asplit=3[an][am][as];[an]aformat=sample_fmts=fltp,${stat("Max_level+Min_level")},ebur128=framelog=quiet,anullsink;`
    + `[am]aformat=channel_layouts=mono,aresample=${RATE},asetnsamples=n=${RATE * ENV}:p=0,${stat("RMS_level+Peak_level")},anullsink;`
    + `[as]aformat=channel_layouts=mono,aresample=${RATE},asetnsamples=n=${RATE * STEP}:p=0,aspectralstats=win_size=${RATE * STEP}:overlap=0:measure=centroid+flatness,ametadata=print${picture ? ",anullsink" : "[o]"}`);
  const args = ["-v", "info", "-nostats", "-nostdin", ...(hw ? ["-hwaccel", "videotoolbox"] : []), ...inp(abs), "-filter_complex", graph.join(";"),
    ...(picture ? ["-map", "[v]", ...(still ? ["-frames:v", "1"] : []), "-f", "rawvideo", "pipe:1"] : ["-map", "[o]", "-f", "null", "-"])];
  signal?.throwIfAborted();
  const ch = spawnChild("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  if (ch.pid !== undefined) try { setPriority(ch.pid, NICE); } catch { /* not allowed here: it runs at the normal priority */ }
  stopOnAbort(ch, signal);
  const s: Samples = { luma: [], contrast: [], sharp: [], motion: [], hash: [] }, cuts: [number, number][] = [], tail: string[] = [];
  const env: number[] = [], envPeak: number[] = [], centroid: number[] = [], flatness: number[] = [], native: number[] = [], at = new Map<string, number>();
  let lufs: number | null = null;
  const n = w * h; // ffmpeg starts the decoded clock at 0 (the container start is already taken off), so every time here is in media seconds
  let pend: Buffer = Buffer.alloc(0), prev: Uint8Array | null = null, line = "";
  ch.stdout!.on("data", (d: Buffer) => {
    pend = pend.length ? Buffer.concat([pend, d]) : d;
    let o = 0;
    for (; o + n <= pend.length; o += n) { const f = pend.subarray(o, o + n); measure(f, w, h, prev, s); prev = Uint8Array.from(f); }
    pend = pend.subarray(o);
    if (o) onSample?.(s.luma.length);
  });
  const db = (v: string) => (v === "-inf" ? -120 : Math.max(-120, Number(v)));
  ch.stderr!.on("data", (d: Buffer) => {
    const lines = (line + d.toString()).split("\n");
    line = lines.pop()!;
    for (const l of lines) {
      let m;
      if ((m = /lavfi\.scd\.score: ([\d.]+), lavfi\.scd\.time: ([\d.]+)/.exec(l))) cuts.push([r3(+m[2]), r3(+m[1])]);
      else if ((m = /^\[(Parsed_ametadata_\d+) @ \S+\] frame:\d+\s+pts:\S+\s+pts_time:(\S+)/.exec(l))) at.set(m[1], Number(m[2]));
      else if ((m = /^\[(Parsed_ametadata_\d+) @ \S+\] lavfi\.astats\.Overall\.(Max|Min)_level=(\S+)/.exec(l))) {
        const q = Math.max(0, Math.floor((at.get(m[1]) ?? 0) / STEP + 1e-6)), v = Math.abs(Number(m[3]));
        while (native.length <= q) native.push(0);
        if (v > native[q]) native[q] = v;
      }
      else if ((m = /lavfi\.astats\.Overall\.Peak_level=(\S+)/.exec(l))) envPeak.push(r3(db(m[1])));
      else if ((m = /lavfi\.astats\.Overall\.RMS_level=(\S+)/.exec(l))) env.push(r3(db(m[1])));
      else if ((m = /lavfi\.aspectralstats\.1\.centroid=(\S+)/.exec(l))) centroid.push(Math.round(Number(m[1])) || 0);
      else if ((m = /lavfi\.aspectralstats\.1\.flatness=(\S+)/.exec(l))) flatness.push(r3(Number(m[1]) || 0));
      else if ((m = /^\s*I:\s+(-?[\d.]+) LUFS/.exec(l))) lufs = Number(m[1]);
      else { tail.push(l); if (tail.length > 12) tail.shift(); }
    }
  });
  const code = await new Promise<number | null>((ok) => { ch.once("error", () => ok(null)); ch.once("close", (c) => ok(c)); });
  signal?.throwIfAborted();
  if (code !== 0 || (picture && !s.luma.length)) return { ok: false as const, error: tail.filter((l) => /error|invalid|failed/i.test(l)).slice(-2).join(" ").trim() || `ffmpeg exited ${code}` };
  // per STEP: the power mean of its ENV levels and their peak
  const per = Math.round(STEP / ENV), n4 = Math.ceil(env.length / per), rms: number[] = [], peak: number[] = [];
  for (let q = 0; q < n4; q++) { const w = env.slice(q * per, (q + 1) * per); rms.push(powerMean(w)!); peak.push(Math.max(...envPeak.slice(q * per, (q + 1) * per))); }
  const fit = (xs: number[], fill: number) => Array.from({ length: n4 }, (_, q) => xs[q] ?? fill);
  const audio: Audio | null = sound && env.length ? { rms, peak, centroid: fit(centroid, 0), flatness: fit(flatness, 0), native_peak: fit(native, 0).map((v) => r3(v > 0 ? Math.max(-120, 20 * Math.log10(v)) : -120)), env,
    lufs: lufs !== null && lufs > -70 ? lufs : null } : null;
  return { ok: true as const, size: [w, h] as [number, number], samples: s, cuts, audio };
}

/** The measured sound of an audio file's first stream (the one decode the catalog makes), for a file that is no project's asset (soundbank.ts). */
export async function measureSound(abs: string, signal?: AbortSignal): Promise<Audio> {
  const r = await scan(abs, { kind: "audio", path: abs }, false, null, signal);
  if (!r.ok || !r.audio) throw new EditError(`cannot read the sound of ${abs}${r.ok ? "" : `: ${r.error}`}`, "decode_failed");
  return r.audio;
}

/** shots (cuts closer than MIN_SHOT to the previous boundary are dropped), each cut into pieces of at most MAX_PIECE seconds, with their measures */
function piecesOf(duration: number, s: Samples, cuts: [number, number][], audio: Catalog["audio"], still: boolean): Piece[] {
  const at = (k: number) => Math.min(Math.max(0, k), Math.max(0, s.luma.length - 1));
  if (still) return [{ start: 0, end: 0, shot: 0, thumb_t: 0, boundary: 1, luma: s.luma[0], contrast: s.contrast[0], sharp: s.sharp[0], motion: 0, rms: null, peak: null, hash: s.hash[0] }];
  const bounds: [number, number][] = [[0, 100]];
  for (const [t, score] of [...cuts].sort((x, y) => x[0] - y[0])) {
    if (t >= duration - MIN_SHOT) break;
    const last = bounds[bounds.length - 1];
    if (t - last[0] >= MIN_SHOT) bounds.push([t, score]); else if (bounds.length > 1 && score > last[1]) bounds[bounds.length - 1] = [t, score];
  }
  bounds.push([duration, 100]);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const [s0, c0] = bounds[i], [e0, c1] = bounds[i + 1], k = Math.max(1, Math.ceil((e0 - s0) / MAX_PIECE - 1e-9));
    for (let j = 0; j < k; j++) {
      const ps = s0 + ((e0 - s0) * j) / k, pe = s0 + ((e0 - s0) * (j + 1)) / k;
      let idx: number[] = [];
      if (s.luma.length) {
        for (let q = Math.ceil(ps / STEP - 1e-9); q * STEP < pe - 1e-9 && q < s.luma.length; q++) idx.push(q);
        if (!idx.length) idx = [at(Math.round(ps / STEP))];
      }
      const moving = idx.filter((q) => !(i > 0 && j === 0 && q * STEP - ps < STEP)); // the first sample after a cut differs from the shot before, not by motion
      const mid = idx.length > 4 ? idx.slice(Math.floor(idx.length * 0.1), Math.ceil(idx.length * 0.9)) : idx;
      const rep = mid.reduce((b, q) => (s.sharp[q] > s.sharp[b] ? q : b), mid[0] ?? 0);
      const win = audio ? audio.rms.map((_, q) => q).filter((q) => q * STEP >= ps - 1e-9 && q * STEP < pe - 1e-9) : [];
      const avg = (xs: number[]) => (idx.length ? r3(idx.reduce((t, q) => t + xs[q], 0) / idx.length) : 0);
      out.push({ start: r3(ps), end: r3(pe), shot: i, thumb_t: r3(idx.length ? rep * STEP : ps), boundary: r3(Math.min(1, Math.min(c0, c1) / SURE_CUT)),
        luma: avg(s.luma), contrast: avg(s.contrast), sharp: r3(median(idx.map((q) => s.sharp[q]))), motion: moving.length ? r3(moving.reduce((t, q) => t + s.motion[q], 0) / moving.length) : 0,
        rms: audio && win.length ? powerMean(win.map((q) => audio.rms[q])) : null, peak: audio && win.length ? Math.max(...win.map((q) => audio.peak[q])) : null, hash: idx.length ? s.hash[rep] : "" });
    }
  }
  return out;
}

const length = (a: Asset) => Number(a.kind === "video" ? (a.video_duration ?? a.duration) : a.duration) || 0;

/** Measure the file (hardware decoding when the platform has it and it works on this file, else software) into a catalog. */
async function build(abs: string, a: Asset, signal?: AbortSignal, onFrac?: (f: number) => void): Promise<Catalog> {
  const t0 = performance.now(), duration = length(a), expect = Math.max(1, duration / STEP);
  const tryHw = a.kind === "video" && HWACCEL && (await videoToolbox("decode"));
  const convert = conversionOf(a), lut = convert && usesLut(convert) ? holdLut(convert) : null; // until the last ffmpeg that reads it has exited: a scan settles only then
  let r: Awaited<ReturnType<typeof scan>>, decoder = tryHw ? "videotoolbox" : "software";
  try {
    r = await scan(abs, a, tryHw, lut, signal, (n) => onFrac?.(Math.min(1, n / expect)));
    if (!r.ok && tryHw) { r = await scan(abs, a, false, lut, signal, (n) => onFrac?.(Math.min(1, n / expect))); decoder = "software"; }
  } finally { if (lut) releaseFile(lut); }
  if (!r.ok) throw new EditError(`cannot index ${abs}: ${r.error}`, "decode_failed", "check the file plays (probe_media, preview_frame)");
  const dur = a.kind === "image" ? 0 : duration || r3((r.audio?.rms.length ?? r.samples.luma.length) * STEP);
  return { version: CATALOG_VERSION, source: abs, kind: a.kind, duration: r3(dur), step: STEP, size: r.size, decoder, made: Date.now(), seconds: r3((performance.now() - t0) / 1000),
    samples: r.samples, audio: r.audio, sound: r.audio ? soundOf(r.audio, dur) : null, cuts: r.cuts, pieces: piecesOf(dur, r.samples, r.cuts, r.audio, a.kind === "image"), faces: null };
}

async function saveCatalog(p: Project, abs: string, cat: Catalog, signal?: AbortSignal) {
  ensureDir(p.root, V.cacheDir(p.root));
  await writeFileWhenFree(catalogFile(p.root, abs), JSON.stringify(cat), p.root, signal);
}

/** The words of the whole file: the saved ones (currentWords; kept: true), else transcribed now and saved with the engine and model that made them. */
export async function wordsFor(p: Project, abs: string, signal?: AbortSignal) {
  const identity = asrIdentity(), had = currentWords(p.root, abs);
  if (had) return { ...had, kept: true };
  const file = transcriptFile(p.root, abs), r = await transcribe(abs, undefined, undefined, undefined, signal);
  const out = { language: r.language, words: r.words, ...identity };
  if (!identity) return { ...out, kept: false };
  ensureDir(p.root, V.cacheDir(p.root));
  await writeFileWhenFree(file, JSON.stringify(out), p.root, signal);
  return { ...out, kept: false };
}

/** the analyze_subject job of the whole file (what review's text_over_face reads too) */
function subjectOf(p: Project, abs: string, a: Asset) {
  if (a.kind === "image") return V.subjectJob(abs, { still: true, srcW: Number(a.width), srcH: Number(a.height), group: a.stream_group as number | undefined, root: p.root });
  return V.subjectJob(abs, { start: 0, duration: a.duration, fps: 6, container_start: a.container_start as number, pre: preRoll(a as any, a.fps as number), video_start: a.video_start as number,
    srcW: Number(a.width), srcH: Number(a.height), root: p.root });
}
/** `cat` with each piece's share of samples with a face, and the best detector score, from a cached subject analysis (a new catalog: a read one is shared) */
function withFaces(cat: Catalog, samples: V.Sample[]): Catalog {
  const pieces = cat.pieces.map((pc) => {
    const own = cat.kind === "image" ? samples : samples.filter((x) => x.t >= pc.start - 1e-6 && x.t < pc.end - 1e-6);
    const faces = own.filter((x) => x.kind === "face");
    return { ...pc, face: { share: own.length ? r3(faces.length / own.length) : 0, score: faces.length ? r3(Math.max(...faces.map((x) => x.score ?? 0))) : null } };
  });
  return { ...cat, pieces, faces: "yunet" };
}

const INDEXED = ["video", "image", "audio"];
type Progress = (done: number, total: number) => void;
/** Index the project's media (every video, image and audio asset, or `assets`): a file whose catalog exists for its version is skipped, so a second run
 *  does only what changed. words: transcribe the sound of files with none kept (an engine must be installed); subjects: run the face analysis
 *  (uv and the face model already downloaded). One file at a time, at a low priority; cancel stops the decode and writes nothing for that file. */
export async function indexMoments(p: Project, o: { assets?: string[]; words?: boolean; subjects?: boolean; signal?: AbortSignal; progress?: Progress } = {}) {
  const t0 = performance.now(), tl = p.load();
  for (const id of o.assets ?? []) if (!Object.hasOwn(tl.assets, id)) throw new EditError(`asset '${id}' not found`, "not_found", "pass asset ids from the project's assets");
  const list = Object.entries(tl.assets).filter(([id, a]) => INDEXED.includes(a.kind) && (!o.assets || o.assets.includes(id)));
  const out = { indexed: [] as string[], already: [] as string[], missing: [] as string[], failed: [] as { asset: string; error: string }[],
    words: { transcribed: [] as string[], kept: [] as string[], failed: [] as { asset: string; error: string }[], skipped: null as string | null },
    subjects: { analysed: [] as string[], kept: [] as string[], failed: [] as { asset: string; error: string }[], skipped: null as string | null }, seconds: 0 };
  // a file's analysis that fails is reported with that file and the next one goes on; an engine that cannot run at all stops that analysis for every file
  const soft = async (list: { asset: string; error: string }[], id: string, f: () => Promise<unknown>) => {
    try { await f(); return true; } catch (e) {
      if (o.signal?.aborted || !(e instanceof EditError)) throw e;
      list.push({ asset: id, error: e.message, code: e.code } as { asset: string; error: string });
      return false;
    }
  };
  const engine = transcribeEngine();
  if (o.words && !engine.available) out.words.skipped = engine.hint ?? "no transcription engine";
  const faceModel = V.modelCached(V.FACE_MODEL.name), uv = V.visionEngine().available;
  if (o.subjects && (!uv || !faceModel)) out.subjects.skipped = !uv ? "the vision helper needs uv (see capabilities.engines.vision)" : "the face model is not downloaded: run analyze_subject with allow_download once";
  const units = list.length * (1 + (o.words ? 1 : 0) + (o.subjects ? 1 : 0));
  let done = 0;
  const tick = (frac = 0) => o.progress?.(Math.min(units, done + frac), units);
  for (const [id, a] of list) {
    const abs = p.abs(a.path);
    if (!existsSync(abs)) { out.missing.push(id); done += units / list.length; tick(); continue; }
    let cat = readCatalog(p.root, abs);
    if (cat) out.already.push(id);
    else {
      try { cat = await build(abs, a, o.signal, tick); await saveCatalog(p, abs, cat, o.signal); out.indexed.push(id); }
      catch (e) { if (o.signal?.aborted || !(e instanceof EditError)) throw e; out.failed.push({ asset: id, error: e.message }); }
    }
    done++; tick();
    if (o.subjects) {
      if (cat && (a.kind === "video" || a.kind === "image")) {
        const d = await withHashes(() => subjectOf(p, abs, a), o.signal);
        if (V.isReady(d)) out.subjects.kept.push(id);
        else if (!out.subjects.skipped && (await soft(out.subjects.failed, id, () => V.compute(d, undefined, o.signal)))) out.subjects.analysed.push(id);
        if (V.isReady(d) && !cat.faces) { cat = withFaces(cat, V.readResult(d).samples); await saveCatalog(p, abs, cat, o.signal); }
        const last = out.subjects.failed.at(-1) as Dict | undefined; // the helper cannot run here at all: the other files are not tried
        if (last?.asset === id && ["unsafe_helper_dir", "missing_dependency", "model_not_cached", "reaper_lost"].includes(String(last.code))) out.subjects.skipped = String(last.error);
      }
      done++; tick();
    }
    if (o.words) {
      if (cat && (a.kind === "audio" || a.has_audio === true) && !out.words.skipped) {
        await soft(out.words.failed, id, async () => {
          const result = await wordsFor(p, abs, o.signal);
          (result.kept ? out.words.kept : out.words.transcribed).push(id);
        });
      }
      done++; tick();
    }
  }
  out.seconds = r3((performance.now() - t0) / 1000);
  return out;
}

// ------------------------------------------------------------------ search
/** the measured tags, each with the words (English and Vietnamese, compared without accents) a query names it by */
export const TAGS: Record<string, string[]> = {
  face: ["face", "faces", "mat", "khuon mat", "guong mat"], static: ["static", "still", "tinh", "dung yen"], moving: ["moving", "motion", "chuyen dong"],
  fast: ["fast", "quick", "nhanh"], dark: ["dark", "toi"], bright: ["bright", "sang"], sharp: ["sharp", "net"], blurry: ["blurry", "blur", "mo", "nhoe"],
  flat: ["flat", "blank", "phang"], loud: ["loud", "on ao"], quiet: ["quiet", "silent", "yen lang", "im lang"],
  transient: ["transient", "onset", "sound event", "tieng dong", "am thanh dot ngot"], tonal: ["tonal", "tone", "am sac"], noise: ["noise", "hiss", "wind", "tieng on", "nhieu"],
  rhythm: ["rhythm", "beat", "pulse", "music", "nhip", "nhac"], clipped: ["clipped", "clipping", "distorted", "meo tieng", "vo tieng"],
  speech: ["speech", "talking", "spoken", "loi noi"], duplicate: ["duplicate", "trung lap"], short: ["short", "ngan"], annotated: ["annotated", "labelled", "labeled", "ghi chu"],
};
/** seconds of sound around a detected event that its moment covers */
const EVENT_PAD = 0.15;
/** the tags that keep a moment out of a search unless include_excluded asks for them */
const EXCLUDING = ["dark", "overexposed", "flat", "blurry", "duplicate", "short"];
/** the sound measures of a range [s, e): its sections' kinds, the transients in it, clipped stretches, and whether speech was checked */
function soundIn(cat: Catalog, s: number, e: number, said: number, checked: boolean) {
  const snd = cat.sound;
  if (!snd) return null;
  const hit = <T extends { start: number; end: number }>(x: T) => x.end > s + 1e-6 && x.start < Math.max(e, s + 1e-3);
  const kinds = [...new Set(snd.sections.filter(hit).map((x) => x.kind))];
  return { kinds, events: snd.events.filter(hit), clipped: snd.clipped.filter(hit), rhythm: snd.rhythm, lufs: snd.lufs,
    // without a transcript nobody knows whether words are spoken here: "unchecked", never taken as none
    speech: said ? "heard" : checked ? "none heard" : "unchecked" };
}
function soundTags(x: ReturnType<typeof soundIn>) {
  if (!x) return [];
  const t: string[] = [];
  if (x.events.length && !x.rhythm) t.push("transient"); // in a sound with a steady pulse the onsets are its beats
  if (x.kinds.includes("tonal")) t.push("tonal");
  if (x.kinds.includes("noise")) t.push("noise");
  if (x.rhythm && x.kinds.some((k) => k !== "quiet")) t.push("rhythm");
  if (x.clipped.length) t.push("clipped");
  return t;
}
/** lower case, without accents (Vietnamese đ included), words split on anything that is not a letter or digit */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "").replace(/đ/gi, "d").toLowerCase();
const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** what the measures say of a piece: its tags, the reasons it is not usable (exclusions), and a quality score 0..1 */
function judge(pc: Piece, kind: string) {
  const tags: string[] = [], ex: { reason: string; value: number }[] = [];
  const picture = kind !== "audio", flat = picture && pc.contrast < 0.03;
  if (picture) {
    ex.push(...pictureFaults(pc));
    if (pc.luma < 0.25) tags.push("dark"); else if (pc.luma > 0.75) tags.push("bright");
    if (!flat && pc.sharp >= 0.1) tags.push("sharp");
    if (kind === "video") tags.push(pc.motion < 0.012 ? "static" : pc.motion < 0.05 ? "moving" : "fast");
    if (pc.face && pc.face.share >= 0.5) tags.push("face");
  }
  if (kind !== "image" && pc.end - pc.start < 0.5) ex.push({ reason: "short", value: r3(pc.end - pc.start) });
  if (pc.rms !== null) { if (pc.rms < -50) tags.push("quiet"); if ((pc.peak ?? -120) > -6) tags.push("loud"); }
  else if (kind === "video") tags.push("quiet");
  for (const e of ex) if (!tags.includes(e.reason) && Object.hasOwn(TAGS, e.reason)) tags.push(e.reason);
  const q = !picture ? (pc.rms === null ? 0 : clamp01((pc.rms + 60) / 45)) : sampleQuality(pc);
  return { tags, exclusions: ex, quality: r3(ex.length ? q * 0.3 : q) };
}

export interface FindOpts { query?: string; tags?: string[]; asset?: string; includeExcluded?: boolean; minQuality?: number; limit?: number }
const WEIGHT = { label: 1, words: 0.8, tag: 0.6, file: 0.3 };

/** the timeline places that play the range [s, e) of the asset forwards: the clip and the timeline time of the range's first frame it shows */
function placesOf(tl: Timeline, asset: string, s: number, e: number) {
  const out: { id: string; t: number }[] = [];
  for (const tr of tl.tracks) for (const c of tr.clips ?? []) {
    if (c.asset !== asset || !playsForward(c) || c.enabled === false) continue;
    const speed = Number(c.speed ?? 1) || 1, in0 = parseTime(c.in ?? 0), dur = clipDur(c), from = Math.max(s, in0), to = Math.min(e || s + 1e-3, in0 + dur * speed);
    if (to > from || (e === s && from >= in0 && from <= in0 + dur * speed)) out.push({ id: c.id, t: r3(clipStart(c) + (from - in0) / speed) });
  }
  return out;
}

type Shot = { asset: string; start: number; shot: number; kind: string; _hashes: string[]; _cat: string };
const dupMemo = new Map<string, Map<string, { asset: string; start: number; share: number }>>();
/** Which shots repeat an earlier one (in asset order, then time) of another shot or file: at least DUP_SHARE of their samples have a near-identical
 *  sample in it. Kept per set of catalogs (their files and versions), so a search after the first compares nothing. */
function duplicates(all: Shot[]) {
  const shots = all.filter((m) => m.kind !== "label" && m._hashes.length);
  const key = [...new Set(shots.map((m) => m._cat))].map((f) => `${f}:${statSync(f, { throwIfNoEntry: false })?.mtimeMs}`).join("|");
  const hit = dupMemo.get(key);
  if (hit) return hit;
  const out = new Map<string, { asset: string; start: number; share: number }>(), seen: { m: Shot; h: [number, number][] }[] = [];
  for (const m of shots) {
    const h = m._hashes.map(words2);
    let twin: { asset: string; start: number; share: number } | undefined;
    for (const x of seen) {
      if (x.m.asset === m.asset && x.m.shot === m.shot) continue;
      const share = nearShare(h, x.h);
      if (share >= DUP_SHARE) { twin = { asset: x.m.asset, start: x.m.start, share: r3(share) }; break; }
    }
    if (twin) out.set(`${m.asset}@${m.start}`, twin); else seen.push({ m, h });
  }
  if (dupMemo.size >= 16) dupMemo.delete(dupMemo.keys().next().value!);
  dupMemo.set(key, out);
  return out;
}

/** Search the catalogs of the project's media (see the top of this file for what a query matches). Every result is a source range with the asset,
 *  where the timeline already shows it, the add_clip that inserts it, and what each part of it came from. */
export function findMoments(p: Project, o: FindOpts = {}) {
  const tl = p.load(), placed = resolve(clone(tl));
  const limit = o.limit ?? 20;
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= 200)) throw new EditError("limit must be a whole number 1..200", "bad_value");
  if (o.asset !== undefined && !Object.hasOwn(tl.assets, o.asset)) throw new EditError(`asset '${o.asset}' not found`, "not_found");
  const want = (o.tags ?? []).map((x) => {
    const f = fold(x).trim(), hit = Object.entries(TAGS).find(([k, ws]) => k === f || ws.includes(f));
    if (!hit && !EXCLUDING.includes(f)) throw new EditError(`unknown tag '${x}'`, "bad_value", `tags: ${[...Object.keys(TAGS), "overexposed"].join(", ")}`);
    return hit ? hit[0] : f;
  });
  // tag words in the query filter like tags; the other words must each match a label, a transcript word or the file name
  let rest = ` ${words(o.query ?? "").join(" ")} `;
  for (const [k, ws] of Object.entries(TAGS)) for (const w of [...ws].sort((a, b) => b.length - a.length)) if (rest.includes(` ${w} `)) { rest = rest.replace(` ${w} `, " "); if (!want.includes(k)) want.push(k); }
  const terms = rest.trim().split(" ").filter(Boolean);
  const all: Dict[] = [], unindexed: string[] = [];
  for (const [id, a] of Object.entries(tl.assets)) {
    if (!INDEXED.includes(a.kind)) continue; // every file, also under an asset filter: a duplicate is judged against all of them
    const abs = p.abs(a.path), cat = existsSync(abs) ? readCatalog(p.root, abs) : null;
    if (!cat) { if (!o.asset || id === o.asset) unindexed.push(id); continue; }
    const tx = a.kind !== "image" ? readWords(p.root, abs) : null, name = basename(a.path), labels = (a.moments ?? []) as { start: number; end: number; label: string; by?: string }[];
    const ranges: { start: number; end: number; pc: Piece | null; label?: { label: string; by?: string }; event?: SoundEvent }[] = cat.pieces.map((pc) => ({ start: pc.start, end: pc.end, pc }));
    for (const m of labels) ranges.push({ start: m.start, end: m.end, pc: null, label: m });
    // each detected sound event is a moment of its own (padded for listening), unless the sound has a steady pulse: then the onsets are its beats
    if (cat.sound && !cat.sound.rhythm) for (const ev of cat.sound.events) ranges.push({ start: r3(Math.max(0, ev.start - EVENT_PAD)), end: r3(Math.min(cat.duration || Infinity, ev.end + EVENT_PAD)), pc: null, event: ev });
    for (const r of ranges) {
      // a labelled range is measured by the pieces it overlaps (its quality is theirs at best)
      const pcs = r.pc ? [r.pc] : cat.pieces.filter((x) => (cat.kind === "image" ? true : x.end > r.start && x.start < Math.max(r.end, r.start + 1e-3)));
      const base = pcs.length ? pcs.reduce((b, x) => (judge(x, cat.kind).quality > judge(b, cat.kind).quality ? x : b)) : null;
      const j = base ? judge(base, cat.kind) : { tags: [], exclusions: [], quality: 0 };
      const span = (s: number, e: number) => (cat.kind === "image" ? true : e > r.start - 1e-6 && s < Math.max(r.end, r.start + 1e-3));
      const lab = r.label ? [r.label] : labels.filter((m) => span(m.start, m.end));
      const said = tx?.words.filter((w) => w.start >= r.start - 1e-6 && w.start < Math.max(r.end, r.start + 1e-3)) ?? [];
      const snd = soundIn(cat, r.start, r.end, said.length, tx !== null);
      const tags = [...j.tags, ...(said.length ? ["speech"] : []), ...(lab.length ? ["annotated"] : []), ...soundTags(snd)];
      const own = r.pc && cat.kind !== "audio" && r.pc.contrast >= 0.03 ? cat.samples.hash.filter((_, q) => q * cat.step >= r.start - 1e-6 && q * cat.step < r.end - 1e-6) : [];
      all.push({ asset: id, file: name, kind: r.label ? "label" : r.event ? "sound" : cat.kind === "image" ? "still" : "shot", start: r.start, end: r.end, shot: r.pc?.shot ?? base?.shot ?? 0,
        thumb_t: r.pc ? r.pc.thumb_t : base ? Math.min(Math.max(base.thumb_t, r.start), Math.max(r.end, r.start)) : r.start, quality: j.quality,
        confidence: r.label ? 1 : r.event ? r.event.confidence : (r.pc?.boundary ?? 1),
        sound: snd && { kinds: snd.kinds, events: snd.events.length, clipped: snd.clipped.length > 0, rhythm: snd.rhythm, lufs: snd.lufs, speech: snd.speech, ...(r.event ? { event: r.event } : {}) },
        tags, exclusions: j.exclusions, labels: lab.map((m) => m.label), words: said.map((w) => w.text).join(" "),
        signals: !base ? null : cat.kind === "audio" ? { rms_db: base.rms, peak_db: base.peak }
          : { luma: base.luma, contrast: base.contrast, sharpness: base.sharp, motion: base.motion, rms_db: base.rms, peak_db: base.peak, face: base.face ?? null },
        provenance: { measures: `ffmpeg scdet + grey frame statistics every ${cat.step} s (${cat.decoder} decode)`, faces: base?.face ? "cached subject analysis (YuNet)" : null,
          words: said.length ? "transcript (whisper)" : null, labels: lab.length ? lab.map((m) => `annotate_moment by ${m.by ?? "unknown"}`) : null,
          sound: snd ? `ffmpeg astats/aspectralstats/ebur128 of the first audio stream: a detection of level and spectrum, not of what made the sound` : null },
        _hashes: own, _said: said.map((w) => fold(w.text)).join(" "), _lab: r.label ? fold(r.label.label) : "", _name: fold(name), _cat: catalogFile(p.root, abs) });
    }
  }
  // a shot that looks like an earlier one of another shot or file (the asset order, then time) is a duplicate of it
  const dups = duplicates(all as Shot[]);
  for (const m of all) {
    const twin = dups.get(`${m.asset}@${m.start}`);
    if (twin) { m.dup_of = { asset: twin.asset, start: twin.start }; (m.exclusions as Dict[]).push({ reason: "duplicate", value: twin.share }); (m.tags as string[]).push("duplicate"); m.quality = r3((m.quality as number) * 0.3); }
  }
  const results: Dict[] = [];
  let excluded = 0;
  for (const m of all) {
    if (o.asset && m.asset !== o.asset) continue;
    if (!want.every((k) => (m.tags as string[]).includes(k) || (m.exclusions as Dict[]).some((e) => e.reason === k))) continue;
    let score = 0;
    const matched: { term: string; field: string }[] = [];
    let ok = true;
    for (const t of terms) {
      const field = (m._lab as string).split(" ").includes(t) || (m._lab as string).includes(t) ? "label" : (m._said as string).split(" ").includes(t) ? "words" : (m._name as string).includes(t) ? "file" : null;
      if (!field) { ok = false; break; }
      matched.push({ term: t, field }); score += WEIGHT[field as keyof typeof WEIGHT];
    }
    if (!ok) continue;
    if (o.minQuality !== undefined && (m.quality as number) < o.minQuality) continue;
    const bad = (m.exclusions as Dict[]).length > 0 && !want.some((k) => (m.exclusions as Dict[]).some((e) => e.reason === k));
    if (bad && !o.includeExcluded) { excluded++; continue; }
    score += want.length * WEIGHT.tag + (m.quality as number) * 0.5;
    const { _hashes, _said, _lab, _name, _cat, ...shown } = m;
    const a = tl.assets[m.asset as string], len = r3((m.end as number) - (m.start as number));
    const on = placesOf(placed, m.asset as string, m.start as number, m.end as number), heard = m.sound && (a.kind === "audio" || a.has_audio === true);
    results.push({ ...shown, score: r3(score), matched, on_timeline: on, ...(heard && on.length ? { keep: { op: "keep_sound", id: on[0].id, ranges: [[m.start, m.end]] } } : {}),
      insert: a.kind === "image" ? { op: "add_clip", track: "main", asset: m.asset, duration: 3 } : { op: "add_clip", track: a.kind === "audio" ? "music" : "main", asset: m.asset, in: m.start, duration: len } });
  }
  results.sort((x, y) => (y.score as number) - (x.score as number) || String(x.asset).localeCompare(String(y.asset)) || (x.start as number) - (y.start as number));
  return { revision: tl.revision, query: o.query ?? "", tags: want, terms, total: results.length, excluded, results: results.slice(0, limit), indexed: Object.keys(tl.assets).filter((id) => INDEXED.includes(tl.assets[id].kind)).length - unindexed.length, unindexed,
    searched: "labels (annotate_moment), transcript words, file names and measured tags; no visual concept model: a word no label or transcript holds matches nothing. "
      + "A sound moment is a detected onset (level and spectrum), never identified: what made it (a bark, a voice, a door) is known only from a label or a transcript; speech is 'unchecked' where no transcript was made",
    speech_engine: (({ available, engine }) => ({ available, engine }))(transcribeEngine()) };
}
