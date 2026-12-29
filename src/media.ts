// Media probing and decoding through FFmpeg pipes (async, back-pressured, exact-size frame reads).
import { spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import { gradeChain, type Grade } from "./color.ts";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { run, spawnChild, unlessAborted } from "./proc.ts";
import { fileStamp } from "./file-stamp.ts";
import { frameStore, stillStore } from "./frame-store.ts";
import { holdFile, releaseFile } from "./holds.ts";
import { proxyFor, proxySize, releaseProxy, type ProxySource } from "./proxy.ts";
import { holdLut, lutFile } from "./hdr-lut.ts";
import { usesLut } from "./color.ts";
import { COLOR_SPACES, conversionChain, EditError, FILTER_SPECS, filterParam, missingFacts, NO_LENGTH_HINT, NO_MATRIX, pictureColour, seeksBefore, type VideoFacts } from "./model.ts";

export const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".avif"]);
export const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".aiff", ".aif"]);
export const VIDEO_EXT = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".gif"]);
/** the files a folder import or a drop takes as media by their name (a Lottie .json is taken only when named on its own) */
export const MEDIA_EXT = new Set([...IMAGE_EXT, ...AUDIO_EXT, ...VIDEO_EXT]);

export const MIN_FFMPEG_VERSION = "5.1";
const FFMPEG_INSTALL = "install FFmpeg >= " + MIN_FFMPEG_VERSION + ": macOS `brew install ffmpeg` · Windows `winget install Gyan.FFmpeg` · Linux: upgrade your distribution package or get a newer build from https://ffmpeg.org/download.html; put ffmpeg and ffprobe on PATH";

/** Release builds only: unknown and git snapshot versions are allowed, not guessed from their build numbers. */
export function parseFfmpegVersion(output: string): [number, number, number] | null {
  const m = /^ffmpeg version n?(\d+)\.(\d+)(?:\.(\d+))?(?=[\s+-]|$)/i.exec(output.trim());
  return m ? [+m[1], +m[2], +(m[3] ?? 0)] : null;
}

export function checkFfmpegVersion(output: string): void {
  const v = parseFfmpegVersion(output), [major, minor] = MIN_FFMPEG_VERSION.split(".").map(Number);
  if (v && (v[0] < major || (v[0] === major && v[1] < minor)))
    throw new EditError(`FFmpeg ${output.trim().split(/\s+/)[2]} found; AgentCut requires FFmpeg >= ${MIN_FFMPEG_VERSION}`, "missing_dependency", FFMPEG_INSTALL);
}

let ffChecked = false;
let ffVersion: string | undefined;
function checkFfmpeg() {
  if (ffChecked) return;
  const r = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  if (r.error) throw new EditError("'ffmpeg' not found on PATH", "missing_dependency", FFMPEG_INSTALL);
  if (r.status !== 0) throw new EditError("'ffmpeg -version' failed", "missing_dependency", FFMPEG_INSTALL);
  checkFfmpegVersion(r.stdout);
  ffVersion = r.stdout.split("\n")[0].trim();
  ffChecked = true;
}

let probeChecked = false;
export async function needFfmpeg() {
  checkFfmpeg();
  if (probeChecked) return;
  const r = await run("ffprobe", ["-version"]);
  if (r.status === null) throw new EditError("'ffprobe' not found on PATH", "missing_dependency", FFMPEG_INSTALL);
  if (r.status !== 0) throw new EditError("'ffprobe -version' failed", "missing_dependency", FFMPEG_INSTALL);
  probeChecked = true;
}

/** The first line of `ffmpeg -version` (version and build), read once per process: a different FFmpeg may decode other pixels. */
export function ffmpegVersion(): string {
  checkFfmpeg();
  return ffVersion!;
}

/** The arguments that read a -filter_complex graph from `file` on the FFmpeg named by `version` (a `-version` line): FFmpeg 7 added `-/filter_complex FILE` and
 *  9 removed `-filter_complex_script`, so no one spelling covers 5.1 to 9. A git snapshot or an unknown version is current code: the newer spelling. */
export function filterGraphFileArgs(version: string, file: string): string[] {
  const v = parseFfmpegVersion(version);
  return v && v[0] < 7 ? ["-filter_complex_script", file] : ["-/filter_complex", file];
}

/** FFmpeg's native vp8/vp9 decoders drop the alpha plane of a webm; the libvpx decoders keep it. */
const VPX_DECODER = new Map([["vp8", "libvpx"], ["vp9", "libvpx-vp9"]]);

const codecLists: Partial<Record<"encoders" | "decoders", string>> = {};
/** Whether this FFmpeg build lists `name` among its encoders or decoders. The list is read once per process, and only a successful read is kept. */
export function hasCodec(kind: "encoders" | "decoders", name: string): boolean {
  if (codecLists[kind] === undefined) {
    checkFfmpeg();
    const r = spawnSync("ffmpeg", ["-hide_banner", `-${kind}`], { encoding: "utf8" });
    if (r.status !== 0) return false;
    codecLists[kind] = r.stdout;
  }
  return new RegExp(`^\\s*\\S+\\s+${name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}\\s`, "m").test(codecLists[kind]!);
}

/** The decoder to force (before -i) for a source whose alpha the default decoder would lose, else null. Fails closed when this FFmpeg lacks it. */
export function alphaDecoder(codec: string | undefined, alpha: boolean | undefined, path: string): string | null {
  const name = alpha && codec ? VPX_DECODER.get(codec) : undefined;
  if (!name) return null;
  if (!hasCodec("decoders", name)) throw new EditError(`this FFmpeg build has no ${name} decoder (needed for the alpha channel of ${path})`,
    "missing_dependency", `install an FFmpeg build with the ${name} decoder (e.g. a full static build)`);
  return name;
}

/** A video stream shorter than the container by less than this (s) is the container's own rounding, not a longer sound. Same slack as the 'clip needs more source' warning. */
const VIDEO_END_SLACK = 0.05;
/** How far (s) the period of an un-sought loop may differ from the pass length (FrameSource.fillsPass). In a render both come from the same recorded length, so they cancel and what this bounds is `video_start`:
 *  a video that starts up to this late after the container makes the one-stream loop drift that much per wrap. It is one tick of a matroska clock (1 ms), so a start offset above it is read pass by pass. */
const PERIOD_TOLERANCE = 1e-3;
/** The demuxers whose format duration is the end of the file's streams on the file's own clock, not their length (measured: a 2.5 s file whose streams start at 1.4 s reports 3.9 s). Every other demuxer measured (mov/mp4, mpegts, flv, mpeg-ps) reports the length.
 *  shortcut: a demuxer off this list keeps the value ffprobe gives; add it when one is measured to report an end. */
const END_ON_CLOCK_FORMATS = new Set(["matroska", "ogg", "nut", "asf"]);
const endsOnClock = (format: string) => format.split(",").some((f) => END_ON_CLOCK_FORMATS.has(f));
/** The demuxers that shift the video's packets by the header's start field but report `start_time` 0 for it (measured: an avi whose video header starts at 1.4 s has its first packet at 1.4 s). The container's start stays what ffmpeg applies;
 *  the picture's start is where its first packet is.
 *  shortcut: a demuxer off this list keeps the start ffprobe gives; add it when one is measured to report 0 for a shifted first packet. */
const FIRST_PACKET_START_FORMATS = new Set(["avi"]);
const startsOnFirstPacket = (format: string) => format.split(",").some((f) => FIRST_PACKET_START_FORMATS.has(f));
/** Where the first packet of the first video stream is (s, the file's own clock), or null when it shows no time. One packet is read, nothing is scanned. */
async function firstVideoPacket(path: string): Promise<number | null> {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1", "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0", ...inp(path)]);
  if (r.status !== 0) throw new EditError(`ffprobe cannot read the packets of ${path}: ${(r.stderr || "").trim().slice(0, 300)}`, "bad_media");
  const [pts, dts] = r.stdout.split("\n")[0].split(",");
  const t = pts !== "" && Number.isFinite(Number(pts)) ? Number(pts) : Number(dts);
  return dts !== undefined && Number.isFinite(t) ? t : null;
}
/** The line ffprobe logs (at warning level) when it guesses a file's length from its bitrate: the file records none (an mkv written to a pipe with uncompressed sound, a raw aac stream).
 *  shortcut: ffprobe gives no field for the estimate; if FFmpeg rewords this line the guess passes through again (the codecs row catches it). */
const BITRATE_GUESS = "Estimating duration from bitrate";
/** The level tag `-v +level+warning` puts on each message ffprobe logs (after the `[ctx @ addr] ` part, when there is one); a line with none continues the message before it. */
const LOG_TAG = /\[(warning|error|fatal|panic)\] /;
const probeCache = new Map<string, { mtime: number; size: number; info: any }>();
const PROBE_CACHE_MAX = 512;
/** vp8/vp9 in webm carry alpha as a side plane that pix_fmt does not show; the muxer flags it with an alpha_mode tag (key case varies). */
const hasAlphaTag = (tags: Record<string, unknown> | undefined) => Object.entries(tags ?? {}).some(([k, x]) => k.toLowerCase() === "alpha_mode" && String(x) === "1");
/** The longest stretch between two keyframes of the first video stream, counting the one after the last keyframe (packets only, nothing is decoded). `whole` stands for a stream with no stretch to measure. */
async function keyGap(path: string, whole: number): Promise<number> {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0", ...inp(path)], { maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new EditError(`ffprobe cannot read the packets of ${path}: ${(r.stderr || "").trim().slice(0, 300)}`, "bad_media");
  const keys: number[] = []; let end = -Infinity;
  for (const line of r.stdout.split("\n")) {
    const [pts, dts, flags = ""] = line.split(","), t = Number.isFinite(Number(pts)) && pts !== "" ? Number(pts) : Number(dts); // a stream without pts (mpeg-ps) is timed by its dts
    if (!Number.isFinite(t) || dts === undefined) continue;
    end = Math.max(end, t);
    if (flags.includes("K")) keys.push(t);
  }
  keys.sort((x, y) => x - y);
  const gap = Math.max(0, ...keys.map((t, i) => (i + 1 < keys.length ? keys[i + 1] : end) - t));
  return gap > 0 ? Math.ceil(gap * 1000) / 1000 : whole;
}
/** Seconds kept to the microsecond, the resolution ffprobe prints: a loop's passes are n times this length, so a millisecond of rounding shows as a wrong frame in a late pass.
 *  shortcut: passes built from a decimal length drift by up to 5e-7 s per wrap, so a near-tie slot can differ between a fresh and a streamed read after tens of wraps; remove when the record holds the picture's length in its own time base. */
const sec = (x: number) => +x.toFixed(6);
/** The length a stream's own `DURATION` tag gives (matroska writers), or 0 when it has none. */
function tagLength(tags: Record<string, unknown> | undefined): number {
  const t = Object.entries(tags ?? {}).find(([k]) => /^duration(-.*)?$/i.test(k))?.[1];
  const m = /^(\d+):(\d\d):(\d\d(?:\.\d+)?)$/.exec(String(t ?? ""));
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
}
/** Where the packets of each stream end (largest pts + duration, s, on the file's own clock), by stream index. The whole file is read once, no packet decoded. */
async function packetEnds(path: string): Promise<Map<number, number>> {
  const r = await run("ffprobe", ["-v", "error", "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time", "-of", "csv=p=0", ...inp(path)], { maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new EditError(`ffprobe cannot read the packets of ${path}: ${(r.stderr || "").trim().slice(0, 300)}`, "bad_media");
  const ends = new Map<number, number>();
  for (const line of r.stdout.split("\n")) {
    const [idx, pts, dts, d] = line.split(","), t = Number.isFinite(Number(pts)) && pts !== "" ? Number(pts) : Number(dts); // a stream without pts is timed by its dts
    if (Number.isFinite(t) && dts !== undefined) ends.set(+idx, Math.max(ends.get(+idx) ?? 0, t + (Number(d) || 0)));
  }
  return ends;
}
/** Whether a file is shorter than its container says (cut short: a copy or download that stopped, or an avi cut off mid-write), by `format_name`: avi by its first RIFF chunk (avidec's own test, 8 bytes), matroska by its Segment's size
 *  (two 12-byte reads; a file written live or to a pipe gives no size), mov/mp4 by its top-level boxes (16 bytes per box). Any other format is not checked.
 *  shortcut: only the first RIFF chunk is checked, as avidec does; walk the AVIX chunks when a cut OpenDML file is met.
 *  shortcut: an mp4 box of size 0 runs to the end of the file, so it is not checked; read its contents when a writer of such a box is met.
 *  shortcut: trailing bytes after the last mp4 box that are not a box read as cut, which costs a packet scan and records where the packets end; tell them apart when such a writer is met. */
function cutShort(path: string, size: number, format: string): boolean {
  const kind = ["avi", "matroska", "mov"].find((k) => format.split(",").includes(k));
  if (!kind) return false;
  const fd = openSync(path, "r"), b = Buffer.alloc(16), at = (pos: number, n: number) => readSync(fd, b, 0, n, pos);
  // an EBML size: the first set bit marks its length in bytes, and all value bits set means "unknown"
  const vint = (o: number): [number, number] => { const len = Math.clz32(b[o]) - 23; let v = b[o] & (0xff >> len), ones = v === 0xff >> len; for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; ones &&= b[o + i] === 0xff; } return [len, ones ? NaN : v]; };
  try {
    if (kind === "avi") return at(0, 8) === 8 && b.readUInt32LE(4) + 8 > size;
    if (kind === "matroska") {
      if (at(0, 12) !== 12 || b.readUInt32BE(0) !== 0x1a45dfa3) return false;
      const [hl, hv] = vint(4), seg = 4 + hl + hv;
      if (!Number.isSafeInteger(seg) || at(seg, 12) !== 12 || b.readUInt32BE(0) !== 0x18538067) return false;
      const [sl, sv] = vint(4), end = seg + 4 + sl + sv;
      return Number.isSafeInteger(end) && end > size; // NaN (an unknown size) is not cut
    }
    for (let o = 0; o < size;) {
      const got = at(o, 16);
      if (got < 8) return true;
      let n = b.readUInt32BE(0);
      if (n === 0) return false;
      if (n === 1) n = got === 16 ? Number(b.readBigUInt64BE(8)) : Infinity;
      if (n < 8 || o + n > size) return true;
      o += n;
    }
    return false;
  } finally { closeSync(fd); }
}
/** Whether this ffprobe has -show_stream_groups (FFmpeg 7.0 and later; MIN_FFMPEG_VERSION is older), asked once per process. Without it a HEIC or AVIF is read as FFmpeg 6 reads it, by its first picture stream. */
let groupsShown: Promise<boolean> | undefined;
const probeShowsGroups = () => (groupsShown ??= run("ffprobe", ["-hide_banner", "-h"]).then((r) => r.status === 0 && /-show_stream_groups\b/.test(r.stdout)));

/** The picture of an image file as FFmpeg composes it, which the first picture stream alone is not:
 *  - a HEIC or AVIF is often a grid of 512 px tiles (a "Tile Grid" stream group, the picture's size in its component), with transparency a colour and alpha pair ("Alpha" group,
 *    which holds the grid groups or the two streams). The picture read is the alpha group that holds the default grid, else the default grid, else an alpha group of plain streams; its
 *    display matrix turns it. Other groups (a gain map, a mov's track references) are not the picture.
 *  - any other image (a JPEG with an EXIF orientation) is turned by its first frame's display matrix, which the stream does not show.
 *  group: the stream group to decode (FrameSource, the thumbnail and the vision helper read it through a filter graph), absent for a plain stream. w/h: the size shown, turned. */
function stillPicture(groups: any[], v: any, frame: any): { w: number; h: number; alpha: boolean; group?: number } {
  const rot = (side: any[] | undefined) => { let r = 0; for (const sd of side ?? []) if (sd.rotation !== undefined) r = Math.round(+sd.rotation); return r; };
  const turned = (w: number, h: number, r: number) => (Math.abs(r) % 180 === 90 ? [h, w] : [w, h]);
  const grids = groups.filter((g) => g.type === "Tile Grid"), pairs = groups.filter((g) => g.type?.startsWith("Alpha"));
  const grid = grids.find((g) => g.disposition?.default) ?? grids[0];
  const pair = grid ? pairs.find((g) => (g.stream_groups ?? []).some((x: any) => x.index === grid.index)) : pairs.find((g) => g.streams?.length);
  if (grid || pair) {
    const c = grid?.components?.[0], s = pair?.streams?.[0] ?? v;
    const [w, h] = turned(+(c?.width ?? s.width), +(c?.height ?? s.height), rot(grid ? grid.side_data_list : s.side_data_list));
    if (w > 0 && h > 0) return { w, h, alpha: !!pair, group: (pair ?? grid).index };
  }
  const [w, h] = turned(+(frame?.width || v.width), +(frame?.height || v.height), rot(frame?.side_data_list) || rot(v.side_data_list) || +(v.tags?.rotate ?? 0));
  return { w, h, alpha: false };
}

export async function probe(path: string): Promise<any> {
  if (!existsSync(path)) throw new EditError(`file not found: ${path}`, "not_found");
  const st = statSync(path), mtime = st.mtimeMs, size = st.size;
  const hit = probeCache.get(path);
  if (hit && hit.mtime === mtime && hit.size === size) { probeCache.delete(path); probeCache.set(path, hit); return { ...hit.info }; }
  const ext = extname(path).toLowerCase();
  let info: any;
  if (ext === ".json" || ext === ".lottie") {
    let j: any;
    try { j = JSON.parse(readFileSync(path, "utf8")); } catch { throw new EditError(`${path} is not valid JSON`, "bad_media"); }
    if (!j || !Array.isArray(j.layers) || !(j.fr > 0) || !(j.w > 0) || !(j.h > 0) || !Number.isFinite(j.op - j.ip)) throw new EditError(`${path} is not a Lottie animation`, "bad_media");
    info = { path, kind: "lottie", width: Math.round(j.w), height: Math.round(j.h), fps: +j.fr, duration: Math.max(0, +((j.op - j.ip) / j.fr).toFixed(3)), has_audio: false, alpha: true };
  } else {
    await needFfmpeg();
    // an image file: its picture stream, its stream groups and its first frame (stillPicture), in the same run
    const image = IMAGE_EXT.has(ext) ? ["-select_streams", "V:0", "-show_frames", "-read_intervals", "%+#1", ...((await probeShowsGroups()) ? ["-show_stream_groups"] : [])] : [];
    const r = await run("ffprobe", ["-v", "+level+warning", "-show_streams", "-show_format", ...image, "-of", "json", ...inp(path)], { maxBuffer: 32 << 20 });
    if (r.status !== 0) {
      // what -v error prints: each error line, untagged, with the lines that continue it
      const errors: string[] = []; let inError = false;
      for (const l of (r.stderr || "").split("\n")) { const t = LOG_TAG.exec(l)?.[1]; if (t) inError = t !== "warning"; if (inError) errors.push(t ? l.replace(LOG_TAG, "") : l); }
      throw new EditError(`ffprobe cannot read ${path}: ${(errors.length ? errors.join("\n") : r.stderr || "").trim().slice(0, 300)}`, "bad_media"); // warnings lead it only when no error line exists
    }
    const j = JSON.parse(r.stdout);
    const streams: any[] = j.streams || [];
    const v = streams.find((s) => s.codec_type === "video" && !(s.disposition?.attached_pic));
    const a = streams.find((s) => s.codec_type === "audio");
    // An mkv/webm or mp4/mov cut short (a copy or download that stopped), or an avi cut off mid-write or never finished (written to a pipe), has only the lengths its header planned, which ffprobe gives as they are (an avi's scaled by the bytes present).
    // A length ffprobe guessed from the bitrate, which it also gives every stream, is none either. They are dropped: the file is read as one with no length in it, from its packets.
    const cut = cutShort(path, size, String(j.format?.format_name)), noLength = cut || (r.stderr || "").includes(BITRATE_GUESS);
    if (noLength) for (const x of [j.format, ...streams]) delete x.duration;
    // shortcut: when a file records no length and its last packet has no duration, ffprobe ends it at the last pts, one frame short (seen: a video-only flv1 written to a pipe); upgrade when such a writer is met
    let dur = Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0) || 0;
    const cStart = Number(j.format?.start_time) || 0;
    let vAbs = Number(v?.start_time) || 0; // where the picture starts on the file's clock
    if (v && startsOnFirstPacket(String(j.format?.format_name))) {
      vAbs = (await firstVideoPacket(path)) ?? vAbs;
      if (Number(v.duration) > 0) dur = Math.max(dur, vAbs + Number(v.duration) - cStart); // the format's length counts from the picture's first frame, not from the container's start
    }
    let ends: Map<number, number> | undefined;
    const end = async (s: any) => { const e = (ends ??= await packetEnds(path)).get(s.index) ?? 0; return e > 0 ? e - cStart : 0; }; // one read of the file for every stream; 0: the stream has no packets
    // an avi sound with a fixed sample size (PCM, ADPCM) shows no `duration`: the header gives its length as nb_frames in its time_base, and the format's length is the picture's.
    if (a && !cut && !(Number(a.duration) > 0) && j.format?.format_name === "avi") { const [n, d] = String(a.time_base).split("/").map(Number), head = (Number(a.nb_frames) * n) / d; dur = Math.max(dur, Number.isFinite(head) ? head : 0); }
    if (v && String(j.format?.format_name).split(",").includes("matroska") && (await firstVideoPacket(path)) === null)
      throw new EditError(`${path} starts with picture packets that carry no timestamp, so AgentCut cannot place the picture`, "bad_media", "re-encode the file (for example ffmpeg -i in.mkv -c:v libx264 out.mp4)");
    if (cStart !== 0 && Number(j.format?.duration) > 0 && endsOnClock(String(j.format?.format_name))) dur = Math.max(0, dur - cStart);
    // a file with no length in it (a webm written to a pipe): the packets give it
    const measured = async () => Math.max(v ? (await end(v)) : 0, a ? (await end(a)) : 0);
    info = { path, has_audio: !!a };
    if (v) {
      let w = +v.width, h = +v.height, rot = 0;
      for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = Math.round(+sd.rotation);
      if (v.tags?.rotate) rot = +v.tags.rotate;
      if (Math.abs(rot) % 180 === 90) [w, h] = [h, w];
      const [num, den] = String(v.avg_frame_rate || v.r_frame_rate || "0/1").split("/").map(Number);
      const fps = den ? num / den : 0;
      const nb = +(v.nb_frames || 0);
      // a file with no recorded length (cut short, written to a pipe or live) has nothing to tell one frame from many: its packets tell
      const still = IMAGE_EXT.has(ext) || (["png", "mjpeg", "webp", "bmp", "tiff"].includes(v.codec_name) && nb <= 1 && (dur || (await measured())) < 0.1) || (ext === ".gif" && nb <= 1);
      let alpha = /^(rgba|yuva|argb|bgra|ya|pal8|gbrap)/.test(v.pix_fmt || "") || ext === ".gif" || (VPX_DECODER.has(v.codec_name) && hasAlphaTag(v.tags));
      const pic = IMAGE_EXT.has(ext) ? stillPicture(j.stream_groups ?? [], v, j.frames?.[0]) : null;
      if (pic) { [w, h] = [pic.w, pic.h]; alpha ||= pic.alpha; }
      Object.assign(info, {
        kind: still ? "image" : "video", width: w, height: h, codec: v.codec_name,
        fps: still || !(fps > 0) ? null : +fps.toFixed(3), alpha, ...(pic?.group !== undefined ? { stream_group: pic.group } : {}),
      });
      if (!still && !(dur > 0)) dur = (await measured());
      if (!still) info.duration = sec(dur);
      // The picture ends before the container when the sound is longer: compared as end times (stream start + length against container start + length, a missing start is 0),
      // since a stream that starts late is not short. Recorded as seconds from the container start, the clock `in` is on. Matroska gives no per-stream duration: then, for a file with sound,
      // the stream's own DURATION tag counts when the file is not cut and the picture and the container both start at 0 on the file's clock (a writer may put a length or an end time there, which differ by the stream's absolute start), else the packets' end.
      // A file with no sound ends with its picture, so no field is recorded.
      const vd = Number(v.duration), vStart = vAbs - cStart;
      let vEnd = vd > 0 ? vStart + vd : 0;
      if (!still && !(vd > 0) && a) { const tag = tagLength(v.tags); vEnd = tag > 0 && !cut && Math.abs(Number(v.start_time) || 0) <= VIDEO_END_SLACK && Math.abs(cStart) <= VIDEO_END_SLACK ? vStart + tag : (await end(v)); }
      if (!still && vEnd > 0 && vEnd < dur - VIDEO_END_SLACK) info.video_duration = sec(vEnd);
      // What FrameSource needs to give a slot the same source frame wherever its stream starts (see seeksBefore in model.ts).
      if (!still) {
        // a matrix name the pipeline cannot read (one not in COLOR_SPACES) is refused here, so the record only ever holds a name matrixFor accepts
        const cs = String(v.color_space ?? "unknown");
        if (!COLOR_SPACES.includes(cs) && !NO_MATRIX.includes(cs)) throw new EditError(`${path} names the colour matrix '${cs}', which AgentCut cannot read with`, "bad_media", `supported: ${[...NO_MATRIX, ...COLOR_SPACES].join(", ")}; re-encode the file with a tag from that list`);
        Object.assign(info, { container_start: cStart, video_start: Math.max(0, vStart), format: String(j.format?.format_name), reorder: Number(v.has_b_frames) || 0, pix_fmt: String(v.pix_fmt ?? "unknown"), color_space: cs,
          color_primaries: String(v.color_primaries ?? "unknown"), color_transfer: String(v.color_transfer ?? "unknown") });
        if (!seeksBefore(info.format)) info.key_gap = (await keyGap(path, dur));
      } else {
        // a still that tags its primaries or transfer keeps its colour tags (a matrix the pipeline reads, else none): a PQ, HLG or BT.2020 one is then converted and warned about
        // as a video is. A matrix alone (every JPEG names bt470bg) changes nothing for a still, so it records nothing.
        const cs = String(v.color_space ?? "unknown"), prim = String(v.color_primaries ?? "unknown"), trc = String(v.color_transfer ?? "unknown");
        if ((COLOR_SPACES.includes(cs) || NO_MATRIX.includes(cs)) && [prim, trc].some((x) => !NO_MATRIX.includes(x)))
          Object.assign(info, { pix_fmt: String(v.pix_fmt ?? "unknown"), color_space: cs, color_primaries: prim, color_transfer: trc });
      }
    } else if (a || AUDIO_EXT.has(ext)) {
      if (!(dur > 0) && a) dur = (await measured());
      Object.assign(info, { kind: "audio", duration: sec(dur), sample_rate: a ? +a.sample_rate : null, channels: a?.channels ?? null });
    } else throw new EditError(`no audio or video stream in ${path}`, "bad_media");
  }
  if (probeCache.size >= PROBE_CACHE_MAX) probeCache.delete(probeCache.keys().next().value!);
  probeCache.set(path, { mtime, size, info });
  return { ...info };
}

/** A file path as a filter option value: escaped for the option level (\ ' : whitespace), then for the graph level (\ ' [ ] , ; whitespace). */
export const filterPath = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p).replace(/[\\':\s]/g, "\\$&").replace(/[\\'[\],;\s]/g, "\\$&");

/** Clip filters -> FFmpeg filters. Every parameter goes through filterParam (finite, in range, or 0xRRGGBB); only a LUT path is text, escaped by filterPath. */
export function filterChain(filters: any[] | undefined): string[] {
  const out: string[] = [];
  for (let f of filters || []) {
    if (typeof f === "string") f = { type: f };
    const n = (k: string) => filterParam(f.type, k, f[k]) as number;
    switch (f.type) {
      case "eq": {
        const ks = Object.keys(FILTER_SPECS.eq.fields).filter((k) => f[k] != null);
        if (ks.length) out.push("eq=" + ks.map((k) => `${k}=${n(k)}`).join(":"));
        break;
      }
      case "lut": out.push(`lut3d=file=${filterPath(String(f.path))}`); break;
      case "blur": out.push(`gblur=sigma=${(n("radius") / 2).toFixed(2)}`); break;
      case "sharpen": out.push(`unsharp=5:5:${n("amount").toFixed(2)}`); break;
      case "grayscale": out.push("hue=s=0"); break;
      case "vignette": out.push(`vignette=angle=${(0.2 + 0.6 * n("strength")).toFixed(3)}`); break;
      case "hflip": out.push("hflip"); break;
      case "vflip": out.push("vflip"); break;
      case "denoise": out.push(`hqdn3d=${n("strength").toFixed(1)}`); break;
      case "stabilize": out.push("deshake"); break;
      case "chromakey": out.push(`format=rgba,chromakey=${filterParam("chromakey", "color", f.color)}:${n("similarity")}:${n("blend")}`); break;
      default: throw new EditError(`unknown filter '${f.type}'`, "bad_filter");
    }
  }
  return out;
}

export function fitBox(sw: number, sh: number, bw: number, bh: number, fit: string) {
  if (fit === "fill") return { w: bw, h: bh, ow: bw, oh: bh, crop: false };
  if (fit === "none") return { w: sw, h: sh, ow: sw, oh: sh, crop: false };
  const s = (fit === "cover" ? Math.max : Math.min)(bw / sw, bh / sh);
  const w = Math.max(2, Math.round(sw * s)), h = Math.max(2, Math.round(sh * s));
  if (fit === "cover") return { w, h, ow: Math.min(w, bw), oh: Math.min(h, bh), crop: true };
  return { w, h, ow: w, oh: h, crop: false };
}

/** Offset (px) of a `view`-wide window in a cover-scaled picture `full` px wide that centres the picture point `f` (0..1), clamped to the picture.
 *  The one formula behind `focus`: the static crop, the animated pan and the vision mappings all use it. */
export const coverOffset = (f: number, full: number, view: number) => Math.min(full - view, Math.max(0, f * full - view / 2));

/** Accumulates a byte stream and hands out exact-size frames with back-pressure. */
class FrameStream {
  private chunks: Buffer[] = [];
  private len = 0;
  private ended = false;
  private wake: (() => void) | null = null;
  private bufs: [Buffer, Buffer];
  private flip = 0;
  constructor(private proc: ChildProcess, private frameBytes: number) {
    // double buffer: the frame returned by read() stays valid until the read after next
    this.bufs = [Buffer.allocUnsafe(frameBytes), Buffer.allocUnsafe(frameBytes)];
    const s = proc.stdout!;
    s.on("data", (c: Buffer) => {
      this.chunks.push(c); this.len += c.length;
      if (this.len > frameBytes * 3) s.pause();
      this.wake?.();
    });
    // end on the pipe, not on process exit: 'exit' can arrive before the last bytes are read
    const end = () => { this.ended = true; this.wake?.(); };
    s.on("end", end); s.on("close", end); s.on("error", end); proc.on("error", end);
  }
  /** The next frame (null: the stream ended). An aborted wait takes nothing from the stream: the next read gets the same frame. */
  async read(signal?: AbortSignal): Promise<Buffer | null> {
    const n = this.frameBytes, stop = () => this.wake?.();
    signal?.addEventListener("abort", stop);
    try {
      while (this.len < n && !this.ended) {
        signal?.throwIfAborted();
        this.proc.stdout!.resume();
        await new Promise<void>((r) => (this.wake = r));
        this.wake = null;
      }
    } finally { signal?.removeEventListener("abort", stop); }
    signal?.throwIfAborted();
    if (this.len < n) return null;
    const out = this.bufs[(this.flip ^= 1)];
    let off = 0;
    while (off < n) {
      const c = this.chunks[0];
      const take = Math.min(c.length, n - off);
      c.copy(out, off, 0, take);
      off += take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    this.len -= n;
    if (this.len < n * 2) this.proc.stdout!.resume();
    return out;
  }
}

const LOOP_REACH = new Map<string, Promise<boolean>>(); // FrameSource.checkLoopLength: does the file hold a frame at the point, by file and point
export const HWACCEL = process.env.AGENTCUT_HWACCEL !== "0" && process.platform === "darwin";
/** The smallest source (in pixels) decoded with hwaccel: VideoToolbox saves ~2.6x CPU on 4K/HEVC but costs more than it saves on small sources. */
export const HW_DECODE_MIN = 2560 * 1440;
/** HEVC starts slower in software (a seek decodes a whole GOP of it): VideoToolbox answers an exact seek of 1080p HEVC in ~0.4x the time and draws the same pixels (measured),
 *  but costs more than it saves on a 1080p H.264 stream, so HEVC is hardware-decoded from this size on and every other codec from HW_DECODE_MIN. */
export const HW_DECODE_MIN_HEVC = 1920 * 1080;
/** Whether a source of this codec and picture size is decoded with hwaccel (when it is available at all). */
export const hwDecodes = (codec: string | undefined, w: number, h: number): boolean => w * h >= (codec === "hevc" ? HW_DECODE_MIN_HEVC : HW_DECODE_MIN);
/** At 1080p a proxy saves the long GOP decode for SDR H.264 and HEVC, and the LUT conversion even for intra-only HDR ProRes
 *  (measured seek p95 ~120 ms to ~65 ms). Other converted sources start at their hardware decode size. */
function proxySizeEligible(codec: string | undefined, w: number, h: number, convert: string | undefined): boolean {
  if ((!convert && codec === "h264") || (convert && codec === "prores" && usesLut(convert))) return w * h >= 1920 * 1080;
  return hwDecodes(codec, w, h);
}

/** The seconds a VideoToolbox try may take (see videoToolbox). */
export const VT_PROBE_MS = 5000;
const vtTried = new Map<string, Promise<boolean>>(), vtKnown: Record<string, boolean> = {};
/** Whether VideoToolbox works for `use` (an encoder such as h264_videotoolbox, or "decode": hwaccel decode), tried once per process: a tiny job that must
 *  finish within VT_PROBE_MS. A VideoToolbox that hangs (seen on degraded macOS hosts, where every later call hangs too) or fails answers false, and the caller
 *  uses software for the rest of the process. A render worker gets its parent's answers (seedVideoToolbox), so it tries nothing itself. */
export function videoToolbox(use: string): Promise<boolean> {
  let p = vtTried.get(use);
  if (!p) vtTried.set(use, p = (use in vtKnown ? Promise.resolve(vtKnown[use]) : tryVideoToolbox(use)).then((ok) => (vtKnown[use] = ok)));
  return p;
}
/** The answers videoToolbox has so far, for a render worker (seedVideoToolbox). */
export const videoToolboxKnown = (): Record<string, boolean> => ({ ...vtKnown });
export function seedVideoToolbox(known: Record<string, boolean>) { Object.assign(vtKnown, known); }
async function tryVideoToolbox(use: string): Promise<boolean> {
  const signal = AbortSignal.timeout(VT_PROBE_MS), src = ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=size=256x144:rate=24:duration=0.2"];
  try {
    if (use !== "decode") return (await run("ffmpeg", [...src, "-c:v", use, "-allow_sw", "1", "-f", "null", "-"], { signal })).status === 0;
    // the decode is tried on a short h264 stream made in software; with no libx264 there is nothing to try it on, and software decoding is kept
    const sample = await run("ffmpeg", [...src, "-c:v", "libx264", "-preset", "ultrafast", "-f", "h264", "-"], { signal, binary: true });
    return sample.status === 0 && (await run("ffmpeg", ["-v", "error", "-nostdin", "-hwaccel", "videotoolbox", "-f", "h264", ...inp("pipe:0"), "-f", "null", "-"], { signal, input: sample.stdout })).status === 0;
  } catch { return false; } // the bound ran out (the child is stopped and reaped), or no child could start
}

interface SourceOpts {
  hold?: boolean; // the path is a prepared cache file, held from cleanup until close (holds.ts)
  path: string; kind: string; srcW: number; srcH: number; srcFps?: number | null;
  srcIn?: number; segLen?: number; // source seconds used by the clip (for reverse)
  rate: number; // output frames per SOURCE second
  fit: string; box: [number, number]; focus?: [number, number]; crop?: any; filters?: any[]; color?: Grade;
  pan?: boolean; // animated focus: emit the whole cover-scaled frame (view = visible size), the caller crops per frame
  loop?: boolean; srcDuration?: number; /* the picture's length (the asset's video_duration, else its duration) */ reverse?: boolean; freeze?: boolean;
  codec?: string; alpha?: boolean; // the asset's probe info: decides the decoder
  streamGroup?: number; // an image's stream_group (probe): the HEIC/AVIF tile grid or alpha pair its picture is composed from
  facts?: VideoFacts; // the asset's probe info: where the file's streams start, and how far a seek may miss; required for a video
  /** the caller's intent is an interactive picture (a quick Play, a drag), not the exact one: an eligible source is converted and graded after it is made smaller (colourAfterResize) */
  interactive?: boolean;
  /** keep the frames this source decodes in the process's frame store (frame-store.ts), and answer a slot from it: for the editor's pictures, which seek back and forth. Not for a render. */
  retain?: boolean;
}

/** Whether an interactive read may convert and grade after the resize instead of before it: the HDR conversion and the grade are per-pixel colour maps, so on a
 *  picture made smaller they give nearly the same pixels (measured on gradients and skin tones: within 8 of 255; at hard edges p99 12, below the draft encoder's
 *  own loss) for a fraction of the cost at 4K. Only a video with a conversion or a grade, no clip filters (a LUT, blur or vignette is not per-pixel or depends on
 *  the size), no alpha (a decoder forced for it, or an alpha matte) and a resize that shrinks it. The scaler resizes straight into the conversion's RGB, or keeps
 *  an unconverted picture YUV 4:4:4, so the chroma is not halved before the colour maps. */
const colourAfterResize = (o: SourceOpts, convert: string | undefined, grade: string[], from: number, to: number) =>
  !!o.interactive && o.kind === "video" && (!!convert || grade.length > 0) && !(o.filters?.length) && !o.alpha && o.facts !== MATTE_FACTS && to < from;

/** The facts of a background-removal matte: AgentCut writes it as intra-only ProRes in a mov file that starts at 0 (vision-py.ts), so nothing is held back or starts late. */
export const MATTE_FACTS: VideoFacts = { container_start: 0, video_start: 0, format: "mov,mp4,m4a,3gp,3g2,mj2", reorder: 0, color_space: "smpte170m", color_primaries: "unknown", color_transfer: "unknown" }; // the writer converts with the BT.601 matrix and writes no tag: named here, so the picture is read as it was written, at any size, and as it is (SDR RGB, nothing to convert)

/** The tie rule of the slot grid. The stream's timestamps are shifted by TIE_BIAS slots before `fps` rounds them to slots, so slot j shows the latest source frame at or
 *  before the slot's time plus (0.5 - TIE_BIAS) slots: the nearest frame, and a frame exactly halfway between two slots belongs to the later slot (the slot before it keeps the older frame).
 *  The shift is made in microseconds (`settb=1/1000000`), so two clips cut from one source differ by at most 1 us of rounding (1e-6 x rate slots), never by a tick of the container (1 ms in mkv/webm).
 *  The value is off the grids where frames land on the boundary: 0.001 slot (29.97 on 30, a millisecond container at most rates) and rate/1000 slot. For frame times on a millisecond,
 *  an exact NTSC tick or a whole fps, and in-points in whole milliseconds, a frame stays at least 1e-4 slot (24 fps), 2e-4 (25-60), 7e-4 (120) from the boundary, 3.3 times the rounding
 *  or more, at the timeline rates 24, 25, 30, 50, 60, 120 and the exact NTSC rates 24000/1001, 30000/1001, 60000/1001. A rate on a finer grid than that (119 fps) has no margin to give,
 *  and neither has a decimal NTSC rate as a project stores it (settings.fps 29.97 is 2997/100: a millisecond in-point steps the phase by 1e-5 slot, so a frame can sit on the boundary). */
export const TIE_BIAS = 0.0327;

/** The `fps` option of the tail read. By default `fps` rounds the end of the last frame's span, and a last frame that ends inside its own slot (a source faster than the grid, in a window of 1 - rate/source rate of a slot)
 *  gets no slot, so a stream's newest frame is the one before it. `pass` always puts the last frame out. Only the tail read takes it: on a stream it would also put out a frame for a source that ended before the
 *  stream's first slot, which `readFrame` takes for an empty stream (a source that ends well inside its probed length). It decides the frame the clip holds at the end, so `pixelKey` names it like TIE_BIAS. */
export const FPS_END = "eof_action=pass";

/** Shot changes, as the moment catalog and the vision helper find them: FFmpeg scdet at CUT_SCORE (0-100) on a grey picture CUT_SIDE px on its long side. */
export const CUT_SCORE = 10, CUT_SIDE = 192;

/** Seconds decoded before a stream's first slot, so the frames a slot depends on (the reorder delay and, after a seek, the open-GOP frames before its keyframe) are decoded:
 *  at least a quarter second and the frames held back, plus, in a format whose seek can land after the target, the longest keyframe gap, so a keyframe lies in the stretch.
 *  The vision job builder seeks this far before its in-point too (inputSeek). */
export const preRoll = (f: VideoFacts, srcFps?: number | null) => Math.max(0.25, srcFps ? (f.reorder + 1) / srcFps : 0) + (seeksBefore(f.format) ? 0 : f.key_gap!);

/** How far past the picture's start (s) a read starts from the file's start instead of seeking. ffmpeg aims an input seek 3/23 s early when a stream holds frames back, and in flv and avi a seek aimed before
 *  the first keyframe does not land: the read goes on from the end of the file, or from a frame that is not a keyframe, for the sound too. 0.25 s of margin keeps a seek's rounding off that edge. */
const NO_SEEK_SPAN = 3 / 23 + 0.25;
/** Whether a read may seek its input to `t` (s from the container start): only past NO_SEEK_SPAN of the picture's start (a file with no picture counts from 0). */
const seeksInput = (t: number, videoStart = 0) => t >= videoStart + NO_SEEK_SPAN;
/** Where a read at `t` seeks its input: `pre` seconds ahead of it, or null (from the file's start) when that is within NO_SEEK_SPAN of the picture's start. */
export function inputSeek(t: number, pre: number, videoStart?: number): number | null {
  const s = Math.max(0, t - pre);
  return seeksInput(s, videoStart) ? s : null;
}
/** The args of a read that starts exactly at `t` (s from the container start): `input` before -i seeks with the picture's pre-roll (none for a file with no picture), `output` after -i decodes the rest of the way to t.
 *  In a file with a picture the rest is cut on the file's own clock (-copyts, t past the container start): a cut on the clock a seek restarts puts out a frame early when the picture holds frames back,
 *  and one with no seek counts from the picture's start (a frame late in an mpegts whose picture starts after its sound). */
export function seekArgs(t: number, f?: VideoFacts, fps?: number | null): { input: string[]; output: string[] } {
  const miss = f ? missingFacts(f) : [];
  if (miss.length) throw new EditError(`the probe record has no ${miss.join(", ")}`, "bad_media", "relink_asset with the file's path probes it again");
  const s = inputSeek(t, f ? preRoll(f, fps) : 0, f?.video_start);
  if (s === null && t === 0) return { input: [], output: [] };
  if (!f) return s === null ? { input: [], output: ["-ss", t.toFixed(6)] } : { input: ["-ss", s.toFixed(6)], output: [] };
  return { input: ["-copyts", ...(s === null ? [] : ["-ss", s.toFixed(6)])], output: ["-ss", (t + f.container_start).toFixed(6)] };
}

/** RGBA frames of a video/image fitted to an exact size. readAt(u) = frame at u source-seconds after the in-point. */
/** how many slots up to a read's target the frame store keeps: a step or a short drag back is answered from them */
const KEEP_BEHIND = 8;
const TEMPORAL = new Set(["denoise", "stabilize"]);

/** What a retained picture costs to read here, measured by the reads themselves and shared by every source of the same picture (its pixelKey): a new decoder (its first frame, pre-roll included, ms) and a frame more of a
 *  running one (ms). A forward jump on a running decoder is decoded through or given to a new decoder, whichever the measure says costs less: a heavy chain (HDR conversion, 4K) makes the catch-up dear, a light one cheap.
 *  Only for retained reads (the editor's pictures, which never carry a temporal filter, reverse, loop or freeze): a render keeps its one stream. Bounded: the least recently measured picture goes first. */
const READ_COST = new Map<string, { spawn?: number; frame?: number }>();
const READ_COST_PICTURES = 64;
const COST_SMOOTH = 0.5, COST_PROBE_FRAMES = 8;
/** Forget what the reads measured (the frame store is cleared with it, frame-cache.ts): the next reads of a picture start untrained. */
export const clearReadCost = () => READ_COST.clear();

export class FrameSource {
  w: number; h: number; view: [number, number];
  private vf: string[];
  private proc: ChildProcess | null = null;
  private running = new Set<ChildProcess>(); // every decoder this source started that has not exited: close() waits for all of them
  private closed = false; // close() was called: no decoder starts after it (a read still in flight fails instead), so the ones close() waits for are all there will be
  private stream: FrameStream | null = null;
  private pos = -1;
  private tip: Buffer | null = null; // the newest frame the running stream produced: the frame at `pos` (null: the stream has produced none since it was spawned)
  private eof = false;
  private ending: Buffer | null = null; // the frame the clip holds after the stream ended (`tip` stays the frame at `pos`)
  // What the running ffmpeg reports once it is done. fail: why it failed (a spawn error or a non-zero exit; "" for a clean exit, whatever the decoder printed). retry: what a software retry answers
  // (as fail, and on a clean exit the decoder's text about shown frames; a run that put out no frame answers for all its text). all: everything it printed, for the message of a check that throws instead.
  private ended: Promise<{ fail: string; retry: string; all: string }> | null = null;
  private still: Buffer | null = null;
  private lengthCheck: Promise<void> | undefined; // a loop source: does the file hold its probed length (the first spawn starts it)
  private tail: { frame: Buffer | null } | undefined; // tailFrame's answer, constant for the source: back-seeks into a held region do not decode again
  private hw = HWACCEL;
  private hwTry = false; // a source that would decode with hwaccel: its first read waits for videoToolbox("decode")
  private input: string[];
  private dec: string | null;
  private pre = 0; // seconds of source decoded before a stream's first slot
  private passEnd = Infinity; // a loop clip: the last slot of the pass the running stream reads (Infinity: it is the un-sought looping stream, which wraps by itself)
  private dry = false; // a loop clip: the running stream ended before its pass did, so the slots up to the pass's end hold `hold`
  private hold: Buffer | null = null;
  private storeKey: string | null = null; // the frame store's name for this source's slots (null: not retained): the picture, the file's version, the grid
  private proxy: string | null; // the ready proxy this interactive read decodes in place of the source (proxy.ts), or null
  private awaited: ProxySource | null = null; // the proxy this read is to use and that was not ready when it was opened
  private held: string | null = null; // the prepared file this source reads, or the LUT its conversion names (a matte is SDR: never both); every seek opens it again, so it is held from cache cleanup until close (holds.ts)
  constructor(private o: SourceOpts) {
    if (!Number.isFinite(o.rate) || o.rate <= 0) throw new EditError(`frame rate must be a number > 0, got ${JSON.stringify(o.rate)}`, "bad_media", "check the asset's fps in project.json");
    // a pass of a loop ends at the picture's length: without it there is no slot where a pass ends (a freeze reads no pass)
    if (o.loop && o.kind === "video" && !o.freeze && !(o.srcDuration! > 0))
      throw new EditError(`${o.path} cannot loop: its probe record has no picture length, so there is no point where a pass ends`, "bad_media",
        NO_LENGTH_HINT);
    if (o.kind !== "image") {
      const miss = missingFacts(o.facts ?? {});
      if (miss.length) throw new EditError(`the probe record of ${o.path} has no ${miss.join(", ")}`, "bad_media", "relink_asset with the file's path probes it again");
      this.pre = preRoll(o.facts!, o.srcFps);
    }
    const crop = o.crop || {};
    const [cl, cr, ct, cb] = ["left", "right", "top", "bottom"].map((k) => Number(crop[k] ?? 0));
    const cw = Math.max(2, Math.round(o.srcW * (1 - cl - cr))), ch = Math.max(2, Math.round(o.srcH * (1 - ct - cb)));
    // the picture is tagged with the matrix it is read with first (the asset's own name, else bt2020nc for an untagged one converted from BT.2020, else bt709 for an untagged HD one), so every conversion after it (a filter's own `format=rgba` included) uses that matrix;
    // PQ, HLG and BT.2020 primaries are then converted to BT.709 (conversionChain; PQ and HLG through their LUT in the user cache), before crop, the clip's filters and the grade
    // a still goes the same way when its probe recorded tags that need a conversion (pictureColour)
    let { convert, matrix } = o.facts ? pictureColour({ ...o.facts, kind: o.kind }, o.srcW, o.srcH) : {};
    let lut = convert && usesLut(convert) ? convert : undefined; // the conversion whose LUT this source reads
    let conversion = convert ? conversionChain(convert, lut && filterPath(lutFile(lut))) : [];
    const vf: string[] = matrix ? [`setparams=colorspace=${matrix}`] : [];
    const grade = gradeChain(o.color);
    const fb = fitBox(cw, ch, Math.max(1, Math.round(o.box[0])), Math.max(1, Math.round(o.box[1])), o.fit);
    // an interactive read of a large source whose picture is no larger than the proxy gives reads the proxy when it is ready (proxy.ts); the geometry stays the source's,
    // only the crop is taken in the proxy's pixels. Not for a picture a size-dependent filter or an alpha shapes, which the exact source keeps. An HDR source's proxy holds
    // its conversion to BT.709 (made after the resize, as an interactive read of the source converts).
    const [pw, ph] = proxySize(o.srcW, o.srcH);
    const wanted: ProxySource | null = o.interactive && o.kind === "video" && matrix && !(o.filters?.length) && !o.alpha && o.facts !== MATTE_FACTS
      && proxySizeEligible(o.codec, o.srcW, o.srcH, convert)
      && fb.w <= (cw * pw) / o.srcW + 1 && fb.h <= (ch * ph) / o.srcH + 1
      ? { path: o.path, w: o.srcW, h: o.srcH, seconds: o.srcDuration, matrix, version: ffmpegVersion(), hw: () => (HWACCEL ? videoToolbox("decode") : Promise.resolve(false)), ...(convert ? { conversion } : {}), ...(lut ? { lut } : {}) } : null;
    this.proxy = wanted ? proxyFor(wanted) : null;
    if (!this.proxy) this.awaited = wanted;
    if (this.proxy && convert) { vf[0] = "setparams=colorspace=bt709"; convert = undefined; conversion = []; lut = undefined; } // the proxy is BT.709: read as an SDR source
    const [iw, ih] = this.proxy ? [pw, ph] : [o.srcW, o.srcH], [icw, ich] = this.proxy ? [Math.max(2, Math.round(pw * (1 - cl - cr))), Math.max(2, Math.round(ph * (1 - ct - cb)))] : [cw, ch];
    const late = colourAfterResize(o, convert, grade, icw * ich, fb.w * fb.h);
    if (!late) vf.push(...conversion);
    if (cl || cr || ct || cb) vf.push(`crop=${icw}:${ich}:${Math.round(iw * cl)}:${Math.round(ih * ct)}`);
    if (!late) vf.push(...filterChain(o.filters), ...grade);
    vf.push(`scale=${fb.w}:${fb.h}:flags=bicubic`);
    if (fb.crop && (fb.w > fb.ow || fb.h > fb.oh) && !o.pan) {
      const [fx, fy] = o.focus ?? [0.5, 0.5];
      vf.push(`crop=${fb.ow}:${fb.oh}:${Math.round(coverOffset(fx, fb.w, fb.ow))}:${Math.round(coverOffset(fy, fb.h, fb.oh))}`);
    }
    if (late) vf.push(...(convert ? conversion : ["format=yuv444p"]), ...grade);
    vf.push("format=rgba");
    this.vf = vf; this.view = [fb.ow, fb.oh];
    [this.w, this.h] = o.pan ? [fb.w, fb.h] : this.view;
    if (o.kind === "image" || !hwDecodes(o.codec, o.srcW, o.srcH) || this.proxy) this.hw = false;
    // an alpha vp8/vp9 source needs libvpx, which hwaccel does not replace
    const dec = alphaDecoder(o.codec, o.alpha, o.path);
    if (dec) this.hw = false;
    this.dec = dec;
    if (vtKnown.decode === false) this.hw = false;
    this.hwTry = this.hw;
    this.input = [...(dec ? ["-c:v", dec] : []), ...inp(this.proxy ?? o.path), ...VIDEO_MAP];
    // a reverse, loop or frozen clip reads by passes and from its end: the slot does not name a frame of the stream alone, so those keep their own reads
    // denoise and stabilize carry their state from frame to frame: the picture at a slot depends on where the stream started, so it is never kept
    // the key names the version of the file and of every external file a filter reads (a LUT edited in place is another picture); without a version there is no key
    const st = o.retain ? fileStamp(o.path) : null, luts = (o.filters ?? []).filter((f) => f.type === "lut").map((f) => fileStamp(String(f.path)));
    if (st && luts.every(Boolean)) {
      if (o.kind === "image") this.storeKey = JSON.stringify([this.pixelKey, o.path, st, luts]);
      else if (o.kind === "video" && !o.reverse && !o.loop && !o.freeze && !o.filters?.some((f) => TEMPORAL.has(f.type)))
        this.storeKey = JSON.stringify([this.pixelKey, o.path, st, luts, o.srcIn ?? 0, o.facts!.container_start, o.facts!.video_start]);
    }
    // last: a source refused above (a bad filter, a missing decoder) is never closed, so it must hold nothing. No await above, so no cleanup by this process came in between; holdLut sees to one by another
    if (o.hold || o.facts === MATTE_FACTS) holdFile(this.held = o.path);
    else if (lut) this.held = holdLut(lut);
  }

  /** Whether the proxy this source was opened without is ready now: a source opened again reads it. Asking also starts its build when none is running. */
  proxyArrived(): boolean {
    const file = !this.closed && this.awaited ? proxyFor(this.awaited) : null;
    if (file) releaseProxy(file); // the source opened next takes its own hold
    return !!file;
  }

  /** The filters after the input: a picture composed from a stream group (stillPicture in probe) is read through a filter graph that names it, the only way FFmpeg decodes a group. */
  private picture(vf: string[]): string[] {
    const g = this.o.kind === "image" ? this.o.streamGroup : undefined;
    if (g === undefined) return [...this.input, "-vf", vf.join(",")];
    if (!Number.isInteger(g) || g < 0) throw new EditError(`stream_group must be a whole number >= 0, got ${JSON.stringify(g)}`, "bad_media", "relink_asset with the file's path probes it again");
    return [...inp(this.o.path), "-filter_complex", `[0:g:${g}]${vf.join(",")}[o]`, "-map", "[o]"];
  }

  /** Everything but the file, the in-point and the frame number that shapes a decoded frame: the filter chain, the forced decoder, hwaccel,
   *  the output rate, the source's own length and rate (they pick the held last frame), the rule that maps a slot to a source frame (TIE_BIAS, FPS_END), the FFmpeg that decodes, an image's stream group, and the proxy read in the source's place (last: null for none). */
  get pixelKey(): string { return JSON.stringify([this.vf, this.dec, this.hw, this.o.rate, this.o.srcDuration ?? null, this.o.srcFps ?? null, TIE_BIAS, FPS_END, ffmpegVersion(), VIDEO_MAP, this.o.kind === "image" ? this.o.streamGroup ?? null : null, this.proxy]); }

  /** A loop clip with a known picture length: it is read pass by pass (see `passOf`). */
  private get wraps() { return !!this.o.loop && this.o.kind === "video" && !!this.o.srcDuration && this.o.srcDuration > 0; }
  /** The first slot of pass n of a loop: the slot of the picture's first frame, `n` lengths of the picture after the clip's in-point (the rule of `TIE_BIAS`, with the frame at `video_start`). */
  private passStart(n: number) { const o = this.o; return Math.floor((o.facts!.video_start + n * o.srcDuration! - (o.srcIn ?? 0)) * o.rate + 0.5 + TIE_BIAS); }
  /** The pass slot k belongs to: the last whose first slot is at or before k. Every stream is bounded by these slots, never by where it happens to end. */
  private passOf(k: number) {
    const o = this.o, D = o.srcDuration!;
    let n = Math.ceil(((k + 0.5 - TIE_BIAS) / o.rate + (o.srcIn ?? 0) - o.facts!.video_start) / D) - 1;
    while (this.passStart(n + 1) <= k) n++;
    while (this.passStart(n) > k) n--;
    return n;
  }
  /** Whether the passes after a stream's first may come from one un-sought `-stream_loop -1` stream: only when the period such a stream would have is the pass length.
   *  That period runs from the video's first packet to the picture's end: the picture's recorded length (`video_duration`, else the container's `duration`) less `video_start`. It must equal `srcDuration` within
   *  PERIOD_TOLERANCE. In a render `srcDuration` is that same recorded length, so the two lengths cancel and the live test is `video_start` within the tolerance; the length comparison only bites for a `srcDuration`
   *  passed by hand, and a record that leaves the length out says nothing, so it is not trusted. A file with sound is never un-sought: the demuxer's loop period runs to the last packet of any stream, `-an` included
   *  (FFmpeg 9.1 starts the next pass one AAC frame late on an mp4 whose probed lengths are all equal). A proxy (proxy.ts) keeps the frames' times, not the file's lengths, so it is never un-sought either. Otherwise every pass is its own bounded stream, at `n * srcDuration` apart. */
  private fillsPass() {
    const f = this.o.facts as VideoFacts & { duration?: number; video_duration?: number | null; has_audio?: boolean };
    return !this.proxy && !f.has_audio && Math.abs((f.video_duration ?? f.duration)! - f.video_start - this.o.srcDuration!) <= PERIOD_TOLERANCE;
  }

  /** The ffmpeg command whose first frame is slot k of the clip (a reverse clip: its first slot), the same source frame whether the stream starts here or earlier, and with or without an audio track.
   *  It seeks to the keyframe before `pre` seconds ahead of the slot, or reads from the file's start when that point is within NO_SEEK_SPAN of the picture's start (`-noaccurate_seek` keeps the frames from there on, a gap in a variable-rate file included), puts every timestamp on the
   *  clip's clock (container start and in-point subtracted, TIE_BIAS added, the passes of a loop before the slot's added) and lets `fps` assign the slots, so the frame of a slot does not depend on the first frame decoded.
   *  A stream whose first frame is later than its slot grid (a read with no seek, or a seek in a format whose seek can land after the target) is filled back with that frame,
   *  from a whole number of slots before the slot, which keeps the grid's phase. A loop clip's stream reads the pass of its first slot and no loop, except `unsought`: a read from the file's start
   *  (no seek, so ffmpeg's loop restarts at 0) that carries on through the passes after. */
  private args(k: number, mode: "stream" | "still" | "tail" | "reach", at?: number, unsought = false): string[] {
    // still: the first frame only, as a forward clip (a freeze holds the frame the clip's first slot shows). tail: the clip read to the end of the picture without looping,
    // from at most two slots before it, whose last frame is the one a running clip holds there. reach: the still at source time `at` (default: a loop clip's in-point inside one pass),
    // with no wrap, to see whether the file really holds that stretch.
    const o = this.o, f = o.facts!, r = o.rate, D = o.srcDuration, reverse = !!o.reverse && mode === "stream", loop = !!o.loop && mode !== "tail" && mode !== "reach";
    const srcIn = mode === "tail" && D ? this.tailIn(D) : mode === "reach" && D ? at ?? (o.srcIn ?? 0) % D : (o.srcIn ?? 0);
    const a = ["-v", "error", "-nostdin"];
    if (mode === "stream" && this.hw) a.push("-hwaccel", "videotoolbox");
    let n = 0, ss = Math.max(0, srcIn + k / r - this.pre); // n: the pass of the slot; ss: where the seek aims, inside that pass
    if (loop && D) { n = this.passOf(k); ss = unsought ? 0 : Math.max(0, srcIn + k / r - n * D - this.pre); } // a slot's pre-roll in the pass before is not read: the fill below stands in for it
    if (unsought) a.push("-stream_loop", "-1");
    const shift = n * (D ?? 0) - srcIn - f.container_start + TIE_BIAS / r;
    const sought = seeksInput(ss, f.video_start); // a read near the picture's start has no seek: it reads from the file's start
    const fill = !sought || !seeksBefore(f.format) ? `:start_time=${((k - Math.ceil(this.pre * r)) / r).toFixed(6)}` : "";
    const slots = reverse // reverse buffers the whole segment, so it always streams from its start and keeps the slots of the clip
      ? [`trim=start=${(-0.25 / r).toFixed(6)}:end=${((Math.round((o.segLen ?? 1) * r) - 0.25) / r).toFixed(6)}`, "reverse"]
      : [`trim=start=${((k - 0.25) / r).toFixed(6)}`];
    // ffmpeg offsets an input -ss by the file's own start; a proxy starts at the picture's first frame (proxy.ts keeps the picture only), not at the source container's
    // start, so its seek names the source's timestamp itself (seek_timestamp) and lands where the same seek in the source does
    const seek = !sought ? [] : this.proxy ? ["-seek_timestamp", "1", "-ss", (ss + f.container_start).toFixed(6)] : ["-ss", ss.toFixed(6)];
    a.push("-noaccurate_seek", "-copyts", ...seek, ...this.input, "-an", "-sn",
      "-vf", ["settb=1/1000000", `setpts=PTS+(${shift.toFixed(6)})/TB`, `fps=${r}${mode === "tail" ? `:${FPS_END}` : ""}${fill}`, ...slots, ...this.vf].join(","));
    if (reverse) a.push("-to", ((o.segLen ?? 1) - 0.25 / r).toFixed(6));
    a.push("-fps_mode", "passthrough");
    if (mode === "still" || mode === "reach") a.push("-frames:v", "1");
    return [...a, "-f", "rawvideo", "-pix_fmt", "rgba", "-"];
  }

  /** The in-point the tail is read from: the clip's own, or two slots before the end of the picture when the clip starts later (its grid holds no slot of the picture then). */
  private tailIn(end: number) { return Math.max(0, Math.min(this.o.srcIn ?? 0, end - 2 / this.o.rate)); }

  private spawnAt(k: number) {
    this.stop();
    this.passEnd = Infinity; this.dry = false; this.hold = null;
    let unsought = false;
    if (this.wraps) { // a stream that starts at a pass's first slot may carry on through the later passes by itself; any other reads its own pass only
      const n = this.passOf(k);
      unsought = k === this.passStart(n) && this.fillsPass();
      if (!unsought) this.passEnd = this.passStart(n + 1) - 1;
    }
    this.proc = this.ffmpeg(this.args(this.o.reverse ? 0 : k, "stream", undefined, unsought));
    const proc = this.proc;
    if (!this.lengthCheck) { this.lengthCheck = this.checkLoopLength(); this.lengthCheck.catch(() => {}); } // awaited by readAt; this keeps a read that fails first from leaving it unhandled
    // Decoder text printed before the first frame is out belongs to the frames decoded ahead of the first slot (after a seek into a format whose seek can land mid-GOP, they miss their references)
    // and is never shown: on a clean exit only the text after it (all its text, for a run that put out no frame) asks for a software retry. Decoder text never fails a clean exit: which frames print it depends on where the stream starts
    // (a seek past a damaged frame prints nothing), so the length checks and the held last frame decide, as they do for a fresh read.
    const frameBytes = this.w * this.h * 4;
    let before = "", after = "", seen = 0, framed = false;
    proc.stderr?.on("data", (d) => { if (framed ? after.length < 2000 : before.length < 2000) { if (framed) after += d; else before += d; } });
    proc.stdout?.on("data", (d: Buffer) => { seen += d.length; if (seen >= frameBytes) framed = true; });
    // a spawn failure ('error') and a non-zero exit both count as a failed decode, before or after the first frame
    this.ended = new Promise((res) => {
      proc.once("error", (e) => { const t = `${before}${after}${e}`.trim(); res({ fail: t, retry: t, all: t }); });
      proc.once("close", (code, sig) => {
        const text = `${before}${after}`;
        if (code !== 0) { const t = `${text}ffmpeg exited with ${code ?? sig}`.trim(); res({ fail: t, retry: t, all: t }); }
        else res({ fail: "", retry: (framed ? after : before).trim(), all: text.trim() });
      });
    });
    this.stream = new FrameStream(this.proc, frameBytes);
    this.pos = this.o.reverse ? -1 : k - 1;
    this.tip = null;
    this.eof = false;
  }

  /** One frame: an image, or the clip's first slot (the frame its first slot shows when it plays). endOk: a clean ffmpeg exit with no frame (the in-point is at or past the video's end) answers null instead of an error. */
  private async decodeStill(endOk = false, mode: "still" | "reach" = "still", at?: number, signal?: AbortSignal): Promise<Buffer | null> {
    const o = this.o;
    const a = o.kind === "image" ? ["-v", "error", "-nostdin", ...this.picture(this.vf), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"] : this.args(0, mode, at);
    const n = this.w * this.h * 4;
    // async so several layers / contact-sheet tiles decode concurrently
    const r = await this.exec(a, signal);
    if (endOk && r.status === 0 && !r.out.length) return null;
    if (r.status !== 0 || r.out.length < n) {
      // FFmpeg 8.0 cannot decode a lossy WebP with transparency (its ALPH chunk); 7.1 and 9.0 can. It is that bug only when the file alone does
      // not decode either: a failure elsewhere (a filter) keeps ffmpeg's message
      const v = extname(o.path).toLowerCase() === ".webp" ? parseFfmpegVersion(ffmpegVersion()) : null;
      if (v?.[0] === 8 && v[1] === 0 && (await this.exec(["-v", "error", "-nostdin", "-i", o.path, "-frames:v", "1", "-f", "null", "-"], signal)).status !== 0)
        throw new EditError(`cannot decode ${o.path} with FFmpeg ${v.join(".")}: this may be FFmpeg 8.0.x's bug with lossy WebP with transparency (${r.err.slice(0, 200).trim()})`, "decode_failed",
          "if another program opens the file, install FFmpeg 9.0 or newer, or 7.1 or older; if none does, the file itself is damaged");
      throw new EditError(`cannot decode ${o.path}: ${r.err.slice(0, 300)}`, "decode_failed");
    }
    return r.out.subarray(0, n);
  }

  /** One ffmpeg run to its end through ffmpeg() (close() waits for it): its exit status, stdout and the start of its stderr. An abort kills it. */
  private async exec(a: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const p = this.ffmpeg(a);
    const done = new Promise<{ status: number | null; out: Buffer; err: string }>((res) => {
      const chunks: Buffer[] = []; let err = "";
      p.stdout!.on("data", (d: Buffer) => chunks.push(d));
      p.stderr!.on("data", (d) => { if (err.length < 2000) err += d; });
      p.on("error", (e) => res({ status: -1, out: Buffer.alloc(0), err: String(e) }));
      p.on("close", (status) => res({ status, out: Buffer.concat(chunks), err }));
    });
    try { return await unlessAborted(done, signal); }
    catch (e) { p.kill("SIGKILL"); throw e; }
  }

  /** The last frame of the clip's own stream (null: none), the one a clip that plays to the end of the picture holds: the clip's command started two slots before the end, keeping the final frame. */
  private async tailFrame(signal?: AbortSignal): Promise<Buffer | null> {
    return (this.tail ??= { frame: await this.decodeTail(signal) }).frame;
  }

  private async decodeTail(signal?: AbortSignal): Promise<Buffer | null> {
    const o = this.o, end = o.srcDuration;
    // a source with no known length has no slot to start from: its last second, whichever frame the grid starts at
    const a = end ? this.args(Math.max(0, Math.floor((end - this.tailIn(end)) * o.rate) - 2), "tail")
      : ["-v", "error", "-nostdin", "-sseof", "-1", ...this.input, "-an", "-sn", "-vf", [`fps=${o.rate}:${FPS_END}`, ...this.vf].join(","), "-f", "rawvideo", "-pix_fmt", "rgba", "-"];
    const p = this.ffmpeg(a);
    p.stderr!.resume();
    const fs = new FrameStream(p, this.w * this.h * 4);
    let out: Buffer | null = null;
    try {
      for (let f = await fs.read(signal); f; f = await fs.read(signal)) out = Buffer.from(f); // read() hands out a reused buffer
    } finally { try { p.stdout!.destroy(); p.kill("SIGKILL"); } catch { /* ignore */ } }
    return out;
  }

  /** A source that ends well inside its probed picture length (at `at` source seconds) is damaged or was replaced, and holding its last frame would hide that. */
  private endedEarly(at: number, absolute = false) { // absolute: `at` is a source time (a freeze), also for a loop or reverse clip
    const o = this.o;
    return (absolute || (!o.reverse && !o.loop)) && !!o.srcDuration && at < o.srcDuration - 0.5 - 1 / o.rate;
  }

  private gone(why: string, at: number, text = "") { // text: what the run printed, so a check that throws after a clean exit keeps the decoder's words
    return new EditError(`decode failed for ${this.o.path}: ${why} at ${at.toFixed(2)}s${text ? `: ${text.slice(0, 300)}` : ""}`, "decode_failed", "relink_asset with the same path probes the file again, which records a shorter picture when the file reports one; otherwise trim the clip to the picture's length. The file may be truncated or have changed");
  }

  /** A loop clip repeats the probed length: a source that holds no frame at the point where a plain clip would call it ended early (`endedEarly`) loops at its real length and shows other frames than the clip's slots name. */
  private async checkLoopLength(): Promise<void> {
    const o = this.o, D = o.srcDuration, at = D ? D - 0.5 - 1 / o.rate : 0;
    if (!o.loop || !D || at <= 0) return;
    // the answer is the file's: a preview or a render segment builds a new FrameSource per read, so it is kept per file version (file-stamp.ts) and point (a failed read is not kept;
    // a path that cannot be stat'ed, a missing file or a URL, has no key and its answer is not kept)
    const st = fileStamp(o.path), key = st ? `${o.path}|${st}|${at}` : null;
    let held = key ? LOOP_REACH.get(key) : undefined;
    if (!held) {
      held = this.decodeStill(true, "reach", at).then((f) => !!f);
      if (key) {
        if (LOOP_REACH.size >= 256) LOOP_REACH.delete(LOOP_REACH.keys().next().value!);
        LOOP_REACH.set(key, held);
        held.catch(() => LOOP_REACH.delete(key!));
      }
    }
    if (!(await held)) throw new EditError(`decode failed for ${o.path}: the source ended before its probed length at ${at.toFixed(2)}s (the project records ${D.toFixed(2)}s of picture)`, "decode_failed",
      "relink_asset with the same path probes the file again. If the error stays, the file's recorded length is longer than its picture (a truncated file, or an mkv/webm whose sound outlasts its picture): remux it to mp4 and relink, or set loop false");
  }

  /** The frame a freeze holds: the one at the in-point (wrapped into the source for a loop clip); at or past the video's end, its last frame, as a playing clip holds it (a source that ends well inside its probed length stays decode_failed). */
  private async frozenFrame(signal?: AbortSignal): Promise<Buffer> {
    const o = this.o;
    let at = o.srcIn ?? 0;
    if (o.loop && o.srcDuration) at %= o.srcDuration;
    // the still below reads only the pass of slot 0, which can end before the picture starts (an in-point in a late video's lead-in) and then holds no frame of its own: a loop first reads its in-point
    // inside one pass, which alone tells a source that ends well inside its probed length from that gap
    const passes = !!o.loop && !!o.srcDuration;
    if (passes && !(await this.decodeStill(true, "reach", undefined, signal)) && this.endedEarly(at, true)) throw this.gone("the source ended before the frozen frame", at);
    const f = await this.decodeStill(true, "still", undefined, signal);
    if (f) return f;
    // an empty still of a loop whose reach read held is the gap before the pass's picture: the clip shows the tail frame there, as it does while it plays
    if (!passes && this.endedEarly(at, true)) throw this.gone("the source ended before the frozen frame", at);
    const last = await this.tailFrame(signal);
    if (!last) throw this.gone("the source has no frame", at);
    return last;
  }

  /** u: source seconds since the in-point (>= 0). An abort rejects with the signal's reason and leaves the source as good as before: a running stream stays where it got to. */
  async readAt(u: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const o = this.o;
    if (o.kind === "image") {
      if (this.still) return this.still;
      const kept = this.storeKey ? stillStore.get(this.storeKey, 0) : undefined; // a still a closed layer decoded (a seek away and back)
      if (kept) return (this.still = kept);
      this.still = (await this.decodeStill(false, "still", undefined, signal))!;
      if (this.storeKey) stillStore.put(this.storeKey, 0, this.still);
      return this.still;
    }
    if (o.freeze) return (this.still ??= await this.frozenFrame(signal));
    const frame = await this.readFrame(u, signal);
    if (this.lengthCheck) await unlessAborted(this.lengthCheck, signal); // started beside the first spawn: no frame of a loop source is handed out before its length is known to hold
    return frame;
  }

  private measured(part: "spawn" | "frame", ms: number) {
    const key = this.pixelKey, c = READ_COST.get(key) ?? {};
    READ_COST.delete(key);
    if (READ_COST.size >= READ_COST_PICTURES) READ_COST.delete(READ_COST.keys().next().value!);
    READ_COST.set(key, { ...c, [part]: c[part] === undefined ? ms : c[part]! + COST_SMOOTH * (ms - c[part]!) });
  }

  private async readFrame(u: number, signal?: AbortSignal): Promise<Buffer> {
    const o = this.o;
    if (this.hwTry) { this.hwTry = false; this.hw &&= await videoToolbox("decode"); } // before the first hwaccel stream: a VideoToolbox that hangs would hang it for good
    const k = Math.max(0, Math.round(u * o.rate));
    if (this.eof && k > this.pos) return this.ending!;
    if (k === this.pos && this.tip) return this.tip;
    const kept = this.storeKey ? frameStore.get(this.storeKey, k) : undefined;
    if (kept) return kept; // a slot this picture decoded before: the running stream (if any) stays where it is
    const t0 = performance.now(), from = this.pos, c = this.storeKey ? READ_COST.get(this.pixelKey) : undefined;
    const costed = c?.spawn !== undefined && c.frame !== undefined;
    let spawnedAt: number | null = null, clean = this.storeKey !== null;
    // k is pos with no frame: a stream that was empty from its first slot. A retained forward jump on the running stream is decoded through unless a new decoder is measured to cost less (nothing measured yet: the span of two seconds)
    const dear = this.storeKey !== null && costed ? (k - this.pos) * c!.frame! > c!.spawn! : k - this.pos > Math.max(4, o.rate * 2);
    if (!this.proc || k < this.pos || (k === this.pos && !this.tip) || dear) {
      if (o.reverse && this.proc && k > this.pos) { /* keep streaming */ } else {
        spawnedAt = k;
        this.spawnAt(k);
      }
    }
    // a running stream catching up (one that has put out a frame: an aborted read can leave one still starting, whose wait is not its pace): its pace is measured, and a jump that proves dear is given to a new decoder
    const catching = spawnedAt === null && from >= 0 && !!this.storeKey && !!this.tip;
    while (this.pos < k) {
      if (this.pos + 1 > this.passEnd) { this.spawnAt(this.pos + 1); clean = false; continue; } // a loop clip: the next pass starts at its own first slot
      if (this.dry) { this.pos++; this.tip = this.hold; continue; }
      if (catching && spawnedAt === null && c?.spawn !== undefined && this.pos - from >= COST_PROBE_FRAMES && (k - this.pos) * ((performance.now() - t0) / (this.pos - from)) > c.spawn) {
        spawnedAt = k; clean = false; this.spawnAt(k); continue; // the frames decoded so far cost more per frame than a new decoder costs altogether
      }
      signal?.throwIfAborted();
      const f = await this.stream!.read(signal);
      if (!f) {
        const end = await this.ended!;
        if (end.retry && this.hw) { this.hw = false; clean = false; this.spawnAt(k); continue; } // retry once in software
        if (end.fail) throw new EditError(`decode failed for ${o.path}: ${end.fail.slice(0, 300)}`, "decode_failed");
        // a clean end: past the probed length the last frame is held (the documented 'clip needs more source' warning);
        // a source that ends well inside its probed length is damaged or was replaced, and a hold would hide that
        const at = (o.srcIn ?? 0) + k / o.rate;
        if (this.endedEarly(at)) throw this.gone(`the source ended after ${this.pos + 1} frames`, at, end.all);
        if (this.wraps) { // a loop clip: the stream ended before its pass did (a file shorter than the pass, or a pass that starts after the picture): its last frame holds to the pass's end
          const held = await this.tailFrame(signal) ?? this.tip;
          if (!held) throw this.gone("the source has no frame", at, end.all);
          this.dry = true; this.hold = held;
          continue;
        }
        // a fresh source read at or past the end (preview, still, sheet tile, a later render segment) holds the source's last frame, like a streamed one
        // (the source's last frame, which the tail read keeps: `fps` gives a last frame that ends inside its own slot no slot of the stream, so the stream's newest is the one before it.
        // A source that ends before the tail's first slot (two slots before its probed length) has no tail and holds its stream's newest frame. A reverse clip has only its stream's.
        // `tip` stays the frame at `pos`)
        this.ending = o.reverse ? this.tip : await this.tailFrame(signal) ?? this.tip;
        if (!this.ending) throw this.gone("the source has no frame", at, end.all);
        this.eof = true;
        return this.ending;
      }
      this.pos++;
      this.tip = f;
      if (this.storeKey && this.pos > k - KEEP_BEHIND) frameStore.put(this.storeKey, this.pos, f); // the catch-up from the keyframe is decoded and dropped: copying it is churn that holds memory until a collection
    }
    if (clean) { // what this read cost, when nothing but decoding went into it
      const ms = performance.now() - t0, n = this.pos - from;
      if (spawnedAt === null && catching && n >= COST_PROBE_FRAMES) this.measured("frame", ms / n);
      else if (spawnedAt !== null && spawnedAt === k) this.measured("spawn", ms);
    }
    return this.tip!;
  }

  private ffmpeg(args: string[]) {
    if (this.closed) throw new Error(`decoder for ${this.o.path} started after its source was closed`);
    const p = spawnChild("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    this.running.add(p);
    const done = () => this.running.delete(p);
    p.once("exit", done); p.once("error", done);
    return p;
  }

  private stop() {
    const p = this.proc;
    this.proc = null; this.stream = null;
    if (p) try { p.stdout?.destroy(); p.kill("SIGKILL"); } catch { /* ignore */ }
  }

  /** Stops the decoder for good: a read still in flight (a sibling layer's, when another failed) starts no new one, it fails. Resolves once every decoder this source started
   *  has exited (also those a seek or an earlier close stopped): until then one may hold the source open, and Windows refuses to delete an open file. */
  close(): Promise<void> {
    const proxy = this.closed ? null : this.proxy, held = this.closed ? null : this.held; // once: a second close holds nothing more
    this.closed = true;
    this.stop();
    // the holds outlive the decoders: until every one has exited it may have the file open, so cache cleanup must still leave it
    return Promise.all([...this.running].map((q) => new Promise<void>((ok) => { q.once("exit", () => ok()); q.once("error", () => ok()); }))).then(() => {
      if (proxy) releaseProxy(proxy);
      if (held) releaseFile(held);
    });
  }
}
