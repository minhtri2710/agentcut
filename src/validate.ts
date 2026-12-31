// Timeline validation: asset facts, field/range/colour checks, speed-ramp overshoot, loop rules, attachments, and compound recursion.
import { SMOOTH_IDLE, SMOOTH_REFUSALS, smoothIdle, smoothRefusal } from "./smooth.ts";
import { parseKfs, speedIntegral } from "./anim.ts";
import { audioFxIssues } from "./audiofx.ts";
import { COLOR_SPACES, colourIssue, GRADE_FIELDS, gradeIssues, LOOKS, NO_MATRIX } from "./color.ts";
import { type Easing, easeRange, EASING_SPELLING, easingIssue } from "./ease.ts";
import { type ClipRef, clipDur, clipStart, computedDuration, lengthTarget, PAIR, playedCut, refOf, REF_FIELDS, sameCut } from "./layout.ts";
import { playsFrom } from "./pair.ts";
import { own } from "./own.ts";
import { isPinned, pinIssues } from "./pin.ts";
import { type Dict, EditError, parseTime } from "./parse.ts";
import { timeValue } from "./time-parse.ts";
import {
  allClips, ANIMATABLE, ASSET_FIELDS, ASSET_KINDS, ASSET_NUMBERS, BLENDS, CAPTION_STYLES, type Clip, CLIP_RANGES, CLIP_TYPES,
  EFFECTS, effectIssues, ENTER_EXIT, KEYFRAME_KEYS, fieldsFor, type FieldTable, FILTER_SPECS, filterParam, FILTERS, filterTable, FITS,
  type Issue, keyframeRange, linkedAudio, MARGIN, MATTE_MODELS, MEDIA_TYPES, MOTIONS, OVERSHOOT, PLAYS, POSITIONS, RAMPS,
  SAMPLE_RATE_MAX, SAMPLE_RATE_MIN, SETTINGS_FIELDS, SHAPES, sourceLen, SPEED_MAX, SPEED_MIN, STEM_SEPARATORS, STEMS, subTimeline, suggest, T,
  TEXTY, type Timeline, TRACK_FIELDS, TRANSITIONS, valueIssues, VISUAL_TYPES, VOLUME_MAX, ZOOM_MAX,
} from "./schema.ts";

/** per clip-reference field: [message for a missing target, its hint, message for the clip itself, its hint] */
const REF_TEXT: Record<ClipRef, [string, string, string, string]> = {
  attach_to: ["attached to missing clip", "attach to an existing clip id, or remove attach_to", "a clip cannot attach to itself", "attach to another clip, or remove attach_to"],
  match_duration: ["follows missing clip", "name an existing clip id, or remove match_duration", "a clip cannot follow its own duration", "name another clip"],
  end_at: ["ends at missing clip", "name an existing clip id, or remove end_at", "a clip cannot end where it starts", "name another clip"],
};

const SEEK_BEFORE_FORMATS = new Set(["mov", "matroska", "flv", "avi", "gif"]);
export const seeksBefore = (format: string) => format.split(",").some((f) => SEEK_BEFORE_FORMATS.has(f));
export const NO_LENGTH_HINT = "relink_asset the file to probe it again; if its length stays 0 the file holds no frames, so export it again from its source; or set loop false";

const loopRefusal = (c: Clip, aid: string, a: Dict): { message: string; hint: string } | null => {
  if (c.type !== "video" || a.kind !== "video") return null;
  if (typeof a.format === "string" && !seeksBefore(a.format))
    return { message: `loop is not available on '${aid}' (${a.format}): a seek in that format can land after the frame asked for, so a looped pass would show the wrong frames`, hint: "remux the file to mp4 or mkv (ffmpeg -i <file> -c copy <file>.mp4), relink_asset the new file, or set loop false" };
  if (!c.freeze && !(sourceLen(a, "video") > 0))
    return { message: `loop is not available on '${aid}': its probe record has no picture length, so there is no point where a pass ends`, hint: NO_LENGTH_HINT };
  return null;
};
export const canLoop = (assets: Dict, ...clips: Clip[]) => clips.every((c) => !c.reverse && !(own(assets, c.asset) && loopRefusal(c, c.asset, assets[c.asset])));

/** the probe facts every video asset carries (key_gap too, when its format does not seek before) */
export const PROBE_FACTS = ["container_start", "video_start", "format", "reorder", "color_space", "color_primaries", "color_transfer"] as const;
export function missingFacts(a: Dict): string[] {
  const miss: string[] = PROBE_FACTS.filter((k) => a[k] === undefined || a[k] === null);
  if (typeof a.format === "string" && !seeksBefore(a.format) && (a.key_gap === undefined || a.key_gap === null)) miss.push("key_gap");
  return miss;
}

export function colourWarnings(tl: Timeline): string[] {
  // shortcut: warns for every asset a clip uses, also audio-only, disabled, hidden or outside the section; filter by the drawn clips if it proves noisy
  return [...new Set([...allClips(tl.tracks)].map((c) => c.asset))].flatMap((id) => colourIssue(id, tl.assets[id])?.message ?? []);
}

const rangeValue = (k: string, v: unknown) => typeof v === "number" ? v : k === "weight" && typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined;
function rangeIssues(obj: Dict, path: string, issues: Issue[], keys = Object.keys(CLIP_RANGES)) {
  for (const k of keys) {
    const n = rangeValue(k, obj[k]);
    if (n !== undefined && !(Number.isFinite(n) && CLIP_RANGES[k][0](n)))
      issues.push({ level: "error", path: `${path}.${k}`, message: `${k} must be ${CLIP_RANGES[k][1]}, got ${JSON.stringify(obj[k])}` });
  }
}

const jtype = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
import { parseColor, revealIssues } from "./schema.ts";

function colorIssue(v: unknown, path: string, issues: Issue[]) {
  try { parseColor(v); }
  catch (e) {
    if (!(e instanceof EditError)) throw e;
    issues.push({ level: "error", path, message: e.message, hint: e.hint });
  }
}

function clipColorIssues(c: Clip, path: string, issues: Issue[]) {
  const fields = fieldsFor(c.type);
  for (const key of ["color", "fill", "highlight_color", "highlight_bg"]) {
    if (fields[key]?.[0].includes("string")) colorIssue(c[key], `${path}.${key}`, issues);
  }
  for (const key of ["glow", "background"]) if (fields[key] && typeof c[key] === "string") colorIssue(c[key], `${path}.${key}`, issues);
}

/** The sub-fields of the clip's object and list values (schema.ts OBJECT_FIELDS). */
function clipValueIssues(c: Clip, path: string, issues: Issue[]) {
  const fields = fieldsFor(c.type);
  for (const [k, v] of Object.entries(c)) if (own(fields, k)) for (const i of valueIssues(k, v)) issues.push({ level: "error", ...i, path: `${path}.${k}${i.path}` });
}

function checkFields(obj: Dict, fields: FieldTable, path: string, issues: Issue[], what: string) {
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("_")) continue;
    const spec = own(fields, k);
    if (!spec) {
      const s = suggest(k, Object.keys(fields));
      issues.push({ level: "error", path: `${path}.${k}`, message: `unknown ${what} field '${k}'`, hint: s ? `did you mean '${s}'?` : `allowed: ${Object.keys(fields).join(", ")}` });
      continue;
    }
    const t = jtype(v);
    if (v !== null && !spec[0].includes(t)) issues.push({ level: "error", path: `${path}.${k}`, message: `'${k}' is ${t}, expected ${spec[0].join("/")}`, ...(spec[0].join() === "boolean" ? { hint: "true or false, unquoted" } : {}) });
  }
}

function groupIssues(g: any, path: string): { path: string; message: string; hint: string }[] {
  const hint = "group: {id, name?, track, parent?}";
  if (!g || typeof g !== "object" || Array.isArray(g)) return [{ path, message: "group must be an object", hint }];
  const out = (["id", "track"] as const).filter((k) => typeof g[k] !== "string" || !g[k])
    .map((k) => ({ path: `${path}.${k}`, message: `group needs a ${k} (${k === "id" ? "the expanded compound's id" : "the track it was expanded onto"})`, hint }));
  if (g.name !== undefined && typeof g.name !== "string") out.push({ path: `${path}.name`, message: "group name must be a string", hint });
  if (g.parent !== undefined) out.push(...groupIssues(g.parent, `${path}.parent`));
  return out;
}

function checkName(v: unknown, opts: readonly string[], path: string, issues: Issue[], what: string) {
  const name = v && typeof v === "object" ? (v as Dict).type : v;
  if (v && typeof v === "object" && (typeof name !== "string" || !name)) { issues.push({ level: "error", path: `${path}.type`, message: `${what} needs a 'type'`, hint: `options: ${opts.join(", ")}` }); return; }
  if (name === undefined || name === null || name === false || name === "none" || name === "") return;
  if (!opts.includes(name as string)) {
    const s = suggest(name, opts);
    issues.push({ level: "error", path, message: `unknown ${what} '${name}'`, hint: s ? `did you mean '${s}'?` : `options: ${opts.join(", ")}` });
  }
}

interface ValidateOpts { exists?: (p: string) => boolean; fontCheck?: (font: string | undefined, text: string) => { error?: string; hint?: string; fallback?: string; uncovered?: string } }

export function validate(tl: Timeline, o: ValidateOpts = {}): Issue[] {
  const issues: Issue[] = [];
  if (!tl || typeof tl !== "object") return [{ level: "error", path: "$", message: "timeline must be a JSON object" }];
  for (const k of Object.keys(tl)) if (!["version", "revision", "name", "settings", "assets", "tracks", "markers", "meta"].includes(k))
    issues.push({ level: "warning", path: `$.${k}`, message: `unknown top-level key '${k}' (ignored)` });
  const st = tl.settings || {};
  checkFields(st, SETTINGS_FIELDS, "$.settings", issues, "settings");
  colorIssue(st.background, "$.settings.background", issues);
  if (st.effects != null && !Array.isArray(st.effects)) issues.push({ level: "error", path: "$.settings.effects", message: "effects must be a list", hint: `effects: ${Object.keys(EFFECTS).join(", ")}` });
  else (st.effects || []).forEach((f: any, fi: number) => {
    const ft = typeof f === "string" ? f : f?.type;
    if (!own(EFFECTS, ft)) issues.push({ level: "error", path: `$.settings.effects[${fi}]`, message: `unknown effect '${ft}'`, hint: `effects: ${Object.keys(EFFECTS).join(", ")}` });
    else if (f && typeof f === "object") for (const i of effectIssues(f, ft)) issues.push({ level: "error", ...i, path: `$.settings.effects[${fi}]${i.path}` });
  });
  for (const k of ["width", "height"]) {
    const v = st[k];
    if (!Number.isInteger(v) || v < 16 || v > 8192) issues.push({ level: "error", path: `$.settings.${k}`, message: `${k} must be an integer 16..8192` });
    else if (v % 2) issues.push({ level: "warning", path: `$.settings.${k}`, message: `${k} is odd; it is rounded to even on export` });
  }
  if (typeof st.fps !== "number" || st.fps < 1 || st.fps > 120) issues.push({ level: "error", path: "$.settings.fps", message: "fps must be 1..120" });
  if (typeof st.sample_rate === "number" && !(Number.isInteger(st.sample_rate) && st.sample_rate >= SAMPLE_RATE_MIN && st.sample_rate <= SAMPLE_RATE_MAX))
    issues.push({ level: "error", path: "$.settings.sample_rate", message: `sample_rate must be an integer ${SAMPLE_RATE_MIN}..${SAMPLE_RATE_MAX} Hz`, hint: "48000 (default) or 44100" });
  const assets = tl.assets || {};
  const colour: Issue[] = [];
  for (const [aid, a] of Object.entries(assets)) {
    const ap = `$.assets.${aid}`;
    if (!a || typeof a !== "object" || Array.isArray(a)) { issues.push({ level: "error", path: ap, message: "asset must be an object" }); continue; }
    checkFields(a, ASSET_FIELDS, ap, issues, "asset");
    if (typeof a.color_space === "string" && !COLOR_SPACES.includes(a.color_space) && !NO_MATRIX.includes(a.color_space))
      issues.push({ level: "error", path: `${ap}.color_space`, message: `color_space must be one of ${[...NO_MATRIX, ...COLOR_SPACES].join(", ")}`, hint: `relink_asset id=${aid} path=${a.path} records the file's own tag` });
    const left = colourIssue(aid, a);
    if (left) colour.push({ level: "warning", path: `${ap}.${left.field}`, message: left.message, hint: left.hint });
    if (typeof a.path !== "string" || !a.path) issues.push({ level: "error", path: `${ap}.path`, message: "asset needs a path" });
    if (!ASSET_KINDS.includes(a.kind)) issues.push({ level: "error", path: `${ap}.kind`, message: `asset kind must be one of ${ASSET_KINDS.join(", ")}` });
    for (const [k, [ok, what]] of Object.entries(ASSET_NUMBERS))
      if (typeof a[k] === "number" && !(Number.isFinite(a[k]) && ok(a[k]))) issues.push({ level: "error", path: `${ap}.${k}`, message: `${k} must be ${what}` });
    if (o.exists && typeof a.path === "string" && a.path && !o.exists(a.path)) issues.push({ level: "error", path: `${ap}.path`, message: `file not found: ${a.path}`, hint: `restore the file, or relink_asset id=${aid} path=<new path>` });
    if (Array.isArray(a.moments)) a.moments.forEach((m: any, k: number) => {
      const ok = m && typeof m === "object" && typeof m.label === "string" && m.label.trim() && m.label.length <= 200 && typeof m.by === "string" && Number.isFinite(m.start) && Number.isFinite(m.end) && m.start >= 0 && (m.end > m.start || (a.kind === "image" && m.end === m.start))
        && Object.keys(m).every((x) => ["start", "end", "label", "by"].includes(x));
      if (!ok) issues.push({ level: "error", path: `${ap}.moments[${k}]`, message: "a moment label is {start, end, label, by}: source seconds 0 <= start < end, a label of 1-200 characters and its author", hint: `remove_moment asset=${aid} start=${m?.start}, then annotate_moment again` });
    });
    const miss = a.kind === "video" ? missingFacts(a) : [];
    if (miss.length) issues.push({ level: "error", path: ap, message: `video asset '${aid}' has no ${miss.join(", ")}: the frame a clip shows depends on them`, hint: `relink_asset id=${aid} path=${a.path} probes the file again and records them` });
  }
  if (!Array.isArray(tl.tracks)) return [...issues, { level: "error", path: "$.tracks", message: "tracks must be a list" }];
  validateTracks(tl, o, issues, new Map(), "$", ROOT);
  if (!tl.tracks.some((t) => t.clips?.length)) issues.push({ level: "warning", path: "$.tracks", message: "timeline is empty" });
  return [...issues, ...colour];
}

export function fontSample(c: Clip): string | null {
  if (c.type !== "text" && c.type !== "captions") return null;
  const s = String(c.text ?? (c.words || []).map((w: any) => w.text ?? "").join(" "));
  return c.uppercase ? s.toUpperCase() : s;
}
export const isRetimed = (c: Clip) => Math.abs((Number(c.speed ?? 1) || 1) - 1) > 1e-6;
export const hasSound = (c: Clip, assets: Timeline["assets"]) => (c.type === "audio" || c.type === "video") && !c.muted && !c.freeze
  && !!own(assets, c.asset) && !!(assets[c.asset].has_audio || assets[c.asset].kind === "audio");
export const visibleSpan = (s: number, e: number, w0: number, w1: number): [number, number] | null => {
  const a = Math.max(s, w0), b = Math.min(e, w1);
  return b - a < 1e-3 ? null : [a, b];
};

interface Flow { gain: number; captions: boolean; w0: number; w1: number; sink?: { audio: boolean; captions: boolean } }
const ROOT: Flow = { gain: 1, captions: true, w0: 0, w1: Infinity };
const DEAD: Flow = { gain: 0, captions: false, w0: 0, w1: 0 };

/** picture properties with a limit: only a custom curve is held to it (a named one that overshoots them draws as it always has) */
const CUSTOM_LIMITS: Record<string, readonly [number, number]> = { opacity: [0, 1], scale: [0, Infinity], focus_x: [0, 1], focus_y: [0, 1], blur: [0, Infinity], zoom: [1, ZOOM_MAX] };

/** an easing that passes its keys may not take `what` outside [lo, hi]; `names`: the named curves held to it besides every custom one */
function overshootIssues(kfs: any[], path: string, issues: Issue[], what: string, lo: number, hi: number, names: readonly string[] = OVERSHOOT) {
  const pts = parseKfs([...kfs]);
  for (let i = 1; i < pts.length; i++) {
    const [t0, v0] = pts[i - 1], [t1, v1, e] = pts[i];
    const custom = Array.isArray(e);
    if (!(custom || names.includes(e as string)) || t1 - t0 <= 1e-9) continue;
    const out = easeRange(e as Easing).map((m) => v0 + (v1 - v0) * m).find((x) => !(x >= lo - 1e-9 && x <= hi + 1e-9));
    if (out !== undefined) issues.push({ level: "error", path, message: `easing ${custom ? `[${e}]` : `'${e}'`} between t=${t0} and t=${t1} takes the ${what} to ${+out.toFixed(3)}, ${hi === Infinity ? `below ${lo}` : `outside ${lo}..${hi}`}`,
      hint: `${custom ? "keep y1 and y2 within 0..1" : "use ease_out or ease_in_out"}, or keep the keyframe values away from the limits` });
  }
}

export function pastEnd(issues: Issue[], p: string, aid: string, len: number, need: number, ends: string, loopable = false) {
  if (need > len + 0.05) issues.push({ level: "warning", path: `${p}.duration`, message: `clip needs ${need.toFixed(2)}s of source but '${aid}' is ${len.toFixed(2)}s; ${ends}`, hint: loopable ? "shorten duration, lower 'in', or set loop: true" : "shorten duration or lower 'in'" });
}

function validateTracks(tl: Timeline, o: ValidateOpts, issues: Issue[], clipIds: Map<string, string>, root: string, flow: Flow) {
  const assets = tl.assets || {};
  const ids = new Map<string, string>();
  const first = new Map<string, Clip>(); // the first clip with each id, as a search in track order finds it
  for (const tr of tl.tracks) for (const x of tr?.clips ?? []) if (x && typeof x === "object" && !first.has(x.id)) first.set(x.id, x);
  const byId = (id: string) => first.get(id);
  const dup = (id: string) => ids.get(id) ?? clipIds.get(id);
  tl.tracks.forEach((tr, ti) => {
    const tp = `${root}.tracks[${ti}]`;
    if (!tr || typeof tr !== "object" || !Array.isArray(tr.clips ?? [])) { issues.push({ level: "error", path: tp, message: "track must be an object with a clips list" }); return; }
    checkFields(tr, TRACK_FIELDS, tp, issues, "track");
    rangeIssues(tr, tp, issues, ["volume"]);
    for (const x of audioFxIssues(tr, tp)) issues.push({ level: "error", ...x });
    if (!tr.id) issues.push({ level: "error", path: `${tp}.id`, message: "track needs an id" });
    else if (dup(tr.id)) issues.push({ level: "error", path: `${tp}.id`, message: `duplicate id '${tr.id}'` });
    ids.set(tr.id, tp);
    const kind = tr.kind || "video", tf = { gain: tr.muted ? 0 : flow.gain * Number(tr.volume ?? 1), captions: flow.captions && !tr.hidden };
    let prevEnd: number | null = null;
    (tr.clips || []).forEach((c, ci) => {
      let p = `${tp}.clips[${ci}]`;
      if (!c || typeof c !== "object") { issues.push({ level: "error", path: p, message: "clip must be an object" }); return; }
      if (!CLIP_TYPES.includes(c.type)) {
        const s = suggest(c.type, CLIP_TYPES);
        issues.push({ level: "error", path: `${p}.type`, message: `unknown clip type ${JSON.stringify(c.type)}`, hint: s ? `did you mean '${s}'?` : `types: ${CLIP_TYPES.join(", ")}` });
        return;
      }
      p = `${p}<${c.id ?? "?"}>`;
      checkFields(c, fieldsFor(c.type), p, issues, c.type);
      clipColorIssues(c, p, issues);
      clipValueIssues(c, p, issues);
      rangeIssues(c, p, issues);
      for (const k of ["x", "y"]) if (typeof c[k] === "string" && !/^\s*-?(\d+(\.\d*)?|\.\d+)(px|%)?\s*$/.test(c[k]))
        issues.push({ level: "error", path: `${p}.${k}`, message: `${k} ${JSON.stringify(c[k])} is not a length`, hint: "use px (540) or percent ('50%')" });
      if (typeof c.speed === "number" && !(Number.isFinite(c.speed) && c.speed >= SPEED_MIN && c.speed <= SPEED_MAX)) issues.push({ level: "error", path: `${p}.speed`, message: `speed must be ${SPEED_MIN}..${SPEED_MAX}` });
      if (c.group && typeof c.group === "object") for (const x of groupIssues(c.group, `${p}.group`)) issues.push({ level: "error", ...x });
      if (c.type === "video" || c.type === "audio") for (const x of audioFxIssues(c, p)) issues.push({ level: "error", ...x });
      if (!c.id) issues.push({ level: "error", path: `${p}.id`, message: "clip needs an id" });
      else if (dup(c.id)) issues.push({ level: "error", path: `${p}.id`, message: `duplicate id '${c.id}' (also ${dup(c.id)})`, hint: "clip ids must be unique across the project, including inside compound clips" });
      clipIds.set(c.id, p);
      if (kind === "audio" && !["audio", "video", "gap"].includes(c.type)) issues.push({ level: "warning", path: p, message: `${c.type} clip on audio track '${tr.id}' will not be drawn` });
      let start = 0, dur = 0;
      try {
        dur = clipDur(c); start = clipStart(c);
        if (dur <= 0) issues.push({ level: "error", path: `${p}.duration`, message: "duration must be > 0" });
        else if (VISUAL_TYPES.has(c.type) && dur < 1 / Number(tl.settings.fps) - 1e-6) issues.push({ level: "warning", path: `${p}.duration`, message: `shorter than one frame (1/fps s): it may appear on no frame` });
        if (start < 0) issues.push({ level: "error", path: `${p}.start`, message: "start must be >= 0" });
      } catch (e: any) { issues.push({ level: "error", path: p, message: e.message, hint: e.hint }); return; }
      const vis = c.enabled === false ? null : visibleSpan(start, start + dur, flow.w0, flow.w1);
      if (vis && flow.sink) {
        if (c.type === "captions") { if (tf.captions) flow.sink.captions = true; }
        else if (hasSound(c, assets) && Number(c.volume ?? 1) * tf.gain > 0) flow.sink.audio = true;
      }
      if (MEDIA_TYPES.has(c.type)) {
        if ((c.type === "video" || c.type === "audio") && c.reverse && c.loop) issues.push({ level: "error", path: `${p}.loop`, message: "reverse and loop cannot both be set on one clip", hint: "set only one of them (loop false or reverse false)" });
        const aid = c.asset;
        if (!aid) issues.push({ level: "error", path: `${p}.asset`, message: "media clip needs 'asset' (or 'src' when adding)" });
        else if (!own(assets, aid)) {
          const s = suggest(aid, Object.keys(assets));
          issues.push({ level: "error", path: `${p}.asset`, message: `asset '${aid}' not in project`, hint: s ? `did you mean '${s}'?` : "import it first (import_media) or add with 'src'" });
        } else {
          const a = assets[aid];
          const refusal = c.loop ? loopRefusal(c, aid, a) : null;
          if (refusal) issues.push({ level: "error", path: `${p}.loop`, ...refusal });
          if ((c.type === "video" || c.type === "audio") && typeof a.duration === "number" && a.duration > 0 && !c.loop && !(c.keyframes?.speed)) {
            const inn = parseTime(c.in ?? 0), left = a.duration - inn;
            pastEnd(issues, p, aid, sourceLen(a, c.type), inn + (c.freeze ? 0 : dur * Number(c.speed ?? 1)), c.type !== "audio" ? "the last frame is held" : left <= 0 ? "the clip is silent ('in' is at or past the end of the source)" : `the sound ends at ${(left / Number(c.speed ?? 1)).toFixed(2)}s into the clip and is silent after that`, canLoop(assets, c));
          }
          if (c.type === "audio" && a.kind === "video" && !a.has_audio) issues.push({ level: "warning", path: `${p}.asset`, message: `asset '${aid}' has no audio track: the clip is silent`, hint: "point the clip at a file with sound (relink_asset, or update_clip asset=<id>), or remove it" });
          if (c.type === "video" && a.kind === "image") issues.push({ level: "warning", path: `${p}.type`, message: "asset is an image; use type 'image'" });
          if (ASSET_KINDS.includes(a.kind) && !PLAYS[c.type].includes(a.kind)) issues.push({ level: "error", path: `${p}.asset`, message: `asset '${aid}' is kind ${a.kind}, which ${c.type} clips cannot play`, hint: `remove the clip and add it again without type (add_clip asset='${aid}' infers type '${a.kind}'${c.type === "image" && a.kind === "video" ? "; freeze: true holds the frame at 'in'" : ""}), or point it at an asset of kind ${PLAYS[c.type].join(" or ")} (update_clip set={asset:'<id>'})` });
          if (c.reverse && dur * Number(c.speed ?? 1) > 60) issues.push({ level: "warning", path: `${p}.reverse`, message: "reversing more than 60 s of video uses a lot of memory" });
        }
      }
      if (c.type === "text" && !String(c.text ?? "").trim()) issues.push({ level: "error", path: `${p}.text`, message: "text clip has empty text" });
      if (c.type === "captions" && !(c.words?.length || c.srt)) issues.push({ level: "error", path: p, message: "captions need 'words' or 'srt'" });
      if (c.type === "captions" && c.srt && o.exists && !o.exists(c.srt)) issues.push({ level: "error", path: `${p}.srt`, message: `file not found: ${c.srt}` });
      if (c.type === "captions" && root === "$" && c.timed_for && typeof c.timed_for === "object") {
        let now: number[][] | undefined;
        try { now = playedCut(tl, String(c.timed_for.asset)).cut.map(([i, o, s, sp]) => [i, o, s - start, sp]); } catch { /* reported on its own */ }
        if (now && !sameCut(c.timed_for.cut, now)) issues.push({ level: "warning", path: `${p}.timed_for`, message: `these captions were timed for '${c.timed_for.asset}' as it played relative to them, and the captions clip moved or the clips that play it changed: the words no longer match the sound`, hint: `move ${c.id} back, or remove it and run add_captions transcribe='${c.timed_for.asset}' again (hand-corrected words are lost)` });
      }
      for (const [key, opts, what] of [["enter", ENTER_EXIT, "animation"], ["exit", ENTER_EXIT, "animation"], ["transition", TRANSITIONS, "transition"], ["motion", MOTIONS, "motion"]] as const)
        if (key in c) checkName(c[key], opts, `${p}.${key}`, issues, what);
      if (c.transition && tr.magnetic && ci === 0) issues.push({ level: "warning", path: `${p}.transition`, message: "first clip on a track has no previous clip; use 'enter' instead" });
      for (const [key, opts] of [["fit", FITS], ["blend", BLENDS], ["position", POSITIONS], ["style", CAPTION_STYLES], ["shape", SHAPES]] as const)
        if (key in c && c[key] != null && !(opts as readonly string[]).includes(c[key])) {
          const s = suggest(c[key], opts);
          issues.push({ level: "error", path: `${p}.${key}`, message: `invalid ${key} '${c[key]}'`, hint: s ? `did you mean '${s}'?` : `options: ${opts.join(", ")}` });
        }
      if (typeof c.margin === "string" && !MARGIN.test(c.margin.trim())) issues.push({ level: "error", path: `${p}.margin`, message: `invalid margin ${JSON.stringify(c.margin)}`, hint: "one length ('8%', '40px', 40) or 'x y' (left/right, then top/bottom)" });
      if (c.reveal !== undefined && c.reveal !== null) {
        if (c.type !== "text") issues.push({ level: "error", path: `${p}.reveal`, message: "reveal is for text clips" });
        else for (const i of revealIssues(c.reveal)) issues.push({ level: "error", path: `${p}.reveal${i.path}`, message: i.message, hint: i.hint });
      }
      (Array.isArray(c.filters) ? c.filters : []).forEach((f: any, fi: number) => {
        const ft = typeof f === "string" ? f : f?.type;
        if (!own(FILTERS, ft)) { const s = suggest(ft, Object.keys(FILTERS)); issues.push({ level: "error", path: `${p}.filters[${fi}]`, message: `unknown filter '${ft}'`, hint: s ? `did you mean '${s}'?` : `filters: ${Object.keys(FILTERS).join(", ")}` }); }
        else {
          if (typeof f === "object") {
            const tbl = filterTable(ft), fp = `${p}.filters[${fi}]`;
            checkFields(f, tbl, fp, issues, `${ft} filter`);
            for (const [k, x] of Object.entries(FILTER_SPECS[ft].fields)) if (x.kind !== "path" && f[k] != null && tbl[k][0].includes(jtype(f[k])))
              try { filterParam(ft, k, f[k]); } catch (e: any) { issues.push({ level: "error", path: `${fp}.${k}`, message: e.message, hint: e.hint }); }
          }
          if (ft === "lut" && o.exists && !o.exists(String(f.path ?? ""))) issues.push({ level: "error", path: `${p}.filters[${fi}].path`, message: "LUT file not found" });
        }
      });
      if ((c.type === "video" || c.type === "image") && c.remove_background && typeof c.remove_background === "object") {
        checkFields(c.remove_background, { model: [T("string"), MATTE_MODELS.join("|")] }, `${p}.remove_background`, issues, "remove_background");
        checkName(c.remove_background.model, MATTE_MODELS, `${p}.remove_background.model`, issues, "matte model");
      }
      if (c.type === "video" || c.type === "audio") checkName(c.stem, STEMS, `${p}.stem`, issues, "stem");
      if (c.type === "video" || c.type === "audio") checkName(c.stem_model, STEM_SEPARATORS, `${p}.stem_model`, issues, "stem model");
      if (c.type === "video" && c.smooth_slow_motion === true && tl.assets[c.asset]) {
        const why = smoothRefusal(c, tl.assets[c.asset]), idle = why ? null : smoothIdle(c, tl.assets[c.asset], Number(tl.settings.fps));
        if (why) issues.push({ level: "error", path: `${p}.smooth_slow_motion`, message: `smooth slow motion cannot be used here: ${SMOOTH_REFUSALS[why]}`, hint: `update_clip id=${c.id} set={smooth_slow_motion:null}` });
        if (idle) issues.push({ level: "warning", path: `${p}.smooth_slow_motion`, message: `smooth slow motion has no effect: ${SMOOTH_IDLE[idle]}`, hint: `slow the clip down, or update_clip id=${c.id} set={smooth_slow_motion:null}` });
      }
      if ((c.type === "video" || c.type === "image") && c.color && typeof c.color === "object") {
        checkFields(c.color, GRADE_FIELDS, `${p}.color`, issues, "color grade");
        if ("look" in c.color) checkName(c.color.look, Object.keys(LOOKS), `${p}.color.look`, issues, "look");
        for (const [k, message] of gradeIssues(c.color)) issues.push({ level: "error", path: `${p}.color.${k}`, message });
      }
      (Array.isArray(c.effects) ? c.effects : []).forEach((f: any, fi: number) => {
        const ft = typeof f === "string" ? f : f?.type;
        if (!own(EFFECTS, ft)) { const s = suggest(ft, Object.keys(EFFECTS)); issues.push({ level: "error", path: `${p}.effects[${fi}]`, message: `unknown effect '${ft}'`, hint: s ? `did you mean '${s}'?` : `effects: ${Object.keys(EFFECTS).join(", ")}` }); }
        else if (f && typeof f === "object") for (const i of effectIssues(f, ft)) issues.push({ level: "error", ...i, path: `${p}.effects[${fi}]${i.path}` });
      });
      for (const [prop, kfs] of Object.entries(c.keyframes || {})) {
        const n0 = issues.length;
        if (!ANIMATABLE.includes(prop)) { const s = suggest(prop, ANIMATABLE); issues.push({ level: "error", path: `${p}.keyframes.${prop}`, message: `'${prop}' is not animatable`, hint: s ? `did you mean '${s}'?` : `animatable: ${ANIMATABLE.join(", ")}` }); continue; }
        if (prop === "speed" && !RAMPS.has(c.type)) { issues.push({ level: "error", path: `${p}.keyframes.speed`, message: `a ${c.type} clip cannot ramp its speed`, hint: "speed ramps work on video clips" + ("speed" in fieldsFor(c.type) ? "; this clip takes a constant `speed`" : "") }); continue; }
        if (prop === "corners") continue; // four points a key: checked with the rest of the pin below
        if (!Array.isArray(kfs) || !kfs.length) { issues.push({ level: "error", path: `${p}.keyframes.${prop}`, message: "keyframes must be a non-empty list of [t, value, easing?]" }); continue; }
        if (prop === "zoom" && !((c.type === "video" || c.type === "image") && (c.fit ?? "cover") === "cover")) { issues.push({ level: "error", path: `${p}.keyframes.zoom`, message: "zoom works on video and image clips with fit 'cover'", hint: `update_clip id=${c.id} set={fit:'cover'}, or set_keyframes id=${c.id} prop=zoom keyframes=null` }); continue; }
        for (const k of kfs as any[]) {
          const kk = Array.isArray(k) ? k : k && typeof k === "object" ? [k.t ?? 0, k.v ?? k.value, k.ease] : null;
          if (!kk || kk.length < 2 || kk.length > 3 || kk[1] === undefined || !Number.isFinite(timeValue(kk[0])) || !Number.isFinite(Number(kk[1]))
            || (!Array.isArray(k) && Object.keys(k).some((key) => !KEYFRAME_KEYS.includes(key)))) issues.push({ level: "error", path: `${p}.keyframes.${prop}`, message: `bad keyframe ${JSON.stringify(k)}; use [t, value] or [t, value, 'ease_out']` });
          else if (kk[2] !== undefined && kk[2] !== null && kk[2] !== "" && easingIssue(kk[2])) issues.push({ level: "error", path: `${p}.keyframes.${prop}`, message: easingIssue(kk[2])!, hint: EASING_SPELLING });
          else if (prop === "speed") {
            const v = Number(kk[1]);
            if (!(v >= SPEED_MIN && v <= SPEED_MAX)) issues.push({ level: "error", path: `${p}.keyframes.speed`, message: `speed keyframe ${JSON.stringify(kk[1])} must be ${SPEED_MIN}..${SPEED_MAX}` });
          } else if (prop === "zoom") {
            const v = Number(kk[1]);
            if (!(v >= 1 && v <= ZOOM_MAX)) issues.push({ level: "error", path: `${p}.keyframes.zoom`, message: `zoom keyframe ${JSON.stringify(kk[1])} must be 1..${ZOOM_MAX}` });
          } else if (own(CLIP_RANGES, prop) && !(Number.isFinite(Number(kk[1])) && keyframeRange(prop)[0](Number(kk[1]))))
            issues.push({ level: "error", path: `${p}.keyframes.${prop}`, message: `${prop} keyframe ${JSON.stringify(kk[1])} must be ${keyframeRange(prop)[1]}` });
        }
        const parsed = issues.length === n0;
        if (prop === "volume" && parsed) overshootIssues(kfs as any[], `${p}.keyframes.volume`, issues, "volume", 0, VOLUME_MAX);
        const limit = own(CUSTOM_LIMITS, prop);
        if (limit && parsed) overshootIssues(kfs as any[], `${p}.keyframes.${prop}`, issues, prop, limit[0], limit[1], []);
        if (prop === "speed") {
          if (isRetimed(c)) issues.push({ level: "error", path: `${p}.speed`, message: `'${c.id}' has speed ${c.speed} and a speed ramp; the ramp sets the speed and \`speed\` would be ignored`, hint: "a ramp sets the speed; remove `speed` or the ramp" });
          const la = linkedAudio(tl, c).map(([, x]) => x.id);
          if (la.length) issues.push({ level: "error", path: `${p}.keyframes.speed`, message: `video '${c.id}' has a speed ramp and detached audio '${la.join("', '")}', which plays at constant speed and drifts from the picture`,
            hint: la.length > 1 ? `no op joins the ${la.length} audio pieces: ${la.map((id) => `remove_clip id=${id}`).join(", ")} to drop that audio and its processing, then update_clip id=${c.id} muted=false so the video's own sound (which follows the ramp) plays`
              : `attach_audio id=${c.id} puts the sound back on the video with its processing, and the video's own sound follows the ramp; if attach_audio refuses because the audio no longer lines up, make the field it names match the video's, or remove_clip id=${la[0]} to drop that audio and its processing` });
          if (parsed) overshootIssues(kfs as any[], `${p}.keyframes.speed`, issues, "speed", SPEED_MIN, SPEED_MAX);
          const ra = own(assets, c.asset) && assets[c.asset];
          if (parsed && ra && c.type === "video" && typeof ra.duration === "number" && ra.duration > 0 && !c.loop && !c.freeze) pastEnd(issues, p, c.asset, sourceLen(ra, c.type), parseTime(c.in ?? 0) + speedIntegral(kfs as any[], dur), "the last frame is held", canLoop(assets, c));
        }
      }
      if (isPinned(c)) for (const i of pinIssues(c, Number(tl.settings.width), Number(tl.settings.height))) issues.push({ level: "error", path: `${p}${i.path}`, message: i.message, hint: i.hint });
      if (o.fontCheck && TEXTY.has(c.type)) {
        const r = o.fontCheck(c.font, fontSample(c)!);
        if (r.error) issues.push({ level: "error", path: `${p}.font`, message: r.error, hint: r.hint });
        else {
          const named = c.font ? `font '${c.font}'` : "the default font";
          if (r.fallback) issues.push({ level: "info", path: `${p}.font`, message: `${named} lacks some characters; '${r.fallback}' is used for them` });
          if (r.uncovered) issues.push({ level: "warning", path: `${p}.font`, message: `no installed font has ${[...r.uncovered].map((x) => `'${x}'`).join(" ")}: ${named} draws them as empty boxes`,
            hint: "remove or replace them, or pass a font file (.ttf/.otf) that has them as `font`" });
        }
      }
      for (const k of REF_FIELDS) { // every field that names a clip names another clip that exists
        const id = refOf(c, k), t = id === undefined ? undefined : byId(id), [missing, missingHint, self, selfHint] = REF_TEXT[k];
        if (id === undefined || (k === "attach_to" && !id)) continue; // an empty attach_to attaches to nothing, as everywhere
        if (!t) issues.push({ level: "error", path: `${p}.${k}`, message: `${missing} '${id}'`, hint: missingHint });
        else if (t === c) issues.push({ level: "error", path: `${p}.${k}`, message: self, hint: selfHint });
      }
      if (c.attach_to) {
        const t = byId(c.attach_to), at = `${p}.attach_to`;
        if (t && t !== c) for (let x: Clip | undefined = t, seen = new Set<Clip>(); x && !seen.has(x); x = x.attach_to ? byId(x.attach_to) : undefined) {
          seen.add(x);
          if (x.attach_to === c.id) { issues.push({ level: "error", path: at, message: `attached to '${t.id}', which is attached back to it`, hint: "break the cycle: remove attach_to from one of the clips" }); break; }
        }
        if (tr.magnetic && !c.until_end) issues.push({ level: "warning", path: `${p}.attach_to`, message: "on a magnetic track attach_to places this clip at its target, and with match_duration true takes its length from it, but the clips after it stay in track order (their starts are computed)" });
        if (tr.magnetic && c.until_end) issues.push({ level: "error", path: `${p}.attach_to`, message: "an until_end clip on a magnetic track is placed by track order, so attach_to cannot place it", hint: "remove attach_to, or put the clip on a track that is not magnetic" });
        if (tr.magnetic && c.match_duration === true) {
          let x = byId(c.attach_to);
          for (const seen = new Set<Clip>(); x && !x.until_end && !seen.has(x); x = lengthTarget(x) === undefined ? undefined : byId(lengthTarget(x)!)) seen.add(x);
          if (x?.until_end) issues.push({ level: "error", path: `${p}.match_duration`, message: `on a magnetic track this length follows '${x.id}', which has until_end, and its length is settled only after the track is laid out`, hint: "give the clip its own duration, or put it on a track that is not magnetic" });
        }
      }
      if (c.end_at !== undefined) {
        const bad = (message: string, hint: string) => issues.push({ level: "error", path: `${p}.end_at`, message, hint });
        if (tr.magnetic) bad("a clip on a magnetic track ends where the next one starts, so end_at cannot end it", "remove end_at, or put the clip on a track that is not magnetic");
        if (c.until_end || lengthTarget(c) !== undefined) bad("end_at and until_end or match_duration both set the length", "keep one");
      }
      if (tr.magnetic && lengthTarget(c) !== undefined) {
        let x = byId(lengthTarget(c)!);
        for (const seen = new Set<Clip>(); x && x.end_at === undefined && !seen.has(x); x = lengthTarget(x) === undefined ? undefined : byId(lengthTarget(x)!)) seen.add(x);
        if (x?.end_at !== undefined) issues.push({ level: "error", path: `${p}.match_duration`, message: `on a magnetic track this length follows '${x.id}', whose length comes from end_at and is settled after the track is laid out`, hint: "give the clip its own duration, or put it on a track that is not magnetic" });
      }
      if (c.until_end && computedDuration(c)) issues.push({ level: "error", path: `${p}.match_duration`, message: "until_end and match_duration both set the length", hint: "keep one" });
      if (typeof c.match_duration === "string") {
        const at = `${p}.match_duration`;
        const t = byId(c.match_duration), bad = (message: string, hint: string) => issues.push({ level: "error", path: at, message, hint });
        if (!t || t === c) { /* a missing or self target is reported with the other clip references */ }
        else if (t.until_end) bad(`'${t.id}' has until_end, so its length follows the timeline end`, "follow a clip with its own duration");
        else for (let x: Clip | undefined = t, seen = new Set<Clip>(); x && lengthTarget(x) !== undefined && !seen.has(x); x = byId(lengthTarget(x)!)) {
          seen.add(x);
          const next = byId(lengthTarget(x)!);
          if (next?.until_end) { bad(`'${t.id}' takes its length from '${next.id}', which has until_end`, "follow a clip with its own duration"); break; }
          if (lengthTarget(x) === c.id) { bad(`follows '${t.id}', which follows it back`, "break the cycle: give one of the clips its own duration"); break; }
        }
      }
      if (c.transition && !tr.magnetic && kind !== "audio" && !playsFrom(tr, ci, PAIR)) issues.push({ level: "warning", path: `${p}.transition`, message: "on a non-magnetic track a transition plays from the clip it starts over, and no clip on this track is playing where it starts", hint: `add_transition to=${c.id} moves it back over the clip before it, or use 'enter' instead` });
      if (!tr.magnetic && kind !== "audio" && prevEnd !== null && start < prevEnd - 1e-6 && !c.transition)
        issues.push({ level: "info", path: p, message: `overlaps the previous clip on '${tr.id}' (drawn on top)` });
      prevEnd = Math.max(prevEnd ?? 0, start + dur);
      if (c.type === "compound") {
        if (!Array.isArray(c.tracks)) { issues.push({ level: "error", path: `${p}.tracks`, message: "compound clip needs 'tracks' (a list of nested tracks)", hint: "create one with make_compound" }); return; }
        let cin = 0;
        try { cin = parseTime(c.in ?? 0); if (cin < 0) issues.push({ level: "error", path: `${p}.in`, message: "in must be >= 0" }); } catch (e: any) { issues.push({ level: "error", path: `${p}.in`, message: e.message, hint: e.hint }); }
        let down = DEAD, sink: Flow["sink"];
        if (vis) {
          const sp = Number(c.speed ?? 1) || 1;
          if (isRetimed(c)) sink = { audio: false, captions: false };
          down = { gain: c.muted ? 0 : tf.gain * Number(c.volume ?? 1), captions: tf.captions, w0: cin + (vis[0] - start) * sp, w1: cin + (vis[1] - start) * sp, sink: sink ?? flow.sink };
        }
        validateTracks(subTimeline(tl, c), o, issues, clipIds, p, down);
        if (sink?.audio) issues.push({ level: "warning", path: `${p}.speed`, message: `compound plays at speed ${c.speed}: its nested audio is not mixed`, hint: "set speed 1, or detach the audio before retiming" });
        if (sink?.captions) issues.push({ level: "warning", path: `${p}.speed`, message: `compound plays at speed ${c.speed}: its nested captions are not exported as subtitles (export_captions, render subtitles=true)`, hint: "set speed 1, or move the captions out of the compound" });
      }
    });
  });
}
