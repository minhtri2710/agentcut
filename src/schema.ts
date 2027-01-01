// Timeline schema tables, types, parsing, suggestions, prototype guards, and pure timeline helpers.
// Leaf-adjacent: imports only own.ts, parse.ts, color.ts, audiofx.ts, ease.ts, clip-types.ts (no layout, validate, or anim).
import { AUDIO_FX_DOC, PER_CLIP_KEYS } from "./audiofx.ts";
import { COLOR_SPACES, GRADE_FIELDS, LOOKS, NO_MATRIX } from "./color.ts";
import { EASE, EASING_SPELLING, easingIssue } from "./ease.ts";
import { own } from "./own.ts";
import { isPinned, PINNABLE } from "./pin.ts";
import { CLIP_PREFIX, CLIP_TYPES, TEXTY, VISUAL_TYPES } from "./clip-types.ts";
import type { FieldSection } from "./field-sections.ts";
import { type Dict, EditError, parseTime } from "./parse.ts";

export const SCHEMA_VERSION = 1;

export interface BaseClip extends Dict {
  id: string;
  type: string;
  name?: string;
  start?: number | string;
  duration: number | string;
  enabled?: boolean;
  until_end?: boolean;
  end_at?: string;
  attach_to?: string;
  offset?: number | string;
  match_duration?: boolean | string;
  end_offset?: number | string;
}
export interface Clip extends BaseClip { type: string }
export interface Track extends Dict { id: string; kind?: "video" | "audio"; magnetic?: boolean; locked?: boolean; muted?: boolean; hidden?: boolean; role?: string; duck?: number; volume?: number; clips: Clip[] }
export interface Asset extends Dict { path: string; kind: "video" | "image" | "audio" | "lottie"; duration?: number; video_duration?: number; width?: number; height?: number }
/** The seconds of source a clip of `type` can play: a video clip ends with the picture (video_duration, set when the sound outlasts it), any other clip with the file. */
export const sourceLen = (a: Pick<Asset, "duration" | "video_duration">, type: string) => (type === "video" && a.video_duration ? a.video_duration : a.duration!);
export interface Timeline { version: number; revision: number; name: string; settings: Dict; assets: Record<string, Asset>; tracks: Track[]; markers: Dict[]; meta?: Dict }
export interface Issue { level: "error" | "warning" | "info"; path: string; message: string; hint?: string }

export const PRESETS: Record<string, [number, number]> = {
  reels: [1080, 1920], tiktok: [1080, 1920], shorts: [1080, 1920], story: [1080, 1920],
  youtube: [1920, 1080], landscape: [1920, 1080], "720p": [1280, 720], "4k": [3840, 2160],
  square: [1080, 1080], portrait: [1080, 1350],
};
/** The presets grouped by size, for the docs: "reels|tiktok|shorts|story 1080x1920, youtube|landscape 1920x1080, ...". */
export function presetsDoc(): string {
  const by = new Map<string, string[]>();
  for (const [n, [w, h]] of Object.entries(PRESETS)) by.set(`${w}x${h}`, [...(by.get(`${w}x${h}`) ?? []), n]);
  return [...by].map(([size, names]) => `${names.join("|")} ${size}`).join(", ");
}
/** The canvas size of preset `name`; an unknown name is bad_preset with the nearest name. */
export function presetSize(name: unknown): [number, number] {
  const dims = own(PRESETS, name);
  if (dims) return dims;
  const s = suggest(name, Object.keys(PRESETS));
  throw new EditError(`unknown preset '${name}'`, "bad_preset", `${s ? `did you mean '${s}'? ` : ""}presets: ${Object.keys(PRESETS).join(", ")}`);
}

export { CLIP_PREFIX, CLIP_TYPES, drawn, TEXTY, VISUAL_TYPES } from "./clip-types.ts";
/** The asset kinds each media clip type plays (a video clip over an image shows it as a still, with a warning); validate refuses every other pair. */
export const PLAYS: Record<string, string[]> = { video: ["video", "image"], image: ["image"], audio: ["audio", "video"], lottie: ["lottie"] };
export const MEDIA_TYPES = new Set(Object.keys(PLAYS));
// The name lists below are tuples: the renderer's dispatch on each (anim.ts, effects.ts, render.ts) is typed by its union, so typecheck refuses a
// name here that the renderer does not draw. The easing names are the curve table's own keys.
export const ENTER_EXIT = ["fade", "slide_up", "slide_down", "slide_left", "slide_right", "pop", "zoom_in", "zoom_out",
  "wipe_left", "wipe_right", "wipe_up", "wipe_down", "blur", "drop", "spin", "typewriter", "words", "bounce", "flip"] as const;
export type EnterExit = (typeof ENTER_EXIT)[number];
export const TRANSITIONS = ["crossfade", "dip_black", "dip_white", "slide_left", "slide_right", "slide_up", "slide_down",
  "push_left", "push_right", "push_up", "push_down", "wipe_left", "wipe_right", "wipe_up", "wipe_down", "zoom", "circle",
  "blur", "flash", "glitch", "spin", "zoom_blur"] as const;
export type Transition = (typeof TRANSITIONS)[number];
export const MOTIONS = ["ken_burns", "ken_burns_out", "pan_left", "pan_right", "pan_up", "pan_down", "pulse", "float",
  "shake", "zoom_slow", "sway"] as const;
export type Motion = (typeof MOTIONS)[number];
export const EASINGS = Object.keys(EASE);
export const FITS = ["cover", "contain", "fill", "none", "blur"];
export const STEMS = ["voice", "music"];
/** the models separate_audio can use; a clip with no stem_model uses the first */
export const STEM_SEPARATORS = ["spleeter", "roformer"];
export const BLENDS = ["normal", "multiply", "screen", "add", "overlay", "darken", "lighten", "color_dodge", "soft_light", "difference"] as const;
export type Blend = (typeof BLENDS)[number];
export const POSITIONS = ["center", "top", "bottom", "left", "right", "top_left", "top_right", "bottom_left", "bottom_right"];
/** Bounds of a text clip's `reveal`: the lift sizes the canvas a reveal is drawn on and the stagger and duration the time it takes, so each is checked before anything is allocated. */
export const REVEAL_LIMITS = { stagger: [0.001, 5], duration: [0.01, 10], rise: [0, 400] } as const;
export const REVEAL_UNITS = ["grapheme", "word"] as const;
export function revealIssues(r: unknown): { path: string; message: string; hint?: string }[] {
  if (!r || typeof r !== "object" || Array.isArray(r)) return [{ path: "", message: "reveal must be an object", hint: "{unit, stagger, duration, ease, rise}" }];
  const out: { path: string; message: string; hint?: string }[] = [], o = r as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["unit", "stagger", "duration", "ease", "rise"].includes(k)) out.push({ path: `.${k}`, message: `unknown reveal field '${k}'`, hint: "unit, stagger, duration, ease, rise" });
  if (o.unit !== undefined && !(REVEAL_UNITS as readonly unknown[]).includes(o.unit)) out.push({ path: ".unit", message: "reveal unit must be grapheme or word" });
  const bad = o.ease === undefined ? null : easingIssue(o.ease);
  if (bad) out.push({ path: ".ease", message: `reveal ${bad}`, hint: EASING_SPELLING });
  for (const k of ["stagger", "duration", "rise"] as const) {
    const v = o[k], [lo, hi] = REVEAL_LIMITS[k];
    if (v !== undefined && !(typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi)) out.push({ path: `.${k}`, message: `reveal ${k} must be a number from ${lo} to ${hi}` });
  }
  return out;
}
export const CAPTION_STYLES = ["karaoke", "word", "reveal", "line"];
export const SHAPES = ["rect", "circle", "ellipse", "line", "triangle", "star", "heart", "arrow"] as const;
export type Shape = (typeof SHAPES)[number];
/** Mask shapes: the bands (linear, mirror) and shapes cut with the shape's own path. */
export const MASKS = ["rect", "circle", "ellipse", "linear", "mirror", "heart", "star"] as const;
export type Mask = (typeof MASKS)[number];
/** One sub-field of an object-valued clip field or effect: what it may hold. `min`/`max` are inclusive, `above`/`below` exclusive. */
export type Sub =
  | { is: "number" | "time"; min?: number; max?: number; above?: number; below?: number }
  | { is: "enum"; of: readonly string[] }
  | { is: "boolean" | "string" | "color" | "colors" | "easing" };
export type SubTable = Record<string, Sub>;
const ANY: Sub = { is: "number" }, NONNEG: Sub = { is: "number", min: 0 }, UNIT: Sub = { is: "number", min: 0, max: 1 }, COLOUR: Sub = { is: "color" }, WHEN: Sub = { is: "time" };
/** One source of truth per effect: its doc and the parameters it reads besides type, start and duration, so add_effect and validate refuse a misspelled one. */
const EFFECT_TABLE = {
  glitch: { doc: "digital glitch slices + colour split; intensity 0..1", params: { intensity: UNIT } },
  rgb_split: { doc: "chromatic aberration; amount px (default 12)", params: { amount: ANY } },
  flash: { doc: "white flash; at (s, default 0), duration (0.25)", params: { at: WHEN } }, // at may be negative: a head trim leaves a flash that is under way
  grain: { doc: "film grain; intensity 0..1 (0.25)", params: { intensity: UNIT } },
  zoom_blur: { doc: "radial zoom blur; intensity 0..1", params: { intensity: UNIT } },
  vignette: { doc: "dark edges; intensity 0..1 (0.5)", params: { intensity: UNIT } },
  vhs: { doc: "scanlines + colour bleed + wobble; intensity 0..1", params: { intensity: UNIT } },
  letterbox: { doc: "cinematic bars; ratio (2.39)", params: { ratio: { is: "number", above: 0 } } },
  strobe: { doc: "on/off blink; freq Hz (8)", params: { freq: { is: "number", above: 0 } } },
  blur: { doc: "gaussian blur; radius px", params: { radius: NONNEG } },
  bw: { doc: "black & white", params: {} },
  invert: { doc: "invert colours", params: {} },
  hue: { doc: "hue rotate; degrees", params: { degrees: ANY } },
  brightness: { doc: "multiplier (1.2)", params: { amount: NONNEG } },
  contrast: { doc: "multiplier (1.2)", params: { amount: NONNEG } },
  saturate: { doc: "multiplier (1.4)", params: { amount: NONNEG } },
} satisfies Record<string, { doc: string; params: SubTable }>;
export type Effect = keyof typeof EFFECT_TABLE;
export const EFFECT_SPECS: Record<string, { doc: string; params: SubTable }> = EFFECT_TABLE;
export const EFFECTS: Record<string, string> = Object.fromEntries(Object.entries(EFFECT_SPECS).map(([k, s]) => [k, s.doc]));
const effectTable = (type: string): SubTable => ({ type: { is: "string" }, start: { is: "time", min: 0 }, duration: { is: "time", above: 0 }, ...EFFECT_SPECS[type].params });
/** The keys an effect entry may hold (add_effect and the `effects` lists of a clip and of the settings). */
export const effectKeys = (type: string) => Object.keys(effectTable(type));

/** The keys of a keyframe written as an object; kfPoint reads them. */
export const KEYFRAME_KEYS = ["t", "v", "value", "ease"];

const OUTLINE: SubTable = { color: COLOUR, width: NONNEG };
const ANIM: SubTable = { type: { is: "string" }, duration: { is: "time", above: 0 }, ease: { is: "easing" } };
/** The sub-fields of each object-valued clip field, as the renderer reads them. */
export const OBJECT_FIELDS: Record<string, SubTable> = {
  crop: Object.fromEntries(["left", "right", "top", "bottom"].map((k) => [k, { is: "number", min: 0, below: 1 }])),
  mask: { shape: { is: "enum", of: MASKS }, x: ANY, y: ANY, width: NONNEG, height: NONNEG, feather: NONNEG, radius: NONNEG, invert: { is: "boolean" }, angle: ANY },
  shadow: { color: COLOUR, x: ANY, y: ANY, blur: NONNEG },
  border: OUTLINE, stroke: OUTLINE,
  gradient: { colors: { is: "colors" }, angle: ANY },
  glow: { color: COLOUR, blur: NONNEG },
  background: { color: COLOUR, padding: NONNEG, radius: NONNEG },
  enter: ANIM, exit: ANIM, transition: ANIM,
  motion: { type: { is: "string" }, amount: NONNEG, freq: NONNEG },
};
/** The motions that read `freq`. */
const FREQ_MOTIONS = ["pulse", "float", "sway"];
/** The sub-fields a mask of some shape does not read (maskAlpha): the bands are turned lines, only a rect has corners. */
const maskUnread = (shape: unknown) => shape === "linear" ? ["width", "height", "radius"] : shape === "mirror" ? ["width", "radius"] : shape === "rect" ? ["angle"] : ["angle", "radius"];
/** A caption word: its text and times, each under the names captionWords reads. */
const WORD_FIELDS: SubTable = { text: { is: "string" }, word: { is: "string" }, w: { is: "string" }, start: WHEN, s: WHEN, end: WHEN, e: WHEN };

type SubIssue = { path: string; message: string; hint?: string };
const bounds = (s: { min?: number; max?: number; above?: number; below?: number }) =>
  [s.min !== undefined && `>= ${s.min}`, s.above !== undefined && `> ${s.above}`, s.max !== undefined && `<= ${s.max}`, s.below !== undefined && `< ${s.below}`].filter(Boolean).join(" and ");
const inBounds = (n: number, s: { min?: number; max?: number; above?: number; below?: number }) =>
  Number.isFinite(n) && n >= (s.min ?? -Infinity) && n <= (s.max ?? Infinity) && n > (s.above ?? -Infinity) && n < (s.below ?? Infinity);

function subIssue(v: unknown, s: Sub, path: string, what: string, key: string): SubIssue[] {
  const bad = (message: string, hint?: string) => [{ path, message, ...(hint ? { hint } : {}) }];
  const colour = (c: unknown, at: string): SubIssue[] => {
    try { parseColor(c); return []; }
    catch (e) { if (!(e instanceof EditError)) throw e; return [{ path: at, message: e.message, hint: e.hint }]; }
  };
  switch (s.is) {
    case "number": return typeof v === "number" && inBounds(v, s) ? [] : bad(`${what} ${key} must be a number${bounds(s) && " " + bounds(s)}, got ${JSON.stringify(v)}`);
    case "time": {
      let n: number;
      try { n = parseTime(v, `${what} ${key}`); } catch (e) { if (!(e instanceof EditError)) throw e; return bad(e.message, e.hint); }
      return inBounds(n, s) ? [] : bad(`${what} ${key} must be ${bounds(s)} seconds, got ${JSON.stringify(v)}`);
    }
    case "enum": {
      if (s.of.includes(v as string)) return [];
      const near = suggest(v, s.of);
      return bad(`unknown ${what} ${key} ${JSON.stringify(v)}`, near ? `did you mean '${near}'?` : `options: ${s.of.join(", ")}`);
    }
    case "boolean": case "string": return typeof v === s.is ? [] : bad(`${what} ${key} must be a ${s.is}, got ${JSON.stringify(v)}`);
    case "color": return colour(v, path);
    case "easing": {
      const fault = easingIssue(v), near = typeof v === "string" ? suggest(v, EASINGS) : null;
      return fault ? bad(`${what} ${fault}`, near ? `did you mean '${near}'? Or ${EASING_SPELLING}` : EASING_SPELLING) : [];
    }
    case "colors": return Array.isArray(v) && v.length ? v.flatMap((c, i) => colour(c, `${path}[${i}]`)) : bad(`${what} ${key} must be a non-empty list of colours`);
  }
}

/** Unknown sub-fields and bad values of an object, with paths relative to it (".key"). */
function tableIssues(obj: Dict, table: SubTable, what: string): SubIssue[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    if (k.startsWith("_") || v === null || v === undefined) return [];
    const s = own(table, k);
    if (s) return subIssue(v, s, `.${k}`, what, k);
    const near = suggest(k, Object.keys(table));
    return [{ path: `.${k}`, message: `unknown ${what} field '${k}'`, hint: near ? `did you mean '${near}'?` : `allowed: ${Object.keys(table).join(", ")}` }];
  });
}

/** tableIssues for an object of which this kind does not read the `unread` sub-fields. */
function readIssues(key: string, v: Dict, table: SubTable, unread: string[], what: string): SubIssue[] {
  const read = Object.fromEntries(Object.entries(table).filter(([k]) => !unread.includes(k)));
  return tableIssues(v, read, what).map((i) => (unread.includes(i.path.slice(1)) ? { ...i, message: `a ${what} does not read '${i.path.slice(1)}'`, hint: `remove it: set {${key}: {${i.path.slice(1)}: null}}` } : i));
}

export const effectIssues = (f: Dict, type: string): SubIssue[] => tableIssues(f, effectTable(type), `${type} effect`);

const isDict = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const SIZE_PART = /^\s*(\d+(\.\d*)?|\.\d+)(px|%)?\s*$/;

/** The issues inside the value of clip field `key`, with paths relative to the field. A field of no interest here, or of a type its field table
 *  already refuses, has none. */
export function valueIssues(key: string, v: unknown): SubIssue[] {
  if (key === "mask" && typeof v === "string") return v ? subIssue(v, OBJECT_FIELDS.mask.shape, "", "mask", "shape") : [];
  if (key === "words" && Array.isArray(v))
    return v.flatMap((w, i) => (isDict(w) ? tableIssues(w, WORD_FIELDS, "caption word") : [{ path: "", message: "a caption word must be an object", hint: "{text, start, end}" }])
      .map((x) => ({ ...x, path: `[${i}]${x.path}` })));
  if ((key === "size" || key === "focus") && Array.isArray(v)) {
    const size = key === "size", ok = (x: unknown) => size
      ? (typeof x === "number" ? x : typeof x === "string" && SIZE_PART.test(x) ? parseFloat(x) : 0) > 0
      : typeof x === "number" && x >= 0 && x <= 1;
    return v.length === 2 && v.every(ok) ? []
      : [{ path: "", message: size ? `size must be [w, h], each > 0 in px or %, got ${JSON.stringify(v)}` : `focus must be [fx, fy], each 0..1, got ${JSON.stringify(v)}` }];
  }
  const table = own(OBJECT_FIELDS, key);
  if (!table || !isDict(v)) return [];
  const shape = v.shape ?? "rect";
  if (key === "motion" && !FREQ_MOTIONS.includes(v.type)) return readIssues(key, v, table, ["freq"], `${v.type} motion`);
  if (key === "mask" && MASKS.includes(shape)) return readIssues(key, v, table, maskUnread(shape), `${shape} mask`);
  const out = tableIssues(v, table, key);
  if (key === "crop" && !out.length)
    for (const [a, b] of [["left", "right"], ["top", "bottom"]])
      if ((v[a] ?? 0) + (v[b] ?? 0) >= 1) out.push({ path: `.${b}`, message: `crop ${a} + ${b} must be < 1: nothing of the picture is left` });
  return out;
}

export type FieldTable = Record<string, [string[], string]>;
export const T = (...t: string[]) => t; // allowed json types: number,string,boolean,object,array,null
type FilterField = { kind: "number"; lo: number; hi: number; def: number } | { kind: "color"; def: string } | { kind: "path" };
const fnum = (lo: number, hi: number, def: number): FilterField => ({ kind: "number", lo, hi, def });
/** One source of truth for the clip filters: each parameter's kind, range and default. Validation, the filter graph and the
 *  FILTERS docs all come from it; no project value reaches an FFmpeg graph except through filterParam. */
export const FILTER_SPECS: Record<string, { doc?: string; fields: Record<string, FilterField> }> = {
  eq: { fields: { brightness: fnum(-1, 1, 0), contrast: fnum(0, 3, 1), saturation: fnum(0, 3, 1), gamma: fnum(0.1, 10, 1) } },
  lut: { doc: "path to a .cube 3D LUT file", fields: { path: { kind: "path" } } },
  blur: { fields: { radius: fnum(0, 500, 5) } },
  sharpen: { fields: { amount: fnum(0, 3, 1) } },
  grayscale: { doc: "no params", fields: {} },
  vignette: { fields: { strength: fnum(0, 1, 0.5) } },
  hflip: { doc: "mirror horizontally", fields: {} },
  vflip: { doc: "mirror vertically", fields: {} },
  chromakey: { fields: { color: { kind: "color", def: "#00ff00" }, similarity: fnum(0.01, 1, 0.1), blend: fnum(0, 1, 0.05) } },
  denoise: { fields: { strength: fnum(1, 10, 4) } },
  stabilize: { doc: "deshake (FFmpeg deshake filter)", fields: {} },
};
export const FILTERS: Record<string, string> = Object.fromEntries(Object.entries(FILTER_SPECS).map(([k, s]) => [k, s.doc ?? Object.entries(s.fields)
  .map(([f, x]) => (x.kind === "number" ? `${f} (${x.lo}..${x.hi}, ${x.def})` : `${f} (${x.kind === "color" ? x.def : "path"})`)).join(", ")]));
export const filterTable = (type: string): Record<string, [string[], string]> => ({
  type: [["string"], "filter name"],
  ...Object.fromEntries(Object.entries(FILTER_SPECS[type].fields).map(([f, x]) => [f, [[x.kind === "number" ? "number" : "string"], FILTERS[type]]])),
});

/** A filter parameter as the only form that enters an FFmpeg graph: a finite number within its range, or a colour as 0xRRGGBB.
 *  `v` null/undefined gives the default. Throws bad_filter. */
export function filterParam(type: string, key: string, v: unknown): number | string {
  const spec = own(FILTER_SPECS, type), x = spec && own(spec.fields, key);
  if (!x || x.kind === "path") throw new EditError(`'${type}.${key}' is not a value parameter`, "bad_filter");
  if (x.kind === "number") {
    const n = Number(v ?? x.def);
    if (!Number.isFinite(n) || n < x.lo || n > x.hi) throw new EditError(`${type}.${key} must be a number ${x.lo}..${x.hi}`, "bad_filter", FILTERS[type]);
    return n;
  }
  let c: number[];
  try { c = parseColor(v ?? x.def).slice(0, 3); } catch { throw new EditError(`${type}.${key} must be a colour (#RRGGBB)`, "bad_filter", FILTERS[type]); }
  if (!c.every((q) => Number.isFinite(q) && q >= 0 && q <= 255)) throw new EditError(`${type}.${key} must be a colour (#RRGGBB)`, "bad_filter", FILTERS[type]);
  return "0x" + c.map((q) => Math.round(q).toString(16).padStart(2, "0")).join("");
}

export const ASSET_KINDS = ["video", "image", "audio", "lottie"];
/** The asset record (filled by import_media). Every field some code path reads is typed here; fps, width, height and the rest reach ffmpeg or its helper, so validate checks them. */
export const ASSET_FIELDS: Record<string, [string[], string]> = {
  path: [["string"], "file path"], kind: [["string"], ASSET_KINDS.join("|")],
  duration: [["number"], "seconds, a number >= 0"], video_duration: [["number"], "seconds the picture lasts when the sound is longer (absent: the file's duration)"], width: [["number"], "px, a positive integer"], height: [["number"], "px, a positive integer"],
  fps: [["number"], "a number > 0 (null: a still or unknown)"], has_audio: [["boolean"], "has an audio stream"], alpha: [["boolean"], "has an alpha channel"],
  stream_group: [["number"], "image file: the HEIC/AVIF stream group (tile grid, alpha pair) its picture is composed from, an integer >= 0 (absent: its first picture stream)"],
  codec: [["string"], "video codec name"], sample_rate: [["number"], "Hz, a positive integer"], channels: [["number"], "audio channels, a positive integer"],
  pix_fmt: [["string"], "pixel format from ffprobe (a video, or an image that carries colour tags); only YUV formats use the source matrix rule; relink older assets to record it"],
  container_start: [["number"], "video file: seconds the container starts at (ffprobe format start_time); `in` counts from it"],
  video_start: [["number"], "video file: seconds from the container start to the first picture, a number >= 0"],
  format: [["string"], "video file: the demuxer's format name (ffprobe format_name)"],
  reorder: [["number"], "video file: frames the decoder holds back before output (has_b_frames), an integer >= 0"],
  key_gap: [["number"], "video file in a format whose seek may land after the target: the longest stretch between keyframes, seconds, a number > 0"],
  color_space: [["string"], "video file (an image file when it carries colour tags): the matrix its picture is read with, as ffprobe names it, one of COLOR_SPACES; 'unknown' or 'reserved' when the file has no tag (then bt2020nc when its primaries are converted from BT.2020, else HD is read as bt709, smaller as the decoder's default); import_media records the file's own tag, a name set by hand replaces it"],
  color_primaries: [["string"], "video file (an image file when it carries colour tags): the primaries the picture is tagged with, as ffprobe names it ('unknown' when untagged); bt2020 is converted to BT.709, and so is unknown under a PQ or HLG transfer (both are defined on BT.2020 primaries)"],
  color_transfer: [["string"], "video file (an image file when it carries colour tags): the transfer curve the picture is tagged with, as ffprobe names it ('unknown' when untagged); smpte2084 (PQ) and arib-std-b67 (HLG) are converted to BT.709"],
  moments: [["array"], "labelled ranges of the media, [{start, end, label, by}] in source seconds (annotate_moment; find_moments searches them)"],
};
const posInt = [(n: number) => Number.isInteger(n) && n > 0, "a positive integer"] as const;
export const ASSET_NUMBERS: Record<string, readonly [(n: number) => boolean, string]> = {
  duration: [(n) => n >= 0, "a number >= 0"], video_duration: [(n) => n > 0, "a number > 0"], fps: [(n) => n > 0, "a number > 0"], width: posInt, height: posInt, sample_rate: posInt, channels: posInt,
  video_start: [(n) => n >= 0, "a number >= 0"], reorder: [(n) => Number.isInteger(n) && n >= 0, "an integer >= 0"], stream_group: [(n) => Number.isInteger(n) && n >= 0, "an integer >= 0"], key_gap: [(n) => n > 0, "a number > 0"],
};

/** What the probe records about a video file for FrameSource (the asset fields above). `key_gap` is present for a format off the SEEK_BEFORE list. */
export interface VideoFacts { container_start: number; video_start: number; format: string; reorder: number; color_space: string; color_primaries: string; color_transfer: string; key_gap?: number; pix_fmt?: string }

/** A model file AgentCut fetches and verifies itself: where it comes from, and the sha256 and byte size the fetched file must have. */
export interface ModelPin { name: string; url: string; sha256: string; bytes: number; licence?: string; ext?: string }
const rembgAsset = (name: string, sha256: string, bytes: number): ModelPin => ({ name, url: `https://github.com/danielgatis/rembg/releases/download/v0.0.0/${name}.onnx`, sha256, bytes });
export const MATTE_PINS: Record<string, ModelPin> = Object.fromEntries([
  rembgAsset("u2netp", "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8", 4574861),
  rembgAsset("u2net", "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491", 175997641),
  rembgAsset("u2net_human_seg", "01eb6a29a5c4d8edb30b56adad9bb3a2a0535338e480724a213e0acfd2d1c73c", 175997641),
  rembgAsset("isnet-general-use", "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a", 178648008),
  rembgAsset("silueta", "75da6c8d2f8096ec743d071951be73b4a8bc7b3e51d9a6625d63644f90ffeedb", 44173029),
  { name: "rvm_mobilenetv3", url: "https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx", sha256: "88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828", bytes: 14975696, licence: "GPL-3.0 (weights; downloaded on request, never bundled)" },
].map((p) => [p.name, p]));
export const MATTE_MODELS = Object.keys(MATTE_PINS);
export const MATTE_MB: Record<string, number> = Object.fromEntries(MATTE_MODELS.map((n) => [n, Math.round(MATTE_PINS[n].bytes / 1e6)]));
export const ORT_ENV = { ORT_DISABLE_TELEMETRY: "1" };
export const sizeText = (mb: number) => `~${mb} MB`;
export const matteSize = (model: string) => sizeText(MATTE_MB[model]);
export const MATTE_SIZES = MATTE_MODELS.map((m) => `${m} ${matteSize(m)}`).join(", ");
/** keyframes.zoom is 1..ZOOM_MAX */
export const ZOOM_MAX = 8;
export const ANIMATABLE = ["x", "y", "scale", "scale_x", "scale_y", "rotation", "opacity", "volume", "blur", "speed", "focus_x", "focus_y", "zoom", "corners"];

/** The loudest linear gain a clip or track takes. */
export const VOLUME_MAX = 4;
export const CLIP_RANGES: Record<string, readonly [(n: number) => boolean, string]> = {
  opacity: [(n) => n >= 0 && n <= 1, "0..1"],
  volume: [(n) => n >= 0 && n <= VOLUME_MAX, `0..${VOLUME_MAX}`],
  fade_in: [(n) => n >= 0, ">= 0"], fade_out: [(n) => n >= 0, ">= 0"],
  scale: [(n) => n > 0, "> 0"],
  radius: [(n) => n >= 0, ">= 0"],
  weight: [(n) => n >= 100 && n <= 900, "100..900"],
};
export const MARGIN = /^-?\d+(?:\.\d+)?(?:%|px)?(?:\s+-?\d+(?:\.\d+)?(?:%|px)?)?$/;
export const KEYFRAME_RANGES: Record<string, readonly [(n: number) => boolean, string]> = { scale: [(n) => n >= 0, ">= 0"], zoom: [(n) => n >= 1 && n <= 8, "1..8"] };
export const keyframeRange = (k: string) => KEYFRAME_RANGES[k] ?? CLIP_RANGES[k];
const ranged = (k: string, doc: string, ...types: string[]): [string[], string] =>
  [types.length ? types : T("number"), `${doc} (${CLIP_RANGES[k][1]}${KEYFRAME_RANGES[k] ? `; keyframe values ${KEYFRAME_RANGES[k][1]}` : ""})`];

export const COMMON_FIELDS: FieldTable = {
  id: [T("string"), "unique id (auto-assigned)"],
  type: [T("string"), CLIP_TYPES.join("|")],
  name: [T("string"), "free label"],
  start: [T("number", "string"), "timeline start seconds (computed on magnetic tracks)"],
  duration: [T("number", "string"), "seconds on the timeline"],
  enabled: [T("boolean"), "false hides/mutes the clip"],
  note: [T("string"), "free-form note, ignored by the renderer"],
  group: [T("object"), "{id, name?, track, parent?}: written by expand_compound on every clip and gap it places (parent = the stamp the expanded compound carried); make_compound from=<id> regroups them (split_clip keeps it, duplicate_clip drops it)"],
  preset: [T("string"), "style preset expanded when the clip is added (see capabilities.presets)"],
  until_end: [T("boolean"), "duration follows the end of the rest of the timeline (e.g. music bed, watermark); an explicit length edit ends it"],
  end_at: [T("string"), "the id of a clip: this one ends where that one starts and follows it (e.g. a music bed handing over to the next section's song); not on a magnetic track, and a clip that follows its length is not on one either; an explicit length edit ends it"],
  attach_to: [T("string"), "connected clip (Final Cut): start = that clip's start + offset, follows it when it moves/retimes"],
  offset: [T("number", "string"), "seconds after the attach_to clip's start (default 0)"],
  match_duration: [T("boolean", "string"), "true with attach_to: duration = target duration - offset - end_offset; or a clip reference (\"<id>\" or \"track#n\"): duration = that clip's duration - end_offset, the start is untouched (works on magnetic tracks) and follows later changes to that clip"],
  end_offset: [T("number", "string"), "with match_duration: stop this many seconds before the target ends (negative holds longer)"],
};
export const VISUAL_FIELDS: FieldTable = {
  x: [T("number", "string"), "centre x in px or '50%'"],
  y: [T("number", "string"), "centre y in px or '50%'"],
  position: [T("string"), POSITIONS.join("|") + " (anchor preset, with margin)"],
  margin: [T("number", "string"), "distance from the edge for position presets (px or %); 'x y' sets the left/right and the top/bottom distance apart"],
  scale: ranged("scale", "uniform scale, 1 = fitted size"),
  scale_x: [T("number"), "extra horizontal scale (negative mirrors)"], scale_y: [T("number"), "extra vertical scale (negative mirrors)"],
  rotation: [T("number"), "degrees clockwise"],
  corners: [T("array"), "corner pin: [[x, y] top-left, top-right, bottom-right, bottom-left] canvas px or %, where the picture's corners go, drawn in perspective (a logo on a sign or screen); keyframes.corners [[t, four points, easing?]] moves them. Replaces x/y/position/margin/scale/rotation. The whole source after crop goes to the corners; size [w, h] gives the surface's own proportions instead, and fit places the picture in it (contain keeps a logo's shape; not blur). video, image, text, shape"],
  opacity: ranged("opacity", "opacity"),
  blend: [T("string"), BLENDS.join("|")],
  motion_blur: [T("boolean"), "blur what the edit moves (keyframes, enter/exit, motion, transitions) as a camera with a 180 degree shutter would; on or off for this clip whatever the video setting (null: follow settings.motion_blur); movement inside footage is left as recorded"],
  keyframes: [T("object"), "{prop: [[t, value, easing?], ...]} t relative to clip start; easing = a name or a custom curve, cubic Bezier [x1,y1,x2,y2]; props: " + ANIMATABLE.join(",")],
  enter: [T("string", "object"), "entrance animation: name or {type, duration, ease: name or Bezier [x1,y1,x2,y2]}: " + ENTER_EXIT.join(",")],
  exit: [T("string", "object"), "exit animation: name or {type, duration, ease: name or Bezier [x1,y1,x2,y2]} (the curve runs backwards in time)"],
  transition: [T("string", "object"), "transition into this clip, name or {type, duration, ease: name or Bezier [x1,y1,x2,y2]} (the two clips' sound crossfades over it when the previous one ends within it; one that plays on past it keeps its sound): on a magnetic track FROM the previous clip; on another track from the clip it starts over (pair.ts): " + TRANSITIONS.join(",")],
  motion: [T("string", "object"), "continuous motion: name or {type, amount, freq (Hz; " + FREQ_MOTIONS.join("|") + ")}: " + MOTIONS.join(",")],
  radius: ranged("radius", "rounded corner radius px"),
  shadow: [T("object", "boolean"), "{color, x, y, blur} drop shadow"],
  border: [T("object"), "{color, width} outline around the layer box"],
  mask: [T("object", "string"), "{shape: " + MASKS.join("|") + ", x, y, width, height (0..1 of layer), feather px, radius px (rect), invert, angle (linear, mirror)}"],
  effects: [T("array"), "list of {type, ...params, start?, duration?}: " + Object.keys(EFFECTS).join(",")],
  pending: [T("object"), "{op: args} vision requests (auto_reframe, track_to, pin_to) waiting for prepare; written by those ops, cleared when prepared"],
};
export const SPEED_MIN = 0.1, SPEED_MAX = 8;
/** A text box's line alignments. */
export const ALIGNS = ["left", "center", "right"] as const;
const SPEED_LENGTH = "update_clip speed scales the duration by old/new speed, so the clip plays the same source, and its keyframes, effect windows and fades scale with it (a duration, keyframes, effects or fades sent in the same edit are kept as sent; a freeze, a speed ramp, until_end, end_at and match_duration keep their length); detached audio at the same speed follows";
export const OVERSHOOT = ["back_out", "elastic_out", "spring_out"];
export const SAMPLE_RATE_MIN = 8000, SAMPLE_RATE_MAX = 192000;
export const MEDIA_FIELDS: FieldTable = {
  asset: [T("string"), "asset id"], src: [T("string"), "file path (auto-imported)"],
  in: [T("number", "string"), "source in-point seconds"],
  speed: [T("number"), `playback speed ${SPEED_MIN}..${SPEED_MAX} (keyframes.speed for ramps on video; not together with speed != 1); ${SPEED_LENGTH}`],
  volume: ranged("volume", "linear gain"), muted: [T("boolean"), "drop audio"],
  fade_in: ranged("fade_in", "audio fade-in s"), fade_out: ranged("fade_out", "audio fade-out s"),
  stem: [T("string"), `${STEMS.join("|")}: play only that part of the sound, separated by AI (Spleeter 2 stems, cached; needs uv; prepare computes it, the two models, 39 MB each, are downloaded only with allow_download; see op separate_audio)`],
  stem_model: [T("string"), `${STEM_SEPARATORS.join("|")}: which model separates the sound for stem (default spleeter). roformer is Mel-Band RoFormer: cleaner when music is clearly heard under or over a voice that matters, but a 913 MB download, several GB of memory and about a minute or more per minute of sound`],
  fit: [T("string"), FITS.join("|") + " (blur = contain over a blurred cover background, CapCut style)"],
  size: [T("array"), "[w, h] box px or % (default canvas)"],
  focus: [T("array"), "[fx, fy] the source point (0..1 of the picture after crop) that cover keeps at the centre of the view, clamped at the picture edges; [0.5, 0.5] = centre (reframe 16:9 -> 9:16); keyframes.focus_x/focus_y pan it (op auto_reframe)"],
  remove_background: [T("boolean", "object"), `true or {model: ${MATTE_MODELS.join("|")}}: AI alpha matte (cached; needs uv; a model is downloaded only by prepare with allow_download: ${MATTE_SIZES}; see op remove_background)`],
  crop: [T("object"), "{left, right, top, bottom} fractions removed"],
  filters: [T("array"), "FFmpeg filters applied at decode: " + Object.keys(FILTERS).join(",")],
  color: [T("object"), "colour grade (decode-time, after filters): {look, exposure, contrast, saturation, vibrance, temperature, tint, lift, gamma, gain, curves, hsl}"],
  loop: [T("boolean"), "loop the source when the clip is longer (only mp4/mov, mkv/webm, flv, avi, gif; any other format, e.g. .ts/.m2ts/.mpg: remux to mp4 or mkv); not together with reverse"],
  reverse: [T("boolean"), "play backwards (video+audio); not together with loop"],
  freeze: [T("boolean"), "hold the frame at 'in' for the whole clip"],
};
export const AUDIO_FX_FIELDS: FieldTable = {
  denoise: [T("boolean", "number"), AUDIO_FX_DOC.denoise], eq: [T("string", "array", "object"), AUDIO_FX_DOC.eq],
  compressor: [T("string", "object"), AUDIO_FX_DOC.compressor], pan: [T("number"), AUDIO_FX_DOC.pan],
  pitch: [T("number"), AUDIO_FX_DOC.pitch], normalize: [T("boolean", "number"), AUDIO_FX_DOC.normalize],
};
export const TEXT_FIELDS: FieldTable = {
  text: [T("string"), "the text; \\n for line breaks; emoji ok"],
  font: [T("string"), "family + style e.g. 'Arial Bold', 'Avenir Next Heavy' or a .ttf/.otf path (see fonts)"],
  font_size: [T("number"), "px (default 6.5% of the short side)"],
  color: [T("string"), "fill colour"],
  gradient: [T("object"), "{colors: [...], angle} gradient text fill"],
  stroke: [T("object"), "{color, width}"],
  glow: [T("object", "string"), "{color, blur} neon glow"],
  background: [T("object", "string"), "box behind text: colour or {color, padding, radius}"],
  align: [T("string"), ALIGNS.join("|")],
  max_width: [T("number", "string"), "wrap width px or % (default 88%, captions 84%; narrower when a centred box would leave the safe area)"],
  line_height: [T("number"), "multiplier (1.15)"],
  reveal: [T("object"), `{unit: grapheme|word, stagger ${REVEAL_LIMITS.stagger[0]}-${REVEAL_LIMITS.stagger[1]} s, duration ${REVEAL_LIMITS.duration[0]}-${REVEAL_LIMITS.duration[1]} s, ease (a name or Bezier [x1,y1,x2,y2]), rise 0-${REVEAL_LIMITS.rise[1]} px}: the letters (or words) come in one after another, each rising 'rise' px into place; a letter with its marks is one unit`],
  uppercase: [T("boolean"), "force upper case in the burned-in text and exported titles; subtitle files and the embedded subtitle stream keep the source case"],
  letter_spacing: [T("number"), "extra px between characters"],
  italic: [T("boolean"), "italic style"],
  weight: ranged("weight", "a number or bold/black", "number", "string"),
};
export const CAPTION_FIELDS: FieldTable = {
  words: [T("array"), "[{text, start, end}] seconds relative to clip start"],
  srt: [T("string"), "path to .srt/.vtt"],
  style: [T("string"), CAPTION_STYLES.join("|")],
  max_words: [T("number"), "words per page (3)"],
  highlight_color: [T("string"), "active word colour"],
  highlight_bg: [T("string"), "pill behind the active word"],
  timed_for: [T("object"), "{asset, cut: [[in, out, start, speed], ...]}: the clips of the asset these words were timed for, each start relative to this captions clip's start; written by add_captions transcribe and add_voiceover captions, never retimed: validate warns when the captions clip moved alone or the clips that play the asset changed"],
};
export const SHAPE_FIELDS: FieldTable = {
  shape: [T("string"), SHAPES.join("|")], size: [T("array"), "[w, h] px or %"], fill: [T("string"), "fill colour"],
  stroke: [T("object"), "{color, width}"], gradient: [T("object"), "{colors, angle} gradient fill"],
};
export const COLOR_FIELDS: FieldTable = {
  color: [T("string"), "solid colour"], gradient: [T("object"), "{colors: [...], angle}"], size: [T("array"), "[w, h]"],
};
/** The boolean clip fields that are on unless set false, and the clip types each is on for (every other is off unless set true). */
export const ON_UNLESS_FALSE: Record<string, readonly string[]> = { enabled: Object.keys(CLIP_PREFIX), loop: ["lottie"] };
/** Whether boolean field `k` of clip `c` is on. */
export const isOn = (c: { type: string; [k: string]: unknown }, k: string) => (own(ON_UNLESS_FALSE, k)?.includes(c.type) ? c[k] !== false : c[k] === true);
export const LOTTIE_FIELDS: FieldTable = {
  asset: [T("string"), "lottie asset id"], src: [T("string"), "path to a Lottie .json"],
  size: [T("array"), "[w, h] box"], speed: [T("number"), `playback speed ${SPEED_MIN}..${SPEED_MAX}; ${SPEED_LENGTH}`], loop: [T("boolean"), "loop (default true)"],
  in: [T("number", "string"), "start offset seconds"],
};
export const COMPOUND_FIELDS: FieldTable = {
  tracks: [T("array"), "nested tracks (same format as timeline tracks, shared assets; clip ids unique project-wide)"],
  in: [T("number", "string"), "seconds into the nested timeline (default 0)"],
  speed: [T("number"), `playback speed ${SPEED_MIN}..${SPEED_MAX} of the nested timeline (at a speed other than 1 nested audio is not mixed and nested captions are not exported as subtitles; validate warns); ${SPEED_LENGTH}`],
  volume: ranged("volume", "gain applied to all nested audio"), muted: [T("boolean"), "drop nested audio"],
  composition: [T("object"), "{name, params, built}: written by add_composition (a motion composition) and kept by update_composition, which rebuilds the nested tracks from it"],
};
export const RAMPS = new Set(["video"]);

/** The field tables fieldsFor composes, by the section the page's form shows each in. */
export const FIELD_SECTIONS = {
  clip: COMMON_FIELDS, layer: VISUAL_FIELDS, media: MEDIA_FIELDS, audio: AUDIO_FX_FIELDS, text: TEXT_FIELDS, captions: CAPTION_FIELDS, shape: SHAPE_FIELDS,
  color: COLOR_FIELDS, lottie: LOTTIE_FIELDS, compound: COMPOUND_FIELDS,
} satisfies Record<FieldSection, FieldTable>;

const FIELDS_OF = new Map<string, Readonly<FieldTable>>();
/** The fields a clip of type t takes (one frozen table per type: validate asks for it per clip). */
export function fieldsFor(t: string): Readonly<FieldTable> {
  let f = FIELDS_OF.get(t);
  if (!f) FIELDS_OF.set(t, f = Object.freeze(composeFields(t)));
  return f;
}

function composeFields(t: string): FieldTable {
  const f: FieldTable = { ...COMMON_FIELDS };
  if (VISUAL_TYPES.has(t)) {
    Object.assign(f, VISUAL_FIELDS);
    if (!RAMPS.has(t)) f.keyframes = [T("object"), "{prop: [[t, value, easing?], ...]} t relative to clip start; props: " + ANIMATABLE.filter((k) => k !== "speed").join(",") + " (speed ramps only on video clips)"];
  }
  if (t === "video" || t === "image" || t === "audio") Object.assign(f, MEDIA_FIELDS);
  if (t === "video" || t === "audio") Object.assign(f, AUDIO_FX_FIELDS);
  if (t === "video") f.smooth_slow_motion = [T("boolean"), "smooth slow motion: a clip played slower than its source gives frames for shows made in-between frames (optical flow) instead of repeats; off by default; prepare computes them; good for camera moves and steady objects, look at hands, fast gestures and spinning things (see op smooth_slow_motion)"];
  if (t === "audio") {
    for (const k of ["fit", "size", "focus", "crop", "filters", "color", "freeze", "remove_background"]) delete f[k];
    f.keyframes = [T("object"), "{volume: [[t, gain]]}"];
  }
  if (t === "image") for (const k of ["in", "speed", "volume", "muted", "fade_in", "fade_out", "stem", "stem_model", "loop", "reverse", "freeze"]) delete f[k];
  if (t === "text" || t === "captions") Object.assign(f, TEXT_FIELDS);
  if (t === "captions") Object.assign(f, CAPTION_FIELDS);
  if (t === "shape") Object.assign(f, SHAPE_FIELDS);
  if (!PINNABLE.has(t)) delete f.corners;
  if (t === "color") Object.assign(f, COLOR_FIELDS);
  if (t === "lottie") Object.assign(f, LOTTIE_FIELDS);
  if (t === "compound") Object.assign(f, COMPOUND_FIELDS);
  return f;
}

/** Track roles: what a track carries, for ducking and mixing. */
export const ROLES = ["dialogue", "voice", "music", "sfx", "titles", "other"] as const;
export type Role = (typeof ROLES)[number];
/** The roles that carry speech: music ducks under them, they are never ducked themselves, and audio_check weighs music against them. */
const SPEECH_ROLES: ReadonlySet<string> = new Set<Role>(["voice", "dialogue"]);
export const isSpeech = (role: unknown) => typeof role === "string" && SPEECH_ROLES.has(role);
export const TRACK_FIELDS: FieldTable = {
  id: [T("string"), "unique track id"], kind: [T("string"), "video|audio (audio tracks are not drawn)"],
  name: [T("string"), "label"],
  magnetic: [T("boolean"), "clips play back-to-back in list order; starts are computed (Final Cut primary storyline)"],
  role: [T("string"), ROLES.join("|") + " (ducking/mixing)"],
  duck: [T("number"), "dB to lower this track while voice/dialogue plays (e.g. -20)"],
  volume: ranged("volume", "track gain"), muted: [T("boolean"), "mute"], hidden: [T("boolean"), "do not draw"],
  locked: [T("boolean"), "no op may change, add or remove its clips (code locked) until update_track sets it false; computed starts and lengths still follow other edits"],
  clips: [T("array"), "clips (later ones draw on top within the track)"],
  ...Object.fromEntries(Object.entries(AUDIO_FX_FIELDS).map(([k, [t, d]]) => [k, [t, `${d} (${(PER_CLIP_KEYS as readonly string[]).includes(k) ? "applied to each clip without its own" : "applied to the track mix"})`]])),
};
export const SETTINGS_FIELDS: FieldTable = {
  width: [T("number"), "canvas width px"], height: [T("number"), "canvas height px"], fps: [T("number"), "frames per second"],
  background: [T("string"), "canvas colour"], duration: [T("number", "null"), "force total duration"],
  loudness: [T("number", "null"), "target LUFS (default -14, null = off)"], motion_blur: [T("boolean"), "blur what the edit moves, as a camera with a 180 degree shutter would (default off; a clip's motion_blur wins)"], loop_playback: [T("boolean"), "the finished video is meant to play on repeat: review checks where it starts over (default off)"], sample_rate: [T("number"), `Hz, an integer ${SAMPLE_RATE_MIN}..${SAMPLE_RATE_MAX} (default 48000)`],
  effects: [T("array"), "whole-frame effects, times relative to the timeline: " + Object.keys(EFFECTS).join(",")],
};

// ------------------------------------------------------------------ suggestions
export function suggest(word: unknown, options: Iterable<string>): string | undefined {
  const w = String(word ?? "").toLowerCase();
  let best: string | undefined, bestScore = 0;
  for (const o of options) {
    const lo = o.toLowerCase(), s = swapped(w, lo) ? 0.9 : Math.max(similarity(w, lo), abbreviation(w, lo) ? 0.6 : 0);
    if (s > bestScore) { bestScore = s; best = o; }
  }
  return bestScore >= 0.55 ? best : undefined;
}
function abbreviation(a: string, b: string) {
  let i = 0;
  for (const ch of b) if (a[i] === ch) i++;
  return a.length >= 3 && i === a.length && a.length < b.length;
}
function swapped(a: string, b: string) {
  if (a.length !== b.length) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i < a.length - 1 && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}
export function refuseUnknown(keys: Iterable<string>, names: readonly string[], where: string, o: { kind?: string; stored?: boolean; list?: string } = {}) {
  const given = new Set(keys), key = [...given].find((k) => !names.includes(k) && !(o.stored && k.startsWith("_")));
  if (key === undefined) return;
  const s = suggest(key, names.filter((n) => !given.has(n)));
  throw new EditError(`unknown ${where} ${o.kind ?? "argument"} '${key}'`, "bad_arg", s ? `did you mean '${s}'?` : o.list ?? `allowed: ${names.join(", ")}`, `.${key}`);
}
export function similarity(a: string, b: string) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const bg = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = bg(a), B = bg(b); let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) || 0);
  const dice = (2 * inter) / Math.max(1, a.length - 1 + b.length - 1);
  return b.startsWith(a) || a.startsWith(b) ? Math.max(dice, 0.7) : dice;
}

// ------------------------------------------------------------------ parsing & colour helpers
export function parseLen(v: unknown, ref: number, dflt?: number): number {
  if (v === undefined || v === null) {
    if (dflt === undefined) throw new EditError("missing length", "bad_length");
    return dflt;
  }
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (s.endsWith("%")) return (parseFloat(s) / 100) * ref;
  const n = parseFloat(s.replace(/px$/, ""));
  if (Number.isFinite(n)) return n;
  throw new EditError(`cannot parse length ${JSON.stringify(v)}`, "bad_length", "use px (120) or percent ('10%')");
}

const NAMED: Record<string, string> = {
  white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", lime: "#00ff00", blue: "#0000ff", yellow: "#ffff00",
  orange: "#ffa500", purple: "#800080", pink: "#ffc0cb", gray: "#808080", grey: "#808080", cyan: "#00ffff", magenta: "#ff00ff",
  navy: "#000080", teal: "#008080", gold: "#ffd700", silver: "#c0c0c0", brown: "#a52a2a", transparent: "#00000000",
};
/** -> [r,g,b,a] 0..255 */
export function parseColor(v: unknown, dflt: [number, number, number, number] = [255, 255, 255, 255]): [number, number, number, number] {
  if (v === undefined || v === null) return dflt;
  if (Array.isArray(v)) return [v[0] | 0, v[1] | 0, v[2] | 0, v.length > 3 ? v[3] | 0 : 255];
  let s = String(v).trim().toLowerCase();
  s = own(NAMED, s) ?? s;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length === 6 || h.length === 8) {
      const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
      return [n(0), n(2), n(4), h.length === 8 ? n(6) : 255];
    }
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(",").map((x, i) => { const t = x.trim(), pc = t.endsWith("%"), n = t && t !== "%" ? Number(pc ? t.slice(0, -1) : t) : NaN; return pc ? (i < 3 ? Math.round(n * 255 / 100) : n / 100) : n; });
    if ((p.length === 3 || p.length === 4) && p.every((x) => Number.isFinite(x))) return [p[0], p[1], p[2], p.length > 3 ? Math.round((p[3] <= 1 ? p[3] * 255 : p[3])) : 255];
  }
  throw new EditError(`unknown colour ${JSON.stringify(v)}`, "bad_color", "use #RRGGBB, #RRGGBBAA, rgba(r,g,b,a) or a basic name like 'white'");
}
export const css = (v: unknown, d?: [number, number, number, number]) => { const [r, g, b, a] = parseColor(v, d); return `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`; };

/** Whether a clip's own surface is completely opaque (no alpha channel, no chromakey, no background matte, opaque fill/fit). Shared by render.ts and api.ts visibility checks. */
export function isOpaqueClip(tl: Timeline, c: Clip): boolean {
  if (isPinned(c)) return false;
  if (c.type === "color") return !c.size && (c.gradient ? (c.gradient.colors || []).every((x: unknown) => parseColor(x)[3] === 255) : parseColor(c.color ?? "black")[3] === 255);
  if (c.type !== "video" && c.type !== "image") return false;
  const keyed = (c.filters || []).some((f: any) => (typeof f === "string" ? f : f?.type) === "chromakey");
  return !tl.assets[c.asset]?.alpha && !keyed && !c._matte && !c.remove_background && ["cover", "fill", "blur"].includes(c.fit ?? "cover");
}

/** Clip-relative windows in which an effect lets layers below show through (strobe drops opacity, blur softens edges). */
export const seeThroughWindows = (c: Clip): [number, number][] => (c.effects || []).map((f: any) => typeof f === "string" ? { type: f } : f)
  .filter((f: any) => f?.type === "strobe" || f?.type === "blur")
  .map((f: any) => { const s = f.start !== undefined ? parseTime(f.start) : 0; return [s, f.duration !== undefined ? s + parseTime(f.duration) : Infinity]; });

// ------------------------------------------------------------------ timeline helpers
export function newTimeline(width = 1920, height = 1080, fps = 30, name = "untitled"): Timeline {
  return {
    version: SCHEMA_VERSION, revision: 0, name,
    settings: { width, height, fps, background: "#000000", duration: null, loudness: -14, sample_rate: 48000 },
    assets: {},
    tracks: DEFAULT_TRACKS.map((t) => ({ ...t, clips: [] })),
    markers: [],
  };
}
/** The tracks a new timeline has; an op that names one of them when it is missing creates it like this. */
export const DEFAULT_TRACKS: readonly { id: string; kind: "video" | "audio"; magnetic?: boolean; role?: string; duck?: number }[] = [
  { id: "main", kind: "video", magnetic: true },
  { id: "overlay", kind: "video" },
  { id: "text", kind: "video", role: "titles" },
  { id: "voice", kind: "audio", role: "voice" },
  { id: "music", kind: "audio", role: "music", duck: -20 },
];

export function* iterClips(tl: Timeline): Generator<[Track, number, number, Clip]> {
  for (let ti = 0; ti < tl.tracks.length; ti++) {
    const tr = tl.tracks[ti];
    for (let ci = 0; ci < (tr.clips || []).length; ci++) yield [tr, ti, ci, tr.clips[ci]];
  }
}

export function* allClips(tracks: Track[]): Generator<Clip> {
  for (const tr of tracks) for (const c of tr.clips || []) { yield c; if (c.type === "compound" && Array.isArray(c.tracks)) yield* allClips(c.tracks); }
}

/** A file a clip names besides its asset: a font file (font), a captions .srt/.vtt (srt), a LUT (a lut filter's path). A relative one is relative to the
 *  project folder (Project.abs), so a project and the files it holds move together (portable.ts writes them so); Project.absolutized makes them absolute. Tolerates an unvalidated timeline. */
/** a font spec that names a file rather than a family */
export const FONT_FILE = /\.(ttf|otf|ttc|woff2?)$/i;

export interface ClipFileRef { kind: "font" | "srt" | "lut"; clip: string; get(): string; set(v: string): void }
export function clipFileRefs(tracks: unknown): ClipFileRef[] {
  const out: ClipFileRef[] = [];
  const walk = (trs: unknown) => {
    for (const tr of Array.isArray(trs) ? trs : []) for (const c of Array.isArray((tr as any)?.clips) ? (tr as any).clips : []) {
      if (!c || typeof c !== "object") continue;
      if (typeof c.font === "string" && FONT_FILE.test(c.font)) out.push({ kind: "font", clip: c.id, get: () => c.font, set: (v) => { c.font = v; } });
      if (typeof c.srt === "string" && c.srt) out.push({ kind: "srt", clip: c.id, get: () => c.srt, set: (v) => { c.srt = v; } });
      for (const f of Array.isArray(c.filters) ? c.filters : []) if (f && typeof f === "object" && f.type === "lut" && typeof f.path === "string" && f.path) out.push({ kind: "lut", clip: c.id, get: () => f.path, set: (v) => { f.path = v; } });
      walk(c.tracks);
    }
  };
  walk(tracks);
  return out;
}


export const subTimeline = (tl: Timeline, c: Clip): Timeline =>
  ({ version: tl.version, revision: tl.revision, name: c.name ?? c.id, settings: { ...tl.settings, duration: null }, assets: tl.assets, tracks: c.tracks ?? [], markers: [] });

export function findClip(tl: Timeline, id: string): [Track, number, Clip] {
  for (const [tr, , ci, c] of iterClips(tl)) if (c.id === id) return [tr, ci, c];
  for (const [, , , c] of iterClips(tl)) if (c.type === "compound" && [...allClips(c.tracks ?? [])].some((x) => x.id === id))
    throw new EditError(`clip '${id}' is inside compound clip '${c.id}'`, "nested", `edit the compound as a whole, or expand_compound id=${c.id} first`);
  const ids = [...iterClips(tl)].map((x) => x[3].id);
  const s = suggest(id, ids);
  throw new EditError(`clip '${id}' not found`, "not_found", s ? `did you mean '${s}'?` : `existing clips: ${ids.slice(0, 30).join(", ") || "(none)"}`);
}

/** Whether audio clip x carries the sound detached from video v (detach_audio, j_cut, l_cut): connected to it and playing the same file. */
export const detachedFrom = (x: Clip, v: Clip) => v.type === "video" && x.type === "audio" && x.attach_to === v.id && x.asset === v.asset;

export function linkedAudio(tl: Timeline, v: Clip): [Track, Clip][] {
  if (v.type !== "video") return [];
  return [...iterClips(tl)].filter(([, , , x]) => detachedFrom(x, v)).map(([tr, , , x]) => [tr, x]);
}

export function soundPeriod(tl: Timeline, c: Clip): number | null {
  const a = tl.assets[c.asset];
  if (!a || (c.type !== "video" && c.type !== "audio")) return null;
  if (c.type === "audio" && ![...allClips(tl.tracks)].some((v) => v.type === "video" && v.id === c.attach_to && v.asset === c.asset)) return null;
  const len = sourceLen(a, "video");
  return len > 0 ? len : null;
}

export function soleAudio(tl: Timeline, v: Clip, op: string): [Track, Clip] | undefined {
  const la = linkedAudio(tl, v);
  if (la.length > 1) throw new EditError(`'${v.id}' has ${la.length} detached audio clips (${la.map(([, x]) => x.id).join(", ")}), and ${op} edits one`, "audio_pieces",
    "edit the pieces by id, or remove_clip all but one; split_clip and duplicate_clip on the video handle every piece");
  return la[0];
}

export function findTrack(tl: Timeline, id: string): Track {
  const t = tl.tracks.find((x) => x.id === id);
  if (t) return t;
  const ids = tl.tracks.map((x) => x.id);
  const s = suggest(id, ids);
  throw new EditError(`track '${id}' not found`, "not_found", `${s ? `did you mean '${s}'? ` : ""}tracks: ${ids.join(", ")}; create one with add_track`);
}

export function newId(tl: Timeline, prefix: string): string {
  const used = new Set<string>([...tl.tracks.map((t) => t.id), ...Object.keys(tl.assets)]);
  for (const c of allClips(tl.tracks)) used.add(c.id);
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** the clip field whose values each enum of the schema lists (color grades and looks: the types with `filters` are the graded ones; a text's
 *  `color` is a plain colour). `presets`, the canvas presets, belongs to no clip. */
const ENUM_FIELDS: Record<string, string[]> = { enter_exit: ["enter", "exit"], transitions: ["transition"], motions: ["motion"], easings: ["keyframes"], fit: ["fit"], blend: ["blend"], stem: ["stem"], position: ["position"], caption_styles: ["style"], shapes: ["shape"], masks: ["mask"], effects: ["effects"], filters: ["filters"], color_grade: ["filters"], looks: ["filters"] };

/** The timeline format: all of it, or what one clip type needs (its own fields, the common ones, the units and the enums its fields use). */
export function schemaDoc(type?: string) {
  const f = (d: FieldTable) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v[1]]));
  if (type !== undefined && !CLIP_TYPES.includes(type)) {
    const s = suggest(type, CLIP_TYPES);
    throw new EditError(`unknown clip type '${type}'`, "bad_type", `${s ? `did you mean '${s}'? ` : ""}clip types: ${CLIP_TYPES.join(", ")}`);
  }
  const all = {
    timeline: {
      version: SCHEMA_VERSION, revision: "integer, +1 on every save (optimistic concurrency: a write based on a stale revision fails with code conflict)",
      settings: f(SETTINGS_FIELDS),
      assets: "{asset_id: {path, kind: video|image|audio|lottie, duration, video_duration (only when the sound outlasts the picture), width, height, fps, has_audio, alpha; a video also container_start, video_start, format, reorder, color_space (the matrix its picture is read with: a name from COLOR_SPACES, or unknown or reserved), color_primaries and color_transfer (as the file tags them, or unknown), key_gap (only for a format whose seek may land after the target); an image that carries colour tags also pix_fmt, color_space, color_primaries and color_transfer, converted and warned about as a video's}} - filled by import_media; a video asset without them fails validation until relink_asset probes it again",
      tracks: "list; index 0 is drawn FIRST (bottom), later tracks on top",
      markers: "[{t, label}]",
    },
    track: f(TRACK_FIELDS),
    clip_types: Object.fromEntries(CLIP_TYPES.map((t) => [t, f(Object.fromEntries(Object.entries(fieldsFor(t)).filter(([k]) => !(k in COMMON_FIELDS))))])),
    common_clip_fields: f(COMMON_FIELDS),
    units: { time: "seconds (2.5, '2.5s', '1500ms', '00:02.5')", length: "px or '10%' of canvas", color: "#RRGGBB / #RRGGBBAA / rgba() / basic names" },
    enums: { enter_exit: ENTER_EXIT, transitions: TRANSITIONS, motions: MOTIONS, easings: EASINGS, fit: FITS, blend: BLENDS, stem: STEMS, stem_model: STEM_SEPARATORS, position: POSITIONS, caption_styles: CAPTION_STYLES, shapes: SHAPES, masks: MASKS, effects: EFFECTS, filters: FILTERS, color_grade: f(GRADE_FIELDS), looks: Object.keys(LOOKS), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, [w, h]]) => [k, `${w}x${h}`])) },
  };
  if (type === undefined) return all;
  const has = fieldsFor(type);
  return {
    clip_types: { [type]: all.clip_types[type] }, common_clip_fields: all.common_clip_fields, units: all.units,
    enums: Object.fromEntries(Object.entries(all.enums).filter(([k]) => ENUM_FIELDS[k]?.some((field) => field in has))),
  };
}

export const isProtoKey = (k: string) => k === "__proto__" || k === "constructor" || k === "prototype";
export function plainKey(k: string) {
  if (isProtoKey(k)) throw new EditError(`field name '${k}' is not allowed`, "bad_key", "use a different field name");
  return k;
}
export function refuseProtoKeys(v: unknown): void {
  if (!v || typeof v !== "object") return;
  if (Array.isArray(v)) { for (const x of v) refuseProtoKeys(x); return; }
  for (const [k, x] of Object.entries(v)) { plainKey(k); refuseProtoKeys(x); }
}
export function deepMerge(dst: Dict, patch: Dict): Dict {
  for (const [k, v] of Object.entries(patch)) {
    plainKey(k);
    if (v === null) delete dst[k];
    else if (v && typeof v === "object" && !Array.isArray(v) && dst[k] && typeof dst[k] === "object" && !Array.isArray(dst[k]) && k !== "keyframes") deepMerge(dst[k], v);
    else dst[k] = structuredClone(v);
  }
  return dst;
}
export function setDotted(obj: Dict, key: string, value: unknown) {
  const parts = key.split(".").map(plainKey);
  let o = obj;
  for (const p of parts.slice(0, -1)) o = o[p] ??= {};
  if (value === null) delete o[parts.at(-1)!];
  else o[parts.at(-1)!] = value;
}
export const clone = <X>(x: X): X => structuredClone(x);
