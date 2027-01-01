// AI vision features run as an optional external tool: a Python helper (vision-py.ts) executed with `uv run --with ...`,
// so packages are fetched on demand and AgentCut core never needs them. Results are cached per file hash + params and are
// only computed by `prepare` (prepare.ts), never inside apply_ops.
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { hashOf, withHashes } from "./file-hash.ts";
import { ffmpegVersion, inputSeek, preRoll, TIE_BIAS } from "./media.ts";
import { matrixFor, conversionFor } from "./color.ts";
import type { SmoothPlan } from "./smooth.ts";
import { makeSmooth, SMOOTH_ENCODE, type SmoothJob } from "./smooth-run.ts";
import { type Dict, EditError, MATTE_MB, MATTE_MODELS, MATTE_PINS, type ModelPin, ORT_ENV, pictureColour, sizeText, type VideoFacts } from "./model.ts";
import { type Note, note } from "./notes.ts";
import { commitWhenFree, createFile, ensureDir, liveTemp, notWritable, partSibling, removeTemp, sweepDeadParts, tmpSibling, writeFileWhenFree } from "./safe-write.ts";
import { has, isExecutable, spawnChild, stopOnAbort } from "./proc.ts";
import { HELPER_BAD_SHA, HELPER_LUT, HELPER_NO_JOB_OBJECT, HELPER_PROGRESS, type HelperCmd, VISION_PY } from "./vision-py.ts";
import { release, totalmem } from "node:os";
import { lutSha, lutText } from "./hdr-lut.ts";
import { ROFORMER_PKGS, ROFORMER_PY, ROFORMER_PYTHON } from "./roformer-py.ts";
import { own } from "./own.ts";
import { userCache } from "./user-cache.ts";

// pinned so cached results and mattes stay reproducible; opencv 4.12 ships the YuNet face detector (cv2.FaceDetectorYN), whose model is a separate download (FACE_MODEL)
const CV = ["opencv-contrib-python-headless==4.12.0.88", "numpy==2.2.6"];
const REMBG = ["rembg[cpu]==2.0.86", "onnxruntime==1.31.1", "numpy==2.5.4", "pillow==13.0.0"];
const ORT = ["onnxruntime==1.31.1", "numpy==2.5.4"];
// follows the pins above: numpy 2.2.6 (CV) has no cp314 wheel and numpy 2.5.4 (REMBG) needs Python >= 3.12
const PYTHON = ">=3.12,<3.14";

/** Models live only in `<user cache>/models/<name>/<name>.onnx`: the helper runs with U2NET_HOME = the user cache, and rembg 2.0.86 keeps a
 *  matte model at `<U2NET_HOME>/models/<name>/<name>.onnx`; the face model sits in the same layout. Nothing under ~/.u2net is read. */
export const modelFile = (name: string) => join(userCache(), "models", name, `${name}.${own(PINNED_MODELS, name)?.ext ?? "onnx"}`);
export const modelCached = (name: string) => lstatSync(modelFile(name), { throwIfNoEntry: false })?.isFile() === true;

/** The YuNet face detector (opencv_zoo, 2023mar), pinned to a commit and a hash. It is fetched by `downloadModel`, only when the caller allows
 *  downloads; the helper hashes it against sha256 where it loads it, a file that was already there included. */
export const FACE_MODEL = {
  name: "face_detection_yunet_2023mar",
  url: "https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
  sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
  bytes: 232589,
};
/** Deezer's Spleeter 2-stems (MIT), as sherpa-onnx exported it: one model per stem, magnitude spectrogram in, that stem's magnitude out. */
const spleeter = (stem: string, sha256: string, bytes: number): ModelPin => ({ name: `spleeter_2stems_${stem}`, url: `https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems/resolve/7001ba316a615cacddb3f9ef3ec416661a277e26/${stem}.onnx`, sha256, bytes });
export const STEM_MODELS = [spleeter("vocals", "bdc16ab6bf6117ddd4842c19e80e40e2be188fc555295064d424616b0224ac97", 39318336), spleeter("accompaniment", "671ace17acd3720674a2bc14de32ac6292453dec20d9eb0ba4255d4ad8e3d8c0", 39318343)];
/** Kimberley Jensen's Mel-Band RoFormer vocal model: the author's own PyTorch checkpoint, run by roformer-py.ts (there is no official ONNX). */
export const ROFORMER: ModelPin = { name: "mel_band_roformer", ext: "ckpt", bytes: 913106900, sha256: "87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e",
  url: "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/ac9b0614ab3cd7f77219e18ba494dfd93956c348/MelBandRoformer.ckpt", licence: "MIT (the model card); its training data is not published" };
/** Models that AgentCut fetches and verifies itself, by name: the face model, every matte model (MATTE_PINS), the stem models and the voice model. */
const PINNED_MODELS: Record<string, ModelPin> = { [FACE_MODEL.name]: FACE_MODEL, ...MATTE_PINS, ...Object.fromEntries([...STEM_MODELS, ROFORMER].map((m) => [m.name, m])) };

/** What the voice model's Python packages add (ROFORMER_PKGS), by platform-arch: the wheels downloaded and their size unpacked. A platform not listed has
 *  no wheels for them. */
const VOICE_PACKAGES: Record<string, { download_mb: number; disk_mb: number }> = {
  "darwin-arm64": { download_mb: 218, disk_mb: 850 }, "win32-x64": { download_mb: 250, disk_mb: 915 }, "linux-x64": { download_mb: 364, disk_mb: 1263 }, "linux-arm64": { download_mb: 311, disk_mb: 1110 },
};
/** The machine, as far as the voice model cares. memory: what this process may use (a container's limit counts). */
export const machine = { platform: process.platform as string, arch: process.arch as string, release: release(), memory: () => Math.min(totalmem(), process.constrainedMemory?.() || Infinity) };
/** Below this the voice model is refused: it holds several GB while it runs. A machine sold as 8 GB passes. */
const VOICE_MIN_BYTES = 7.5e9;
export const USE_SPLEETER = "use the default model instead: separate_audio model=spleeter (39 MB models, under 1 GB of memory)";
// torch's macOS wheel is built for macOS 14 (Darwin 23) and newer
const voicePackages = () => (machine.platform === "darwin" && parseInt(machine.release, 10) < 23 ? undefined : own(VOICE_PACKAGES, `${machine.platform}-${machine.arch}`));
const voiceBlocked = () => (!voicePackages() ? "platform" as const : machine.memory() < VOICE_MIN_BYTES ? "memory" as const : null);
/** Why the voice model cannot run on this machine, or null. */
export function voiceRefusal(): string | null {
  const why = voiceBlocked();
  return !why ? null : why === "platform" ? `the roformer model's PyTorch packages do not exist for ${machine.platform} ${machine.arch}`
    : `the roformer model needs a machine with 8 GB of memory; this one has ${(machine.memory() / 1e9).toFixed(1)} GB`;
}
export function requireVoiceMachine(jobs: Derived[]) {
  const why = jobs.some(isVoiceModel) ? voiceRefusal() : null;
  if (why) throw new EditError(why, "unsupported_machine", `nothing was downloaded or run; ${USE_SPLEETER}`);
}
/** What the voice model costs here: seconds to load plus seconds per second of sound, peak memory, stem MB per second of sound. Measured on an Apple M2
 *  (its GPU, and its CPU); other machines differ. blocked: why it cannot run here. */
export function voiceFacts() {
  const gpu = machine.platform === "darwin" && machine.arch === "arm64";
  return { gpu, load_s: 10, rate: gpu ? 0.8 : 2.5, memory_gb: gpu ? 5 : 4, mb_per_s: 0.4, blocked: voiceBlocked() };
}
export function voiceEstimate(seconds: number) {
  const f = voiceFacts();
  return { seconds: Math.max(1, Math.round(f.load_s + seconds * f.rate)), memory_gb: f.memory_gb, disk_mb: Math.max(1, Math.round(seconds * f.mb_per_s)), device: f.gpu ? "Apple GPU" : "CPU" };
}
const isVoiceModel = (d: Derived) => d.job.engine === "roformer";
/** What uv runs a job with: the voice model has its own helper, Python and environment, so the other features keep theirs. */
const runtimeOf = (d: Derived) => isVoiceModel(d) ? { script: ROFORMER_PY, python: ROFORMER_PYTHON, pkgs: ROFORMER_PKGS } : { script: VISION_PY, python: PYTHON, pkgs: helperSpec(d.kind)!.pkgs };
/** A face counts from this detector score up; below FACE_SURE a result warns that it may not be a face. Fixed, not tuned. */
export const FACE_MIN = 0.6, FACE_SURE = 0.9;
const approxMb = (bytes: number) => +(bytes / 1e6).toFixed(2);

/** The models these jobs need that are not in the models dir yet: a matte model for each matte job, the face model for any subject job, both stem models for a stems job. */
export function modelsToDownload(jobs: Derived[]) {
  const need = new Map<string, { model: string; approx_mb: number; path: string }>();
  for (const d of jobs)
    for (const model of helperSpec(d.kind)?.models(d) ?? [])
      if (!modelCached(model)) need.set(model, { model, approx_mb: own(MATTE_MB, model) ?? approxMb(PINNED_MODELS[model].bytes), path: modelFile(model) });
  return [...need.values()];
}
export type Download = ReturnType<typeof modelsToDownload>[number] & { python_packages?: { download_mb: number; disk_mb: number } };
/** Everything these jobs still need fetched: the missing model files, and for the voice model the Python packages uv has not installed yet (asked for
 *  like a model: they are hundreds of MB). approx_mb is 0 when only the packages are missing. */
export async function downloadsFor(jobs: Derived[], signal?: AbortSignal): Promise<Download[]> {
  const need: Download[] = modelsToDownload(jobs), voice = jobs.find(isVoiceModel), python_packages = voicePackages();
  if (!voice || !python_packages || await installed(voice, signal)) return need;
  const model = need.find((n) => n.model === ROFORMER.name);
  if (model) model.python_packages = python_packages;
  else need.push({ model: ROFORMER.name, approx_mb: 0, path: modelFile(ROFORMER.name), python_packages });
  return need;
}
const downloadText = (n: Download) => `${n.model} (${[n.approx_mb ? `${sizeText(n.approx_mb)}${n.python_packages ? " model" : ""}` : "",
  n.python_packages ? `Python packages ${sizeText(n.python_packages.download_mb)} download, ${sizeText(n.python_packages.disk_mb)} on disk` : ""].filter(Boolean).join(" + ")})`;
/** The error for models that are missing while downloads are not allowed; `models` carries the list (model, approx_mb, path) for callers that ask for consent. */
export const modelNotCached = (need: Download[]) => new EditError(`a model is not downloaded: ${need.map(downloadText).join(", ")}`, "model_not_cached",
  `nothing was downloaded or run; models are fetched only on request: run with allow_download=true (CLI: prepare --allow-download, subject --allow-download; MCP: allow_download=true on prepare or analyze_subject) to download ${need.map((n) => `${downloadText(n)} to ${n.path}`).join("; ")}, or put the file there`, undefined, { models: need });

/** what pin_to's helper packages weigh, measured on macOS arm64 */
const CV_PACKAGES = { download_mb: 50, disk_mb: 150 };
/** What a first run of d's helper would still fetch, as the entry a consent dialog shows; none once uv has the packages. The page asks before that
 *  download; the CLI and MCP fetch them on the first run, as for every vision op. */
export async function packagesNeeded(d: Derived, signal?: AbortSignal): Promise<Download[]> {
  return (await installed(d, signal)) ? [] : [{ model: "opencv", approx_mb: 0, path: "uv's cache", python_packages: CV_PACKAGES }];
}

/** No bytes for this long ends a download: a 176 MB model may take as long as it needs while data keeps arriving. */
const DOWNLOAD_IDLE_MS = 60_000;
/** Fetch `m` into the models dir. The body is streamed to a temp name beside the target while its size is counted and its sha256 taken; only a body
 *  of exactly `m.bytes` bytes with the pinned sha256 is renamed into place. A failure the process survives leaves no model or temp file (empty
 *  directories may remain); a killed download's part file is removed by the next download of that model.
 *  A failure the network or the host may not repeat (HTTP 408, 429 or 5xx, a network error, a stall: no data for `idleMs`, 60 s) is tried again,
 *  DOWNLOAD_TRIES times in all, after the waits in DOWNLOAD_WAITS_MS, each try from the first byte; the last one's is `model_download_failed`.
 *  Any other status and a mismatch are `model_download_failed` at once; an abort, also during a wait, rethrows its reason.
 *  `idleMs` is for tests; callers leave it. `onBytes(done)` is called with 0 before each request is sent (a slow connect still shows), then after
 *  every chunk with the bytes stored so far, so the last call is the pin's size; an error it throws passes through unchanged (the part file is
 *  still removed). */
export async function downloadModel(m: ModelPin, signal?: AbortSignal, idleMs = DOWNLOAD_IDLE_MS, onBytes?: (done: number) => void) {
  const whys: string[] = [];
  for (let i = 0; ; i++) {
    try { return await fetchOnce(m, signal, idleMs, onBytes); }
    catch (e) {
      if (!(e instanceof Retryable)) throw e;
      whys.push(e.message);
      if (i + 1 === DOWNLOAD_TRIES) throw downloadFailed(m, `${new Set(whys).size === 1 ? `${whys[0]}, on each of` : `${whys.join(", then ")}, on`} ${DOWNLOAD_TRIES} tries: the network or the model's host is failing, not the project`);
      try { await sleep(DOWNLOAD_WAITS_MS[i], undefined, { signal }); } catch { throw signal!.reason; }
    }
  }
}
const DOWNLOAD_TRIES = 3, DOWNLOAD_WAITS_MS = [500, 2000];
/** a try failed in a way the next one may not repeat */
class Retryable extends Error {}
const downloadFailed = (m: ModelPin, why: string) => new EditError(`could not download ${m.name}: ${why}`, "model_download_failed",
  `nothing was written; fetch ${m.url} yourself and put it at ${modelFile(m.name)} (sha256 ${m.sha256}, ${m.bytes} bytes), or retry later`);
async function fetchOnce(m: ModelPin, signal: AbortSignal | undefined, idleMs: number, onBytes?: (done: number) => void) {
  signal?.throwIfAborted();
  const file = modelFile(m.name), base = userCache();
  sweepDeadParts(file);
  const fail = (why: string) => downloadFailed(m, why);
  // one controller for the idle timer and the caller's signal
  const ctl = new AbortController(), stop = () => ctl.abort(signal?.reason);
  let idle = false, timer: ReturnType<typeof setTimeout> | undefined, tmp: string | undefined, fd: number | undefined, fromCallback: { error: unknown } | undefined;
  const report = (done: number) => { try { onBytes?.(done); } catch (e) { fromCallback = { error: e }; throw e; } };
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; ctl.abort(); }, idleMs); timer.unref?.(); };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    report(0);
    arm();
    // only what fetch and the body stream throw is the network's; a failed write below is not tried again
    const net = (e: any) => new Retryable(idle ? `no data for ${idleMs / 1000} s` : String(e?.message ?? e));
    const res = await fetch(m.url, { signal: ctl.signal }).catch((e) => { throw net(e); });
    if (!res.ok) throw [408, 429].includes(res.status) || res.status >= 500 ? new Retryable(`HTTP ${res.status}`) : fail(`HTTP ${res.status}`);
    const hash = createHash("sha256");
    let n = 0;
    const body = async function* () { try { yield* res.body as unknown as AsyncIterable<Uint8Array>; } catch (e) { throw net(e); } };
    for await (const c of body()) {
      arm();
      if ((n += c.length) > m.bytes) throw fail(`the download is larger than the expected ${m.bytes} bytes`);
      hash.update(c);
      if (fd === undefined) { const t = partSibling(file, base); try { fd = openSync(t, "wx", 0o644); } catch (e: any) { throw notWritable(e) ?? e; } tmp = t; } // tmp is set only once the name is ours
      for (let at = 0; at < c.length;) at += writeSync(fd, c, at);
      report(n);
    }
    if (fd !== undefined) { closeSync(fd); fd = undefined; }
    if (n !== m.bytes) throw fail(`got ${n} bytes, expected ${m.bytes}`);
    if (hash.digest("hex") !== m.sha256) throw fail("the sha256 does not match");
    await commitWhenFree(tmp!, file, signal);
  } catch (e: any) {
    if (signal?.aborted) throw signal.reason;
    if (fromCallback) throw fromCallback.error;
    throw e instanceof EditError || e instanceof Retryable ? e : fail(String(e?.message ?? e));
  } finally {
    clearTimeout(timer); signal?.removeEventListener("abort", stop);
    ctl.abort(); // a body not read to its end (an error status, a failed check) is closed, not left open past this try
    if (fd !== undefined) closeSync(fd);
    if (tmp) await removeTemp(tmp);
  }
}
export const cacheDir = (root?: string) => (root ? join(root, ".agentcut", "cache") : join(userCache(), "vision"));

/** sha256 of the file content, from the memo (file-hash.ts): the job builders are synchronous, so a file not yet hashed throws NeedsHash */
function fileHash(path: string): string {
  if (!statSync(path, { throwIfNoEntry: false })) throw new EditError(`media file not found: ${path}`, "not_found", "restore the file, or move its clips to the new path (validate lists the steps), before prepare");
  return hashOf(path);
}

const scriptHash = createHash("sha256").update(VISION_PY).digest("hex").slice(0, 12);
const voiceScriptHash = createHash("sha256").update(ROFORMER_PY).digest("hex").slice(0, 12);
export const cacheKey = (path: string, params: unknown, script = scriptHash) =>
  createHash("sha256").update(`${fileHash(path)}|${script}|${JSON.stringify(params)}`).digest("hex").slice(0, 20);

/** A derived asset (analysis JSON or alpha matte) in the cache: `file` exists once it was computed. Ops only look it up;
 *  `compute` (run by prepare, never inside apply_ops) produces it. `frames` estimates the helper's work for progress. */
export interface Derived { kind: Kind; file: string; job: Record<string, unknown>; root?: string; frames: number; w?: number; h?: number; seconds?: number }
/** A stems job writes two files: `file` holds the voice and is committed last, beside it the music (stemFile). */
export const stemFile = (d: Derived, stem: string) => d.file.replace(/\.voice\.flac$/, `.${stem}.flac`);

/** A derived asset made by FFmpeg alone, with no helper, no package and no model: `run` writes it to the temp `tmp` and commits it. */
interface LocalSpec {
  label: string; ext: (job: Dict) => string; files: (d: Derived) => string[];
  run: (d: Derived, tmp: string, onFrames?: (n: number) => void, signal?: AbortSignal) => Promise<void>;
}

/** Each kind of derived asset: the helper command that makes it, the op it serves (named in errors), the packages uv runs it with and what a first
 *  run downloads, the cache file's extension, the models it loads, the files it leaves in the cache (`file` last: it marks the result ready), and
 *  where the helper writes (`out`: the job fields naming the temp files; a JSON analysis answers on stdout instead), what must exist before it runs
 *  (`setup`), and how its result is checked and committed from the temp `tmp` (a JSON analysis is written from the result itself). */
interface KindSpec {
  cmd: HelperCmd; label: string; pkgs: string[]; firstRun: string; ext: (job: Dict) => string; models: (d: Derived) => string[]; env?: Record<string, string>;
  files: (d: Derived) => string[]; out?: (tmp: string) => Dict; setup?: () => void; commit: (d: Derived, tmp: string, r: any, signal?: AbortSignal) => Promise<void>;
}
const json: KindSpec["commit"] = (d, _tmp, r, signal) => writeFileWhenFree(d.file, JSON.stringify(r), baseOf(d), signal);
const KINDS = {
  subject: { cmd: "subject", label: "subject analysis", pkgs: CV, firstRun: "opencv (~40 MB)", ext: () => ".json", models: () => [FACE_MODEL.name], files: (d) => [d.file], commit: json },
  track: { cmd: "track", label: "track_to", pkgs: CV, firstRun: "opencv (~40 MB)", ext: () => ".json", models: () => [], files: (d) => [d.file], commit: json },
  surface: { cmd: "surface", label: "pin_to", pkgs: CV, firstRun: "opencv (~40 MB)", ext: () => ".json", models: () => [], files: (d) => [d.file], commit: json },
  matte: {
    cmd: "matte", label: "remove_background", pkgs: REMBG, firstRun: "rembg + onnxruntime", ext: (job) => (job.kind === "image" ? ".png" : ".mov"),
    models: (d) => [String(d.job.model)], get env() { return { U2NET_HOME: userCache() }; }, files: (d) => [d.file], out: (tmp) => ({ out: tmp }),
    setup: () => ensureDir(userCache(), join(userCache(), "models")), // rembg looks for the model under <U2NET_HOME>/models
    commit: async (d, tmp, r, signal) => {
      // never cache a matte that holds no frames (the cache is trusted by existence alone)
      if (!(r?.frames >= 1)) throw new EditError(`vision helper wrote a matte with no frames (${d.job.path})`, "vision_failed", "check the media file decodes (probe_media); nothing was cached");
      await commitWhenFree(tmp, d.file, signal);
    },
  },
  stems: {
    cmd: "separate", label: "separate_audio", pkgs: ORT, firstRun: "onnxruntime (or PyTorch for the roformer model)", ext: () => ".voice.flac", models: (d) => (isVoiceModel(d) ? [ROFORMER.name] : STEM_MODELS.map((m) => m.name)),
    files: (d) => [stemFile(d, "music"), d.file], out: (tmp) => ({ out: tmp, out_music: `${tmp}.music` }),
    commit: async (d, tmp, r, signal) => {
      if (!(r?.samples >= 1)) throw new EditError(`separate_audio decoded no sound from ${d.job.path}`, "vision_failed", "check the media file has an audio stream (probe_media); nothing was cached");
      await commitWhenFree(`${tmp}.music`, stemFile(d, "music"), signal);
      await commitWhenFree(tmp, d.file, signal); // last: the voice file is what marks the pair ready
    },
  },
  smooth: {
    label: "smooth_slow_motion", ext: () => ".mp4", files: (d) => [d.file],
    run: async (d, tmp, onFrames, signal) => {
      await makeSmooth(d.job as unknown as SmoothJob, [d.w!, d.h!], tmp, onFrames, signal);
      await commitWhenFree(tmp, d.file, signal);
    },
  },
} satisfies Record<string, KindSpec | LocalSpec>;
export type Kind = keyof typeof KINDS;
/** The table entry of `kind`, as one type (the table's entries have their own) */
const specOf = (kind: Kind): KindSpec | LocalSpec => KINDS[kind];
/** The entry of a kind the Python helper makes; null for one FFmpeg makes alone */
const helperSpec = (kind: Kind): KindSpec | null => { const s = specOf(kind); return "run" in s ? null : s; };
/** The files `d` leaves in the cache (cache.ts counts them as referenced). */
export const outputFiles = (d: Derived): string[] => KINDS[d.kind].files(d);
export const isReady = (d: Derived) => outputFiles(d).every((f) => existsSync(f));
/** `cuts` (subject): the source times of the shot changes in the analysed range (the first frame of each new shot); a still has none.
 *  `shot` (track): the shot changes that start and end the tracked shot, the only one the samples are of; null = the range does */
export const readResult = (d: Derived): { samples: Sample[]; cuts?: number[]; shot?: [number | null, number | null] } => JSON.parse(readFileSync(d.file, "utf8"));

/** The run dirs' folder, as named (helperRoot checks it before a run); a run dir is `vision-<pid>-<mkdtemp suffix>` (runPid: its pid, null for any other name). */
export const helperRuns = () => join(userCache(), "helper-runs");
export const runPid = (name: string) => { const m = /^vision-(\d+)-[A-Za-z0-9]{6}$/.exec(name); return m ? Number(m[1]) : null; };

/** `<user cache>/helper-runs`, where every run dir lives. Resolved to a canonical absolute path, then checked before anything is written:
 *  every directory from there up to the filesystem root (the home dir is no stopping point: the parent search goes above it) must be a real directory
 *  owned by this user or root and not group- or world-writable (the sticky bit does not matter: it stops deletion, not creating entries;
 *  only the home dir itself may be group-writable), and `helper-runs`
 *  itself must be a real directory owned by this user with mode 0700 (created so if missing). Anything else is refused with
 *  `unsafe_helper_dir`. Windows has no uid or mode bits: there only the real-directory checks apply. */
function helperRoot(): string {
  const base = userCache(), uid = process.getuid?.(), posix = uid !== undefined;
  const refuse = (dir: string, why: string, fix: string) => new EditError(`the vision helper's run dir is refused: ${dir} ${why}`, "unsafe_helper_dir",
    "nothing was written or run; the helper runs only under a directory in the user cache (~/.cache/agentcut, or AGENTCUT_CACHE) that only you can write; "
    + fix);
  let top = base; // the deepest part of the cache path that exists; what is missing below it is created here, under a checked parent
  while (!lstatSync(top, { throwIfNoEntry: false })) top = dirname(top);
  const real = realpathSync(top);
  let home: string | undefined;
  try { home = realpathSync(homedir()); } catch { /* no home: no exemption */ }
  for (let d = real; ; d = dirname(d)) {
    const st = lstatSync(d), isHome = d === home;
    // the home dir may be group-writable (user-private groups); no other directory on the way may be group- or world-writable
    const loose = posix && (st.mode & (isHome ? 0o002 : 0o022)) !== 0;
    if (!st.isDirectory() || (posix && st.uid !== uid && st.uid !== 0) || loose) throw refuse(d, "is not a directory that only you can write", `if ${d} is yours, make it private with: chmod go-w ${d}`);
    if (d === dirname(d)) break;
  }
  const root = join(real, relative(top, base), "helper-runs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  const why = "is not a private directory (owner you, mode 0700)";
  if (!st.isDirectory()) throw refuse(root, why, `remove ${root} (rm ${root}); the next run creates it again`);
  if (posix && st.uid !== uid) throw refuse(root, why, `${root} belongs to another user; point AGENTCUT_CACHE at a directory you own, or have its owner or an administrator remove it`);
  if (posix && (st.mode & 0o777) !== 0o700) throw refuse(root, why, `if ${root} is yours, make it private with: chmod 700 ${root}`);
  return root;
}

/** The helper is only ever run from a private dir that this process just created under helperRoot(), never from a cache or project path.
 *  This check runs right before every spawn: the bytes on disk must be exactly the embedded script. */
export function checkHelper(script: string, embedded = VISION_PY) {
  let sha: string | undefined;
  try { sha = createHash("sha256").update(readFileSync(script)).digest("hex"); } catch { /* unreadable: refused below */ }
  if (sha !== createHash("sha256").update(embedded).digest("hex")) throw new EditError("the vision helper script on disk is not the embedded script", "unsafe_helper", "AgentCut did not run it; retry, and check that nothing else writes to the temp dir");
}

const PROGRESS = new RegExp(`^${HELPER_PROGRESS} (\\d+)$`);

/** The uv to run: AGENTCUT_UV or `uv` on PATH. A path is made absolute here, because the cwd changes before the spawn. */
const uvCommand = () => { const u = process.env.AGENTCUT_UV || "uv"; return /[\\/]/.test(u) ? resolve(u) : u; };
/** Is uv there? A file or PATH lookup: uv is never started. */
const uvFound = () => { const uv = uvCommand(); return /[\\/]/.test(uv) ? isExecutable(uv) : has(uv); };
/** Names every distinct job kind of a batch and what its first run downloads. */
const uvMissing = (specs: KindSpec[]) => {
  const all = (f: (s: KindSpec) => string) => [...new Set(specs.map(f))].join(" and ");
  return new EditError(`${all((s) => s.label)} ${new Set(specs.map((s) => s.label)).size > 1 ? "need" : "needs"} uv (runs the Python vision helper)`, "missing_dependency",
    "install uv (`brew install uv`, or `curl -LsSf https://astral.sh/uv/install.sh | sh`) or set AGENTCUT_UV=/path/to/uv; the first run downloads " + all((s) => s.firstRun));
};
/** Jobs that must run need uv: checked before the model gate and any download, so a missing uv is reported first and nothing is fetched. */
export function requireUv(ds: Derived[]) {
  const specs = ds.flatMap((d) => helperSpec(d.kind) ?? []);
  if (specs.length && !uvFound()) throw uvMissing(specs);
}

/** What `capabilities` says about the vision engine. A file or PATH lookup: uv is never started and nothing is downloaded. */
export function visionEngine() {
  return {
    available: uvFound(),
    features: ["analyze_subject (runs uv when called)", ...["auto_reframe", "track_to", "pin_to", "remove_background", "separate_audio"].map((o) => `${o} (records a request; prepare computes it with uv)`)],
    matte_models: "see matte_models",
    face_model: { name: FACE_MODEL.name, approx_mb: approxMb(FACE_MODEL.bytes), cached: modelCached(FACE_MODEL.name) },
    models_note: "no model is downloaded without allow_download",
  };
}

/** Runs the helper (`root` = helperRoot()) from a fresh private (0700) run dir `helper-runs/vision-<pid>-xxxxxx`, removed afterwards even on failure or abort
 *  (best effort: a cleanup error never replaces the result; a SIGKILL leaves the dir behind, which cache.ts sweepStale removes once its pid is gone). The dir is also the spawn's cwd, and uv gets
 *  --no-config; with every ancestor of the dir owned by this user or root and closed to others, no other folder chooses uv's settings. */
async function runHelper(root: string, d: Derived, out: string, allowDownload: boolean, onFrames?: (n: number) => void, signal?: AbortSignal, offline = false): Promise<any> {
  const uv = uvCommand();
  const job: Dict = { ...d.job, ...helperSpec(d.kind)!.out?.(out) };
  const dir = mkdtempSync(join(root, `vision-${process.pid}-`));
  try {
    const script = join(dir, "helper.py");
    createFile(script, runtimeOf(d).script, 0o600);
    if (typeof d.job.convert === "string" && lutSha(d.job.convert)) createFile(join(dir, HELPER_LUT), lutText(d.job.convert), 0o600);
    return await spawnHelper(uv, dir, script, d, job, allowDownload, onFrames, signal, offline);
  } finally { await removeTemp(dir); }
}

function spawnHelper(uv: string, dir: string, script: string, d: Derived, job: Record<string, unknown>, allowDownload: boolean, onFrames?: (n: number) => void, signal?: AbortSignal, offline = false): Promise<any> {
  const { python, pkgs, script: embedded } = runtimeOf(d);
  checkHelper(script, embedded);
  const spec = helperSpec(d.kind)!, env = { ...process.env, ...ORT_ENV, ...spec.env, ...(offline ? { UV_OFFLINE: "1" } : {}) };
  return new Promise((res, rej) => {
    const ch = spawnChild(uv, ["run", "--no-project", "--no-config", "--quiet", ...uvEnv(python, pkgs, allowDownload), "python", "-I", script, JSON.stringify(job)], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"], group: true }) as ChildProcessWithoutNullStreams; // group: uv starts python
    // stdin is the stop channel: the helper exits when it reads EOF (we close it on abort, and it closes when this process dies)
    ch.stdin.on("error", () => {});
    stopOnAbort(ch, signal);
    let stdout = "", err = "", partial = "";
    ch.stdout.on("data", (b) => { stdout += b; });
    ch.stderr.on("data", (b) => {
      const lines = (partial + b).split("\n");
      partial = lines.pop() ?? "";
      for (const l of lines) { const m = PROGRESS.exec(l); if (m) onFrames?.(Number(m[1])); else err += l + "\n"; }
    });
    ch.on("error", (e: any) => rej(e.code === "ENOENT"
      ? uvMissing([spec])
      : new EditError(`vision helper failed to start (${job.cmd}): ${e.message}`, "vision_failed")));
    ch.on("close", (code) => {
      if (signal?.aborted) return rej(signal.reason);
      if (code !== 0) {
        const named = spec.models(d).filter(modelCached).map(modelFile);
        const model = named.length ? named.join(" or ") : null; // named only when the file exists; the helper hashes it before it loads it
        const detail = `vision helper failed (${job.cmd}): ${(err + partial).trim().split("\n").slice(-4).join(" | ").slice(0, 500)}`;
        const bad = (err + partial).split(HELPER_BAD_SHA)[1]?.split("\n")[0].trim();
        if (model && bad) return rej(new EditError(detail, "vision_failed", `the model file ${bad} is not the pinned file (its sha256 differs): delete it and run with allow_download=true to fetch it again`));
        if ((err + partial).includes(HELPER_NO_JOB_OBJECT)) return rej(new EditError(detail, "vision_failed", "Windows did not let the vision helper set up the kill-on-close job object it needs so its ffmpeg processes end with it (the Windows error code is in the message); most often AgentCut itself runs inside a job that forbids nested jobs (some sandboxes and service wrappers): run it outside that, and retry"));
        if (/No interpreter found/.test(err + partial)) return rej(new EditError(detail, "vision_failed", `the vision helper needs a Python ${python}; install one with \`uv python install 3.12\` (or put one on PATH), or run with allow_download=true so uv may fetch one, and retry`));
        return rej(new EditError(detail, "vision_failed",
          "the first run needs network access for uv to download packages; check the media file decodes (probe_media)"
          + (model ? `; if the error is about loading the model, the model file ${model} may be damaged: delete it and run with allow_download=true` : "")));
      }
      try { res(JSON.parse(stdout)); } catch { rej(new EditError(`vision helper printed no JSON: ${stdout.slice(0, 200)}`, "vision_failed")); }
    });
  });
}

const uvEnv = (python: string, pkgs: string[], allowDownload: boolean) => ["--python", python, ...(allowDownload ? [] : ["--no-python-downloads"]), ...pkgs.flatMap((p) => ["--with", p])];
/** Can uv run d's environment without fetching anything? Asked offline, from the same kind of private run dir as the helper. */
async function installed(d: Derived, signal?: AbortSignal): Promise<boolean> {
  if (!uvFound()) return false;
  const { python, pkgs } = runtimeOf(d), dir = mkdtempSync(join(helperRoot(), `vision-${process.pid}-`));
  try {
    return await new Promise((res, rej) => {
      const ch = spawnChild(uvCommand(), ["run", "--offline", "--no-project", "--no-config", "--quiet", ...uvEnv(python, pkgs, false), "python", "-I", "-c", "pass"], { cwd: dir, stdio: "ignore", group: true });
      stopOnAbort(ch, signal);
      ch.on("error", () => res(false));
      ch.on("close", (code) => (signal?.aborted ? rej(signal.reason) : res(code === 0)));
    });
  } finally { await removeTemp(dir); }
}

/** The trusted base of d.file: the project folder, or the user cache for an analysis without a project. */
const baseOf = (d: Derived) => d.root ?? userCache();

/** Produce d.file unless it is cached. Writes go to a unique temp name + rename, so concurrent computes never tear a file.
 *  A model the job needs that is missing fails with model_not_cached unless `allowDownload`; then it is fetched and verified here
 *  (`downloadModel`): the helper never downloads. The helper dir and uv are checked first, so an unsafe cache or a missing uv
 *  is refused before a download. offline: uv installs nothing it does not already have (UV_OFFLINE). */
export async function compute(d: Derived, onFrames?: (n: number) => void, signal?: AbortSignal, allowDownload = false, onBytes?: (model: string, bytes: number, totalBytes: number) => void, offline = false): Promise<{ cached: boolean }> {
  signal?.throwIfAborted();
  if (isReady(d)) return { cached: true };
  const spec = specOf(d.kind);
  if ("run" in spec) {
    const tmp = liveTemp(tmpSibling(d.file, baseOf(d)));
    try { await spec.run(d, tmp, onFrames, signal); }
    finally { await removeTemp(tmp); }
    return { cached: false };
  }
  const root = helperRoot(); // refused before anything is written, the cache dir included
  requireUv([d]);
  requireVoiceMachine([d]);
  const need = await downloadsFor([d], signal);
  if (need.length && !allowDownload) throw modelNotCached(need);
  for (const n of need.filter((x) => x.approx_mb)) { const pin = PINNED_MODELS[n.model]; await downloadModel(pin, signal, undefined, (bytes) => onBytes?.(pin.name, bytes, pin.bytes)); }
  if (need.length) onFrames?.(0); // the download is over: a progress report with no download field, before the helper's first frame (a first uv install can take minutes)
  const tmp = liveTemp(tmpSibling(d.file, baseOf(d))); // listed until removed: a stems voice temp is still there while the music waits to be committed
  spec.setup?.();
  try {
    await spec.commit(d, tmp, await runHelper(root, d, tmp, allowDownload, onFrames, signal, offline || (isVoiceModel(d) && !allowDownload)), signal);
  } finally { await removeTemp(tmp); await removeTemp(`${tmp}.music`); }
  return { cached: false };
}

export interface Sample { t: number; x?: number; y?: number; w?: number; h?: number; kind?: string; score?: number; faces?: number; ok?: boolean }
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
/** The numbers a job hands to the helper's ffmpeg commands must be real numbers: finite, and fps and the frame size positive. Every job builder goes through derived. */
function checkJob(params: Dict) {
  for (const k of ["fps", "start", "duration", "at", "container_start", "seek", "w", "h", "frames"]) {
    const v = params[k];
    if (v === null || v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || (["fps", "w", "h"].includes(k) && v <= 0))
      throw new EditError(`vision job: ${k} must be a ${["fps", "w", "h"].includes(k) ? "number > 0" : "finite number"}, got ${JSON.stringify(v)}`, "bad_media", "check the asset record (fps, width, height, container_start) in project.json");
  }
  if (params.group !== undefined && !(Number.isInteger(params.group) && params.group >= 0))
    throw new EditError(`vision job: group must be an integer >= 0, got ${JSON.stringify(params.group)}`, "bad_media", "relink_asset with the file's path probes it again");
  // a read at a frame rate puts the picture on the clip clock, which starts at the file's container start
  if (typeof params.fps === "number" && typeof params.container_start !== "number")
    throw new EditError("vision job: container_start must be a finite number", "bad_media", "relink_asset with the file's path records it");
}
/** Where a range read from `start` seeks its input (null: from the file's start), by the rule FrameSource reads with: the pre-roll ahead of the in-point, unless that is near the picture's start (inputSeek in media.ts). */
function seekOf(start: number, o: { pre?: number; video_start?: number }) {
  if (!Number.isFinite(o.pre) || !Number.isFinite(o.video_start)) throw new EditError("vision job: a range read needs the pre-roll and the picture's start", "bad_media", "relink_asset with the file's path records them");
  return inputSeek(start, o.pre!, o.video_start);
}
/** A job of `kind`: its helper command goes first in the params, which (with the file's hash and the helper's) are the cache key. */
const derived = (kind: Kind, path: string, job: Dict, root: string | undefined, frames: number, extra: Partial<Derived> = {}): Derived => {
  const spec = helperSpec(kind)!, params = { cmd: spec.cmd, ...job };
  checkJob({ ...params, frames });
  return { kind, file: join(cacheDir(root), `${kind}-${cacheKey(path, params, "engine" in job ? voiceScriptHash : undefined)}${spec.ext(params)}`), job: { ...params, path }, root, frames: Math.max(1, Math.round(frames)), ...extra };
};

/** A recorded frame rate (rounded to 3 decimals by probe) as the fraction it came from: whole, NTSC (n*1000/1001), else thousandths. */
function fpsFraction(fps: number): [number, number] {
  if (Number.isInteger(fps)) return [fps, 1];
  const n = Math.round(fps * 1.001);
  return Math.abs((n * 1000) / 1001 - fps) < 0.001 ? [n * 1000, 1001] : [Math.round(fps * 1000), 1000];
}

/** The made file of a clip's smooth slow motion (smooth.ts plans it, smooth-run.ts writes it): `factor` x the source's frame rate over the
 *  stretch the clip reads, at the source's size. Refused with the reason where the made frames would not be true to the source. */
export function smoothJob(asset: Dict, assetPath: string, plan: SmoothPlan, root?: string): Derived {
  const w = Number(asset.width), h = Number(asset.height);
  const pix = String(asset.pix_fmt ?? ""), rgb = /^(rgb|bgr|gbr)/.test(pix), convert = conversionFor(asset.color_primaries, asset.color_transfer);
  const [num, den] = fpsFraction(Number(asset.fps));
  const matrix = matrixFor(String(asset.color_space ?? "unknown"), w, h, convert, asset.pix_fmt);
  const job: SmoothJob = {
    path: assetPath, from: plan.from, frames: plan.frames, factor: plan.factor, rate: [num, den],
    container_start: asset.container_start, pre: preRoll(asset as VideoFacts, num / den), video_start: asset.video_start,
    pix_fmt: rgb || /444/.test(pix) ? "yuv444p" : "yuv420p",
    ...(matrix ? { matrix } : {}),
    ...(convert ? { convert } : {}), ...(rgb && !convert ? { rgb: true } : {}),
  };
  checkJob({ start: job.from, container_start: job.container_start, fps: num / den, w, h, frames: job.frames });
  const { path, ...params } = job;
  const key = cacheKey(path, { ...params, ffmpeg: ffmpegVersion(), encode: SMOOTH_ENCODE, lut: convert ? lutSha(convert) : null });
  return { kind: "smooth", file: join(cacheDir(root), `smooth-${key}.mp4`), job: job as unknown as Dict, root, frames: plan.frames * plan.factor, w, h };
}

/** Subject centre over time (the largest face YuNet finds, with its score, else the saliency centroid); x/y are 0..1 of the full source frame.
 *  The job carries the face model's path; the cache key carries only the model's hash and the score threshold. */
export function subjectJob(path: string, o: { still?: boolean; start?: number; duration?: number; fps?: number; container_start?: number; pre?: number; video_start?: number; srcW: number; srcH: number; group?: number; root?: string }) {
  const fps = o.still ? null : o.fps ?? 6, w = even(Math.min(480, o.srcW)), h = even((w * o.srcH) / o.srcW);
  // a still is one frame: no seek, no fps resampling (either would yield zero frames)
  const params = { start: o.still ? null : o.start ?? 0, duration: o.still ? null : o.duration ?? null, fps, ...(o.still ? {} : { container_start: o.container_start, seek: seekOf(o.start ?? 0, o) }), ...(o.still && o.group !== undefined ? { group: o.group } : {}), w, h, face: FACE_MODEL.sha256.slice(0, 12), face_min: FACE_MIN };
  const d = derived("subject", path, params, o.root, fps ? (o.duration ?? 1) * fps : 1);
  d.job.face_model = modelFile(FACE_MODEL.name);
  d.job.model_sha256 = FACE_MODEL.sha256; // the helper hashes the file it loads; neither field is part of the cache key
  return d;
}
/** Cached subject samples; throws vision_failed when the helper decoded nothing. */
export function subjectSamples(d: Derived) {
  const res = readResult(d);
  if (!res.samples.length) throw new EditError(`subject analysis decoded no frames from ${d.job.path}`, "vision_failed", "check the file and range with probe_media / preview_frame");
  return res.samples;
}
const subjectOfSamples = (samples: Sample[]) => {
  const faces = samples.filter((s) => s.kind === "face"), placed = samples.filter((s) => s.kind === "face" || s.kind === "saliency");
  const subject = !placed.length ? "none" as const : faces.length === samples.length ? "face" as const : faces.length ? "mixed" as const : "saliency" as const;
  return { subject, faces, placed };
};
/** what to check about what the samples followed */
export function subjectNotes(samples: Sample[]): Note[] {
  const { subject, faces, placed } = subjectOfSamples(samples), notes: Note[] = [];
  if (subject === "saliency") notes.push(note("follow_saliency"));
  const empty = samples.length - placed.length, salient = placed.length - faces.length;
  if (subject === "mixed") notes.push(empty ? note(salient === 1 ? "follow_mixed_one_empty" : "follow_mixed_empty", faces.length, samples.length, salient, empty) : note("follow_mixed", faces.length, samples.length));
  const lowest = Math.min(...faces.map((s) => s.score ?? 1)), most = Math.max(0, ...faces.map((s) => s.faces ?? 1));
  if (faces.length && lowest < FACE_SURE) notes.push(note("face_unsure", lowest, FACE_SURE));
  if (most > 1) notes.push(note("many_faces", most));
  if (subject === "none") notes.push(note("follow_nothing"));
  return notes;
}
/** What the samples followed, for every result that reports a subject: `subject` is face (every sample), saliency (no face), mixed (some of each) or
 *  none (no sample has a position); `warnings` (only when there are any) say in a sentence what to check. */
export function subjectSummary(samples: Sample[]): { subject: "face" | "saliency" | "mixed" | "none"; warnings?: string[] } {
  const { subject } = subjectOfSamples(samples), warnings = subjectNotes(samples).map((n) => n.message);
  return warnings.length ? { subject, warnings } : { subject };
}
/** Standalone analysis (analyze_subject): computes on a cache miss; a missing face model needs `allowDownload`. */
export async function analyzeSubject(path: string, o: Parameters<typeof subjectJob>[1], allowDownload = false, signal?: AbortSignal) {
  const d = await withHashes(() => subjectJob(path, o), signal), { cached } = await compute(d, undefined, signal, allowDownload), samples = subjectSamples(d);
  return { source: path, fps: d.job.fps, samples, cached, ...subjectSummary(samples) };
}

/** OpenCV CSRT/KCF track of a box (fractions of the source frame) given at source time `at`, forwards and backwards. */
export function trackJob(path: string, o: { start: number; duration: number; at: number; shown: number; box: number[]; fps?: number; container_start: number; pre: number; video_start: number; tracker?: string; srcW: number; srcH: number; root?: string }) {
  const fps = o.fps ?? 15, w = even(Math.min(640, o.srcW)), h = even((w * o.srcH) / o.srcW);
  const params = { start: o.start, duration: o.duration, at: o.at, shown: o.shown, box: o.box.map((v) => +v.toFixed(5)), fps, container_start: o.container_start, seek: seekOf(o.start, o), w, h, tracker: o.tracker ?? "csrt" };
  return derived("track", path, params, o.root, o.duration * fps);
}

/** The four corners of a flat surface (fractions of the source frame, given on sample `at`) followed through the samples start + i / fps, which the
 *  caller puts on the clip's output frames. */
export function surfaceJob(path: string, o: { start: number; duration: number; at: number; shown: number; quad: number[][]; fps: number; container_start: number; pre: number; video_start: number; srcW: number; srcH: number; root?: string }) {
  const s = Math.min(1, 1280 / Math.max(o.srcW, o.srcH)), w = even(o.srcW * s), h = even(o.srcH * s);
  const params = { start: o.start, duration: o.duration, at: o.at, shown: o.shown, quad: o.quad.map((p) => p.map((v) => +v.toFixed(6))), fps: o.fps, container_start: o.container_start, seek: seekOf(o.start, o), w, h };
  return derived("surface", path, params, o.root, 2 * o.duration * o.fps); // each sample is decoded, then followed
}
/** what a surface job found on each sample: the corners (source fractions), or why the surface was not followed there */
export const readSurface = (d: Derived): { samples: { q?: [number, number][]; why?: "hidden" | "out_of_frame" | "no_detail" }[]; shot: [number | null, number | null] } => JSON.parse(readFileSync(d.file, "utf8"));

/** Alpha version of a video (ProRes 4444 .mov, source audio kept) or image (.png), cached by content hash + model. */
export function matteJob(path: string, o: { kind: string; fps?: number | null; duration?: number; container_start?: number; srcW: number; srcH: number; group?: number; pixFmt?: string; colorSpace?: string; colorPrimaries?: string; colorTransfer?: string; model?: string; root?: string }) {
  const model = o.model ?? "u2netp";
  if (!MATTE_MODELS.includes(model)) throw new EditError(`unknown matte model '${model}'`, "bad_value", `models: ${MATTE_MODELS.join(", ")}`);
  const s = Math.min(1, 1920 / Math.max(o.srcW, o.srcH)), w = even(o.srcW * s), h = even(o.srcH * s);
  const fps = o.kind === "image" ? null : o.fps ?? 30; // a video of unknown rate is matted at 30
  // the helper's frame reader reads a video with the same matrix FrameSource does (the asset's name, else bt2020nc for an untagged one converted from BT.2020, else bt709 for an untagged HD one) and converts it the same way (the key of conversionFor);
  // the job carries each only when there is one, and a video with no color_space, color_primaries or color_transfer is refused
  if (o.kind === "video" && (o.colorSpace === undefined || o.colorPrimaries === undefined || o.colorTransfer === undefined)) throw new EditError("a video matte job needs the asset's color_space, color_primaries and color_transfer", "bad_media", "relink_asset with the file's path records them");
  const { convert, matrix } = pictureColour({ kind: o.kind, color_space: o.colorSpace, color_primaries: o.colorPrimaries, color_transfer: o.colorTransfer, pix_fmt: o.pixFmt }, o.srcW, o.srcH);
  // a PQ or HLG conversion's LUT is named by its hash, so a changed curve is another cache file
  const lut = convert ? lutSha(convert) : null;
  const params = { kind: o.kind, fps, ...(fps ? { container_start: o.container_start } : {}), ...(o.kind === "image" && o.group !== undefined ? { group: o.group } : {}), w, h, model, ...(matrix ? { matrix } : {}), ...(convert ? { convert } : {}), ...(lut ? { convert_lut: lut.slice(0, 16) } : {}) };
  const d = derived("matte", path, params, o.root, fps ? (o.duration ?? 1) * fps : 1, { w, h });
  d.job.model_file = modelFile(model);
  d.job.model_sha256 = MATTE_PINS[model].sha256; // the helper hashes the file it loads
  return d;
}

/** Voice and music stems of a file's first audio stream, at 44.1 kHz stereo (Spleeter's rate), from 0 s on the clock the mix trims it by; they add up to that sound. */
export function stemsJob(path: string, o: { duration?: number; root?: string; model?: string }) {
  if (o.model === "roformer") { // the key names the model, the helper (its chunking) and every package version; CPU and GPU share a result
    const params = { engine: "roformer", model: ROFORMER.sha256.slice(0, 12), packages: createHash("sha256").update(ROFORMER_PKGS.join("\n")).digest("hex").slice(0, 12) };
    const d = derived("stems", path, params, o.root, 1 + Math.ceil((o.duration ?? 1) / 4));
    d.seconds = o.duration ?? 0;
    d.job.model_file = modelFile(ROFORMER.name);
    d.job.model_sha256 = ROFORMER.sha256;
    return d;
  }
  const params = { models: STEM_MODELS.map((m) => m.sha256.slice(0, 12)) };
  const d = derived("stems", path, params, o.root, Math.ceil(((o.duration ?? 1) * 44100) / 1024 / 512));
  d.job.model_files = STEM_MODELS.map((m) => modelFile(m.name));
  d.job.model_sha256 = STEM_MODELS.map((m) => m.sha256); // the helper hashes the files it loads
  return d;
}

// ---------------------------------------------------------------- path smoothing (pure)
/** Fill gaps (missing samples hold/interpolate), median-filter outliers, then smooth with a Gaussian kernel (sigma seconds). */
export function smoothPath(ts: number[], vs: (number | undefined)[], sigma: number): number[] {
  const n = ts.length, known = vs.map((v, i) => [i, v] as const).filter(([, v]) => v !== undefined && Number.isFinite(v)) as [number, number][];
  if (!known.length) return ts.map(() => 0.5);
  const filled = ts.map((_, i) => {
    let a: [number, number] | undefined, b: [number, number] | undefined;
    for (const k of known) { if (k[0] <= i) a = k; if (k[0] >= i && !b) b = k; }
    if (!a) return b![1]; if (!b) return a[1];
    return a[0] === b[0] ? a[1] : a[1] + ((b[1] - a[1]) * (i - a[0])) / (b[0] - a[0]);
  });
  // 5-sample median drops one-sample outliers; the first/last 2 samples stay raw (a shrunken window would bias them)
  const med = filled.map((v, i) => (i < 2 || i > n - 3 ? v : filled.slice(i - 2, i + 3).sort((x, y) => x - y)[2]));
  if (n < 2 || sigma <= 0) return med;
  // Gaussian-weighted local linear fit (zero-phase): equals Gaussian smoothing inside, and at the ends it follows a moving
  // subject instead of pulling the path toward the middle
  return med.map((_, i) => {
    let sw = 0, st = 0, sv = 0, stt = 0, stv = 0;
    for (let j = 0; j < n; j++) {
      const d = ts[j] - ts[i];
      if (Math.abs(d) > 3 * sigma) continue;
      const w = Math.exp(-(d * d) / (2 * sigma * sigma));
      sw += w; st += w * d; sv += w * med[j]; stt += w * d * d; stv += w * d * med[j];
    }
    const den = sw * stt - st * st;
    return den > 1e-12 * sw * sw ? (sv * stt - st * stv) / den : sv / sw;
  });
}

// ---------------------------------------------------------------- shots
// A framing path never crosses a shot change: the samples are split by the shot they picture, each shot is smoothed and thinned on its own, and the
// keyframes jump on the first output frame of the new shot.
/** Samples by shot. `of[i]`: the shot sample i pictures; `from[k]`: the clip-local time from which shot k is on screen; `at[i]`: the sample's clip-local
 *  time held inside its shot's time on screen (where a keyframe for it goes). */
export interface Shots { of: number[]; from: number[]; at: number[] }
/** The clip's output frame the renderer first shows a new shot on (media.ts TIE_BIAS), for a shot change at source time c. */
export const shotFrame = (c: number, o: { in0: number; speed: number; rate: number }) => Math.floor(((c - o.in0) / o.speed) * o.rate + 0.5 + TIE_BIAS);
/** times and cuts in source seconds; fps: the samples' rate; in0/speed: the clip's; rate: the project's frame rate. */
export function shotsOf(times: number[], cuts: number[], o: { fps: number; in0: number; speed: number; rate: number }): Shots {
  // shot changes on one output frame count as the last of them
  const frame = (c: number) => shotFrame(c, o);
  const seen = cuts.filter((c, i) => i === cuts.length - 1 || frame(cuts[i + 1]) > frame(c));
  // the helper's frame rate filter gives sample i the latest frame less than half a sample step after its time
  const of = times.map((t) => seen.filter((c) => t + 0.5 / o.fps > c + 1e-6).length);
  // the jump goes half a frame before the new shot's first frame, clear of rounding
  const from = [-Infinity, ...seen.map((c) => (frame(c) - 0.5) / o.rate)];
  const at = times.map((t, i) => Math.min((from[of[i] + 1] ?? Infinity) - 0.5 / o.rate, Math.max(from[of[i]], (t - o.in0) / o.speed)));
  return { of, from, at };
}
/** smoothPath over each shot's samples on their own */
export function smoothShots(ts: number[], vs: (number | undefined)[], of: number[], sigma: number): number[] {
  const out: number[] = [];
  for (const k of new Set(of)) {
    const idx = ts.map((_, i) => i).filter((i) => of[i] === k);
    smoothPath(idx.map((i) => ts[i]), idx.map((i) => vs[i]), sigma).forEach((v, j) => { out[idx[j]] = v; });
  }
  return out;
}
/** Keyframe points of the paths, each shot thinned on its own. `jump` marks the first point of a shot after another: it goes on the shot change and
 *  the value before it holds until then. A shot with no sample keeps the framing before it (after it, when it opens the clip). */
export function thinShots(shots: Shots, series: number[][], tol: number): { t: number; v: number[]; jump: boolean }[] {
  const out: { t: number; v: number[]; jump: boolean }[] = [];
  for (const k of [...new Set(shots.of)].sort((a, b) => a - b)) {
    let idx = shots.of.map((_, i) => i).filter((i) => shots.of[i] === k);
    idx = idx.filter((i, j) => !j || shots.at[i] > shots.at[idx[j - 1]] + 1e-6);
    const ts = idx.map((i) => shots.at[i]), vs = series.map((s) => idx.map((i) => s[i])), jump = out.length > 0;
    if (jump && ts[0] > shots.from[k] + 1e-6) { ts.unshift(shots.from[k]); for (const s of vs) s.unshift(s[0]); }
    simplify(ts, vs, tol).forEach((i, j) => out.push({ t: ts[i], v: vs.map((s) => s[i]), jump: jump && j === 0 }));
  }
  return out;
}

/** Ramer-Douglas-Peucker on a 1-D or 2-D path; returns kept indices (first and last always kept). */
export function simplify(ts: number[], series: number[][], tol: number): number[] {
  const keep = new Set([0, ts.length - 1]);
  const rec = (a: number, b: number) => {
    let worst = -1, wd = tol;
    for (let i = a + 1; i < b; i++) {
      const f = (ts[i] - ts[a]) / (ts[b] - ts[a] || 1);
      const d = Math.max(...series.map((s) => Math.abs(s[i] - (s[a] + (s[b] - s[a]) * f))));
      if (d > wd) { wd = d; worst = i; }
    }
    if (worst >= 0) { keep.add(worst); rec(a, worst); rec(worst, b); }
  };
  if (ts.length > 2) rec(0, ts.length - 1);
  return [...keep].sort((x, y) => x - y);
}
