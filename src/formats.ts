// What render writes, by output extension: the one table encode.ts renders from, and the source of every list of output formats, codecs and
// qualities (MCP schema and text, CLI help, capabilities, the guide, the UI's export dialog through build-ui.ts). A leaf module: no imports.

export type VideoCodec = "h264" | "hevc" | "prores" | "prores_4444" | "vp9";
export type Codec = VideoCodec | "auto";

/** The MIME type of the MP4 family: the files the page plays in its own player and offers to download (an HEVC one only where the browser decodes HEVC). */
export const MP4_MIME = "video/mp4";
/** Video containers: default codec ("auto"), audio args, container args (kept when the file has no audio), the soft-subtitle codec render
 *  subtitles=true muxes, the MIME type the UI serves it as, and a note for the docs. */
export const FORMATS: Record<string, { codec: VideoCodec; audio: string[]; flags?: string[]; subs: string; mime: string; doc?: string }> = {
  ".mp4": { codec: "h264", audio: ["-c:a", "aac", "-b:a", "192k"], flags: ["-movflags", "+faststart"], subs: "mov_text", mime: MP4_MIME, doc: "H.264; codec=hevc for H.265" },
  ".m4v": { codec: "h264", audio: ["-c:a", "aac", "-b:a", "192k"], flags: ["-movflags", "+faststart"], subs: "mov_text", mime: MP4_MIME, doc: "H.264" },
  ".mov": { codec: "prores", audio: ["-c:a", "pcm_s16le"], subs: "mov_text", mime: "video/quicktime", doc: "ProRes 422; codec=prores_4444 keeps alpha with a transparent background" },
  ".webm": { codec: "vp9", audio: ["-c:a", "libopus", "-b:a", "160k"], subs: "webvtt", mime: "video/webm", doc: "VP9, alpha ok" },
  ".mkv": { codec: "h264", audio: ["-c:a", "aac", "-b:a", "192k"], subs: "srt", mime: "video/x-matroska" },
};
/** Codec -> containers it can go in, and the containers where it keeps an alpha channel. ffmpeg writes .m4v with its M4V muxer, which has no tag for HEVC. */
export const CODECS: Record<VideoCodec, { exts: string[]; alpha: string[] }> = {
  h264: { exts: [".mp4", ".m4v", ".mov", ".mkv"], alpha: [] },
  hevc: { exts: [".mp4", ".mov", ".mkv"], alpha: [] },
  prores: { exts: [".mov", ".mkv"], alpha: [] },
  prores_4444: { exts: [".mov"], alpha: [".mov"] },
  vp9: { exts: [".webm", ".mkv"], alpha: [".webm"] },
};
/** An animated gif: drawn at half size at most, no audio, no codec choice. */
export const GIF = ".gif";
/** Audio-only exports: no frames are rendered, just the mix for the range. mime: what the UI serves it as. */
export const AUDIO_FORMATS: Record<string, { codec: string; args: string[]; mime: string }> = {
  ".wav": { codec: "pcm_s16le", args: ["-c:a", "pcm_s16le"], mime: "audio/wav" },
  ".mp3": { codec: "mp3", args: ["-c:a", "libmp3lame", "-b:a", "192k"], mime: "audio/mpeg" },
  ".m4a": { codec: "aac", args: ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"], mime: "audio/mp4" },
  ".aac": { codec: "aac", args: ["-c:a", "aac", "-b:a", "192k"], mime: "audio/aac" },
  ".flac": { codec: "flac", args: ["-c:a", "flac"], mime: "audio/flac" },
};
/** The pictures AgentCut writes (stills, previews, contact sheets, a gif) and shows: their MIME types, for the UI and MCP view_image. */
export const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", [GIF]: "image/gif" };
/** One still frame at start (api.ts renderStill). */
export const STILL_FORMATS = [".png", ".webp"];
/** Hand-off project files (export_timeline): format name -> its extension, the MIME type the UI serves it as, and the editors that open it. */
export const INTERCHANGE_FORMATS = {
  fcpxml: { ext: ".fcpxml", mime: "application/xml", doc: "Final Cut Pro" },
  otio: { ext: ".otio", mime: "application/json", doc: "OpenTimelineIO: DaVinci Resolve, Premiere, Avid" },
} as const;
export type InterchangeFormat = keyof typeof INTERCHANGE_FORMATS;
/** Subtitle files (export_captions): format name -> its extension. */
export const SUB_FORMATS = { srt: { ext: ".srt" }, vtt: { ext: ".vtt" } } as const;
export type SubFormat = keyof typeof SUB_FORMATS;
const names = <K extends string>(t: Record<K, unknown>) => Object.keys(t) as [K, ...K[]];
export const INTERCHANGE_NAMES = names(INTERCHANGE_FORMATS);
export const SUB_NAMES = names(SUB_FORMATS);
/** The format of a table whose extension is `ext` (any case), if one is. */
export const formatOfExt = <K extends string>(t: Record<K, { ext: string }>, ext: string): K | undefined => (Object.keys(t) as K[]).find((k) => t[k].ext === ext.toLowerCase());
/** ".fcpxml (Final Cut Pro), .otio (...)" for help and hints. */
export const interchangeDoc = (sep = ", ") => INTERCHANGE_NAMES.map((k) => `${INTERCHANGE_FORMATS[k].ext} (${INTERCHANGE_FORMATS[k].doc})`).join(sep);
/** The extensions of a format table joined: ".srt|.vtt". */
export const extsOf = (t: Record<string, { ext: string }>, sep = "|") => Object.values(t).map((f) => f.ext).join(sep);
export const QUALITY: Record<string, { crf: number; preset: string; vp9: number; x265: number; vt: number }> = {
  draft: { crf: 30, preset: "ultrafast", vp9: 40, x265: 32, vt: 45 },
  standard: { crf: 20, preset: "veryfast", vp9: 32, x265: 24, vt: 62 },
  high: { crf: 16, preset: "slow", vp9: 24, x265: 20, vt: 75 },
};

/** The UI's quick Play (encode.ts RenderOpts.preview): its H.264 encoder (draft software x264 that holds no frame back for reordering) and its fragmenting
 *  (a fragment about every 0.1 s, so the page's first picture waits for little). The UI's cache key of a quick Play hashes these, so a change here is never served from an older file. */
export const PREVIEW_ENCODE = { encoder: ["-c:v", "libx264", "-crf", String(QUALITY.draft.crf), "-preset", QUALITY.draft.preset, "-tune", "zerolatency"], fragUs: 100_000 };

/** Every extension the encoder writes (encode.ts renderVideo): the videos, the gif and the audio-only files. */
export const ENCODED_EXTS = [...Object.keys(FORMATS), GIF, ...Object.keys(AUDIO_FORMATS)];
/** Every extension render writes a file for (the interchange and subtitle exports it hands on are not renders). */
export const RENDER_EXTS = [...ENCODED_EXTS, ...STILL_FORMATS];
/** The outputs render subtitles=true can mux a soft subtitle track into. */
export const SUBTITLED = Object.keys(FORMATS).filter((k) => FORMATS[k].subs);
export const CODEC_NAMES = ["auto", ...Object.keys(CODECS)] as [Codec, ...Codec[]];
export const QUALITIES = Object.keys(QUALITY) as [string, ...string[]];
/** The video formats of the MP4 family (MP4_MIME). */
export const MP4_FAMILY = Object.keys(FORMATS).filter((k) => FORMATS[k].mime === MP4_MIME);

/** The video formats with their notes: [".mp4 (H.264; ...)", ".m4v (H.264)", ..., ".mkv"]. */
export const videoFormatsList = () => Object.entries(FORMATS).map(([k, f]) => (f.doc ? `${k} (${f.doc})` : k));
/** The same as one line, for the docs. */
export const videoFormatsDoc = () => videoFormatsList().join(", ");
/** The codecs and containers that keep an alpha channel: ".mov (codec prores_4444) or .webm (codec vp9)". */
export const alphaDoc = () => Object.entries(CODECS).flatMap(([c, v]) => v.alpha.map((e) => `${e} (codec ${c})`)).join(" or ");
/** Where the soft subtitle track goes: ".mp4 mov_text, ..., .mkv srt". */
export const subtitlesDoc = () => SUBTITLED.map((k) => `${k} ${FORMATS[k].subs}`).join(", ");
