// AI vision ops: auto_reframe (subject-following focus keyframes), remove_background (cached alpha matte),
// track_to (an overlay/text follows a tracked box or the subject), pin_to (a pinned overlay follows a flat surface), and separate_audio (cached voice/music stems). The heavy lifting runs in vision.ts (uv + Python), and
// never inside apply_ops: an op whose analysis is not cached records its request in clip.pending (remove_background and
// separate_audio just set their field), and `prepare` (prepare.ts) computes the missing assets and re-runs the pending ops.
import { eachHashed, NeedsHash } from "./file-hash.ts";
import { coverOffset, fitBox, preRoll, TIE_BIAS } from "./media.ts";
import { allClips, type Clip, clipDur, clipStart, type Dict, EditError, findClip, hasSound, linkedAudio, MATTE_MODELS, MATTE_SIZES, missingFacts, parseLen, parseTime, resolve, round6, STEM_SEPARATORS, type Timeline, type VideoFacts } from "./model.ts";
import { cornerKeys, isPinned, motionIssue, PINNABLE, PLACEMENT, type Pt, type Quad, quadOf, shapeIssue } from "./pin.ts";
import { type Note, note } from "./notes.ts";
import type { OpHelpers } from "./ops.ts";
import type { Project } from "./project.ts";
import { sourceLen } from "./schema.ts";
import * as V from "./vision.ts";
import { audioSources } from "./audio.ts";
import { kfValue } from "./anim.ts";
import { SMOOTH_IDLE, SMOOTH_REFUSALS, SMOOTH_WARNING, smoothEstimate, smoothIdle, smoothPlan, smoothRefusal } from "./smooth.ts";
import { requireMakeable, type SmoothJob } from "./smooth-run.ts";

/** the codes behind an auto_reframe result's warnings, for a caller that says them in another language (shorts.ts) */
export const warningNotes = new WeakMap<string[], Note[]>();

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Where a video/image clip's source pixels land on the canvas (canvas px), for clips drawn with a static layout. */
type VAsset = Dict & { path: string; kind: string; width: number; height: number; fps?: number | null };
function asset(tl: Timeline, c: Clip): VAsset {
  const a = tl.assets[c.asset];
  if (!a?.width || !a?.height || !a.path) throw new EditError(`clip '${c.id}' has no probed video/image asset`, "bad_type");
  return a as VAsset;
}

export function layout(tl: Timeline, c: Clip) {
  const a = asset(tl, c);
  const W0 = tl.settings.width, H0 = tl.settings.height;
  const box: [number, number] = c.size ? [parseLen(c.size[0], W0), parseLen(c.size[1], H0)] : [W0, H0];
  const crop = c.crop || {}, [cl, cr, ct, cb] = ["left", "right", "top", "bottom"].map((k) => Number(crop[k] ?? 0));
  const cw = a.width * (1 - cl - cr), ch = a.height * (1 - ct - cb);
  const fit = c.fit === "blur" ? "contain" : c.fit ?? "cover";
  const fb = fitBox(cw, ch, box[0], box[1], fit);
  // fitBox rounds to the decode size; keep the exact scale for mapping
  const sx = fb.w / cw, sy = fb.h / ch;
  return { a, box, fit, cw, ch, cl, ct, sx, sy, w: fb.w, h: fb.h, ow: fb.ow, oh: fb.oh };
}

/** focus at clip-local time t (keyframed or static): the source point (0..1 of the picture after crop) the cover view centres on */
const focusAt = (c: Clip, t: number): [number, number] => {
  const f = c.focus ?? [0.5, 0.5], k = c.keyframes ?? {};
  return [clamp01(k.focus_x ? kfValue(k.focus_x, t) : Number(f[0])), clamp01(k.focus_y ? kfValue(k.focus_y, t) : Number(f[1]))];
};

function plainTarget(c: Clip) {
  if (c.type !== "video" && c.type !== "image") throw new EditError(`'${c.id}' is a ${c.type} clip; needs a video or image clip`, "bad_type", "pass the id of a video/image clip (see the project info)");
  const busy = ["rotation", "scale_x", "scale_y"].filter((k) => c[k] !== undefined && Number(c[k]) !== (k === "rotation" ? 0 : 1));
  const kf = Object.keys(c.keyframes ?? {}).filter((k) => !["focus_x", "focus_y", "opacity", "volume", "blur"].includes(k));
  // a mirrored or deshaken picture is drawn before the focus crop, so the analysed coordinates (of the unshifted source) would not match it;
  // the other filters (eq, lut, blur, sharpen, grayscale, vignette, denoise, chromakey) change pixel values only
  const flips = (c.filters ?? []).map((f: any) => (typeof f === "string" ? f : f?.type)).filter((t: string) => t === "hflip" || t === "vflip" || t === "stabilize").map((t: string) => "filter " + t);
  if (c.position || c.corners || busy.length || kf.length || flips.length || c.motion || c.reverse || c.fit === "none")
    throw new EditError(`'${c.id}' is moved/animated (${[c.position && "position", c.corners && "corners", ...busy, ...kf.map((k) => "keyframes." + k), ...flips, c.motion && "motion", c.reverse && "reverse", c.fit === "none" && "fit none"].filter(Boolean).join(", ")})`,
      "unsupported", "vision ops map source pixels through a static layout (fit cover/contain/blur, size, x/y, scale, focus); remove the animation, flip or stabilize, run the op, then re-add it");
}

/** source fraction (0..1 of the full source frame) -> canvas px, at clip-local time t */
function srcToCanvas(tl: Timeline, c: Clip, L: ReturnType<typeof layout>, t: number, u: number, v: number): [number, number] {
  const [fx, fy] = focusAt(c, t), s = Number(c.scale ?? 1);
  const cx = c.x !== undefined ? parseLen(c.x, tl.settings.width) : tl.settings.width / 2;
  const cy = c.y !== undefined ? parseLen(c.y, tl.settings.height) : tl.settings.height / 2;
  const px = (u * L.a.width - L.cl * L.a.width) * L.sx - coverOffset(fx, L.w, L.ow), py = (v * L.a.height - L.ct * L.a.height) * L.sy - coverOffset(fy, L.h, L.oh);
  return [cx + (px - L.ow / 2) * s, cy + (py - L.oh / 2) * s];
}
function canvasToSrc(tl: Timeline, c: Clip, L: ReturnType<typeof layout>, t: number, X: number, Y: number): [number, number] {
  const [ox, oy] = srcToCanvas(tl, c, L, t, 0, 0), [x1, y1] = srcToCanvas(tl, c, L, t, 1, 1);
  return [(X - ox) / (x1 - ox), (Y - oy) / (y1 - oy)];
}

type Box = [number, number, number, number];
/** What a cached subject analysis saw at one time, in canvas px: the largest face YuNet found (a human-face detector: on an animal it may fire with a low
 *  score, or not at all) with its box and score, or the saliency centroid, a point with no extent. */
export type SubjectAt = { kind: "face"; box: Box; score: number } | { kind: "saliency"; point: [number, number]; score: number };
/** The subject of a picture clip at timeline time T, read from a subject analysis that is already cached (auto_reframe's, track_to's or
 *  analyze_subject's of the whole file); never computes. step is the analysis sample spacing in seconds. unchecked says why there is nothing to
 *  read: no cached analysis, or a layout the vision ops cannot map. Paths must be absolute. */
export function cachedSubject(root: string, tl: Timeline, c: Clip): { at: (T: number) => SubjectAt | null; step: number } | { unchecked: string } {
  let d: V.Derived | undefined, a: VAsset;
  try {
    a = asset(tl, c);
    plainTarget(c);
    // the jobs auto_reframe (6/s) and track_to without box (10/s) run on the clip's range, and analyze_subject's of the whole file
    d = (a.kind === "image" ? [subjectJob(null, tl, c, 0, root)] : [subjectJob(null, tl, c, 6, root), subjectJob(null, tl, c, 10, root),
      V.subjectJob(a.path, { start: 0, duration: a.duration, fps: 6, container_start: a.container_start, pre: preOf(a), video_start: a.video_start, srcW: a.width, srcH: a.height, root })]).find(V.isReady);
  } catch (e) { if (e instanceof EditError) return { unchecked: e.message }; throw e; }
  if (!d) return { unchecked: `no cached subject analysis of ${c.id} (run analyze_subject or auto_reframe)` };
  let raw: V.Sample[];
  try { raw = V.subjectSamples(d); } // an analysis that decoded no frames, or a damaged file, leaves the clip unchecked instead of failing the review
  catch (e) { if (e instanceof EditError || e instanceof SyntaxError) return { unchecked: `the cached subject analysis of ${c.id} cannot be read: ${e.message}` }; throw e; }
  const L = layout(tl, c), s0 = clipStart(c), { in0, speed } = srcRange(c), fps = Number(d.job.fps) || 0;
  const samples = raw.map((s) => ({ T: s0 + (s.t - in0) / speed, s }));
  const shots = a.kind === "image" ? null : clipShots(tl, c, d, raw.map((s) => s.t));
  const at = (T: number, s: V.Sample): SubjectAt | null => {
    const score = s.score ?? 0;
    if (s.kind === "saliency") return { kind: "saliency", point: srcToCanvas(tl, c, L, T - s0, s.x!, s.y!), score };
    if (s.kind !== "face") return null;
    const [x0, y0] = srcToCanvas(tl, c, L, T - s0, s.x! - s.w! / 2, s.y! - s.h! / 2), [x1, y1] = srcToCanvas(tl, c, L, T - s0, s.x! + s.w! / 2, s.y! + s.h! / 2);
    return { kind: "face", box: [x0, y0, x1 - x0, y1 - y0], score };
  };
  const step = fps ? 1 / fps : 0.5;
  // each shot's samples, in time order (plainTarget refuses a reversed clip)
  const byShot = shots ? shots.from.map((_, k) => samples.filter((_, i) => shots.of[i] === k)) : [samples];
  const nearest = (xs: typeof samples, T: number) => {
    let lo = 0, hi = xs.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid].T < T) lo = mid + 1; else hi = mid; }
    return lo && T - xs[lo - 1].T <= xs[lo].T - T ? xs[lo - 1] : xs[lo];
  };
  return {
    step,
    at: (T) => {
      // a still has one sample for all of the clip; a video the nearest sample of the shot on screen, at most one sample step away
      const near = shots ? byShot[shots.from.filter((x) => x <= T - s0 + 1e-6).length - 1] : byShot[0];
      const still = a.kind === "image" || c.freeze;
      const q = still ? samples[0] : nearest(near, T);
      return q && (still || Math.abs(q.T - T) <= step) ? at(T, q.s) : null;
    },
  };
}

const root = (p: Project | null) => p?.root;
const absPath = (p: Project | null, path: string) => (p ? p.abs(path) : path);
const num = (v: unknown, d: number, name: string, lo = 0) => {
  const x = v === undefined ? d : Number(v);
  if (!Number.isFinite(x) || x < lo) throw new EditError(`'${name}' must be a number >= ${lo}`, "bad_value");
  return x;
};

/** source seconds covered by a clip (no speed ramps) */
function srcRange(c: Clip) {
  if (c.keyframes?.speed) throw new EditError(`'${c.id}' has a speed ramp`, "unsupported", "remove keyframes.speed, run the op, then re-add the ramp");
  const speed = Number(c.speed ?? 1) || 1, in0 = parseTime(c.in ?? 0);
  return { in0, speed, len: clipDur(c) * speed };
}

function preOf(a: VAsset) { // how far before its in-point a read of this video seeks; a record without the file's facts has no rule to read by
  if (a.kind !== "video") throw new EditError(`${a.path} is ${a.kind === "image" ? "an image" : `a ${a.kind}`}, not a video: a read over time needs a video`, "bad_type", "point the clip at a video asset (update_clip set={asset:'<video asset id>'})");
  const miss = missingFacts(a);
  if (miss.length) throw new EditError(`the probe record of ${a.path} has no ${miss.join(", ")}`, "bad_media", "relink_asset with the file's path probes it again");
  return preRoll(a as Dict as VideoFacts, a.fps);
}
/** Subject analysis job for a clip's source range. */
export function subjectJob(p: Project | null, tl: Timeline, c: Clip, fps: number, dir = root(p)) {
  const a = asset(tl, c), { in0, len } = srcRange(c);
  return V.subjectJob(absPath(p, a.path), a.kind === "image" ? { still: true, srcW: a.width, srcH: a.height, group: a.stream_group, root: dir }
    : { start: in0, duration: len, fps, container_start: a.container_start, pre: preOf(a), video_start: a.video_start, srcW: a.width, srcH: a.height, root: dir });
}
/** The shots of an analysis of the clip's source (`times`: its samples, source seconds) */
function clipShots(tl: Timeline, c: Clip, d: V.Derived, times: number[]) {
  const { in0, speed } = srcRange(c);
  // a freeze frame holds one picture, whatever the source does after it (a box tracked on one has no shot changes either)
  return V.shotsOf(times, c.freeze ? [] : V.readResult(d).cuts ?? [], { fps: Number(d.job.fps) || 1, in0, speed, rate: tl.settings.fps });
}
/** Cached subject samples as [clip-local t, source fraction x, y | undefined] and the shots they picture. `within` = [from, to] clip-local seconds keeps
 *  only the samples in that span, and a shot that is never on screen in it has none; the counts and the summary describe exactly the samples kept. */
function subjectTrack(tl: Timeline, c: Clip, d: V.Derived, within?: [number, number]) {
  const a = asset(tl, c), { in0, speed } = srcRange(c), [lo, hi] = within ?? [0, clipDur(c)];
  const still = a.kind === "image" || c.freeze; // one picture for all of the clip: its first sample, whatever span is asked for
  const at = (s: V.Sample) => (still ? lo : (s.t - in0) / speed);
  const all = still ? V.subjectSamples(d).slice(0, 1) : V.subjectSamples(d), shots = still ? { of: [0], from: [-Infinity], at: [lo] } : clipShots(tl, c, d, all.map((s) => s.t));
  const inSpan = all.map((s, i) => i).filter((i) => !within || (at(all[i]) >= lo - 1e-6 && at(all[i]) <= hi + 1e-6));
  const seen = inSpan.filter((i) => Math.max(lo, shots.from[shots.of[i]]) < Math.min(hi, shots.from[shots.of[i] + 1] ?? Infinity));
  const keep = seen.length ? seen : inSpan, samples = keep.map((i) => all[i]);
  const pts = samples.map((s) => ({ t: at(s), x: s.kind === "none" ? undefined : s.x, y: s.kind === "none" ? undefined : s.y }));
  return { pts, shots: { from: shots.from, of: keep.map((i) => shots.of[i]), at: keep.map((i) => shots.at[i]) }, face_samples: samples.filter((s) => s.kind === "face").length, n: samples.length, samples, ...V.subjectSummary(samples) };
}

const PREPARE_HINT = "run prepare (CLI: agentcut prepare --author NAME; MCP: prepare, then render_status) to compute it; preview and render need it";
let sink: V.Derived[] | null = null;
/** Run f and collect the analyses its vision ops asked for, cached or not (a missing one recorded a pending request instead). */
export function collectAnalyses<T>(f: () => T): [T, V.Derived[]] {
  const prev = sink, got: V.Derived[] = [];
  sink = got;
  try { return [f(), got]; } finally { sink = prev; prev?.push(...got); }
}
const clearPending = (c: Clip, op: string) => { if (c.pending) { delete c.pending[op]; if (!Object.keys(c.pending).length) delete c.pending; } };
/** The analysis d is cached: clear the request. Otherwise record it in clip.pending (d null = waiting on another request). */
function ready(c: Clip, op: string, req: Dict, d: V.Derived | null): d is V.Derived {
  if (d) sink?.push(d);
  if (d && V.isReady(d)) { clearPending(c, op); return true; }
  (c.pending ??= {})[op] = req;
  return false;
}
const pick = (a: Dict, keys: string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
const pendingResult = (id: string, extra: Dict = {}) => ({ id, pending: true, ...extra, hint: PREPARE_HINT });

export function registerVisionOps(h: OpHelpers) {
  const get = (tl: Timeline, id: unknown): Clip => {
    if (id === undefined || id === null || id === "") throw new EditError("missing 'id'", "missing_arg", "pass a clip id or a ref like 'main#1'");
    return findClip(tl, h.resolveRef(tl, String(id)))[2];
  };

  h.op("auto_reframe", "Follow the subject (the largest face found by YuNet, with a confidence score, else the most salient region) inside a cover-fitted clip: writes smoothed keyframes.focus_x/focus_y, each shot of the source framed on its own: at a shot change the framing jumps on the new shot's first frame (a 'hold' keyframe), and a shot with nothing to follow is centred (warned) (the subject position as the source point the view centres on, 0..1 after crop, kept within what the view can reach) so a 16:9 shot stays framed in 9:16 (or any crop). The result says what was followed: subject = face|saliency|mixed|none, plus warnings (no face found, low confidence, several faces) to check with preview_frame; samples counts the analysis samples and face_samples those with a face. Needs uv (downloads opencv on first use); the 0.23 MB face model is downloaded only by prepare with allow_download=true (CLI: prepare --allow-download), else prepare fails with code model_not_cached. The analysis is cached per file+range; when it is not cached yet the request is recorded (clip.pending, result pending=true) and prepare computes it and writes the keyframes.",
    { id: "video/image clip", fps: "analysis samples per second (6)", smooth: "smoothing sigma seconds (0.8; higher = calmer camera)", tolerance: "max focus error kept when thinning keyframes (0.01)", axis: "auto|x|y|both (auto = the axis that can pan)" },
    (p, tl, a) => {
      resolve(tl);
      const c = get(tl, a.id);
      plainTarget(c);
      if ((c.fit ?? "cover") !== "cover") throw new EditError(`'${c.id}' has fit '${c.fit}'; reframing needs fit 'cover'`, "unsupported", `update_clip id=${c.id} set={fit:'cover'} first`);
      const L = layout(tl, c);
      const panX = L.w - L.ow > 1, panY = L.h - L.oh > 1;
      const axis = a.axis ?? "auto";
      if (!["auto", "x", "y", "both"].includes(axis)) throw new EditError(`unknown axis '${axis}'`, "bad_value", "auto|x|y|both");
      const wantX = panX && axis !== "y", wantY = panY && axis !== "x";
      if (!wantX && !wantY) throw new EditError(`'${c.id}' fills its box exactly: there is nothing to pan`, "nothing_to_do", "auto_reframe helps when the source aspect differs from the clip box (e.g. 16:9 footage in a 9:16 canvas)");
      const fps = num(a.fps, 6, "fps", 0.5), sigma = num(a.smooth, 0.8, "smooth"), tol = num(a.tolerance, 0.01, "tolerance");
      const d = subjectJob(p, tl, c, fps);
      if (!ready(c, "auto_reframe", pick(a, ["fps", "smooth", "tolerance", "axis"]), d)) return pendingResult(c.id);
      const tr = subjectTrack(tl, c, d), ts = tr.pts.map((q) => q.t);
      // subject fraction -> the focus (the source point the view centres on), kept in the range the view can reach so thinned keyframes do not move while it is pinned at an edge
      const toFocus = (u: number, src: number, crop0: number, scale: number, full: number, view: number) => {
        const lo = view / (2 * full);
        return Math.min(1 - lo, Math.max(lo, ((u * src - crop0 * src) * scale) / full));
      };
      const kf = (c.keyframes ??= {});
      delete kf.focus_x; delete kf.focus_y;
      // a shot where nothing was found is centred; say so when other shots had something to follow
      const shotIds = [...new Set(tr.shots.of)], blind = shotIds.filter((k) => !tr.pts.some((q, i) => tr.shots.of[i] === k && q.x !== undefined)).length;
      const notes = [...V.subjectNotes(tr.samples), ...(blind && blind < shotIds.length ? [note(blind > 1 ? "shots_blind" : "shot_blind", blind, shotIds.length)] : [])];
      const warnings = notes.map((n) => n.message);
      warningNotes.set(warnings, notes);
      const f0 = c.focus ?? [0.5, 0.5], out: Dict = { id: c.id, samples: tr.n, face_samples: tr.face_samples, subject: tr.subject, ...(warnings.length && { warnings }) };
      const axes: [boolean, "x" | "y", 0 | 1][] = [[wantX, "x", 0], [wantY, "y", 1]];
      for (const [want, ax, i] of axes) {
        if (!want) continue;
        const path = V.smoothShots(ts, tr.pts.map((q) => q[ax]), tr.shots.of, sigma).map((u) => ax === "x"
          ? toFocus(u, L.a.width, L.cl, L.sx, L.w, L.ow) : toFocus(u, L.a.height, L.ct, L.sy, L.h, L.oh));
        const k = V.thinShots(tr.shots, [path], tol).map((q) => [round6(q.t), r4(q.v[0]), ...(q.jump ? ["hold"] : [])] as [number, number, string?]);
        if (k.length === 1 || L.a.kind === "image") { f0[i] = k[0][1]; continue; }
        kf[`focus_${ax}`] = k;
        out[`focus_${ax}`] = k.length;
      }
      if (!Object.keys(kf).length) delete c.keyframes;
      c.focus = f0.map(r4);
      out.focus = c.focus;
      return out;
    });

  h.op("remove_background", `AI background removal on a video/image clip (sets field remove_background; fast). The alpha matte is computed by prepare into the project cache (.agentcut/cache, keyed by file hash + model) and composited through the normal alpha path; preview/render fail with code not_prepared until it exists. Needs uv (downloads rembg + onnxruntime on first use). A model is never downloaded without consent: prepare fails with code model_not_cached until the model file is in <user cache>/models (~/.cache/agentcut/models, or AGENTCUT_CACHE) or prepare is run with allow_download=true (CLI: prepare --allow-download); sizes: ${MATTE_SIZES}. AgentCut runs onnxruntime children (the vision helper and piper) with ORT_DISABLE_TELEMETRY=1 (onnxruntime may otherwise send usage telemetry). off=true removes it.`,
    { id: "video/image clip", model: MATTE_MODELS.join("|") + " (u2netp: fast; u2net_human_seg: people; rvm_mobilenetv3: people in video, steady from frame to frame, weights GPL-3.0)", off: "true to turn it off" },
    (p, tl, a) => {
      const c = get(tl, a.id);
      if (c.type !== "video" && c.type !== "image") throw new EditError(`'${c.id}' is a ${c.type} clip; needs a video or image clip`, "bad_type", "pass the id of a video/image clip (see the project info)");
      if (a.off) { delete c.remove_background; return { id: c.id, remove_background: false }; }
      c.remove_background = a.model ? { model: a.model } : true;
      const m = matteFor(p?.root, tl, c, absPath(p, tl.assets[c.asset].path));
      return V.isReady(m) ? { id: c.id, remove_background: c.remove_background, matte: m.file } : { remove_background: c.remove_background, ...pendingResult(c.id) };
    });

  h.op("smooth_slow_motion", "Smooth slow motion (optical flow) for a video clip that plays slower than its source gives frames for: in-between frames are made instead of repeating frames (sets field smooth_slow_motion; fast; off=true removes it). Off by default. prepare computes the frames with FFmpeg minterpolate into the project cache (.agentcut/cache; no model, no download; one core; 5 s of 30 fps source at 0.5x: about 40 s of CPU and 1 GB of memory at 1080x1920, 3 min and 4 GB at 4K); until then previews and contact sheets show the source's repeated frames and name the clip in smooth_missing, and render fails with code not_prepared. GOOD FOR camera moves, text, smoke, water and steady objects. DO NOT USE IT, or look hard, on fast limbs, hand gestures and anything spinning: they can smear or double. After prepare, LOOK at frames of the clip (preview_frame, motion_strip) before calling it done. Refused: clips at normal or fast speed, sources with enough frames of their own, freeze, loop, remove_background, transparent sources, variable frame rate (at prepare). A compound clip's own speed does not reach the clips inside it. Not carried over by export_timeline.",
    { id: "video clip", off: "true to turn it off" },
    (p, tl, a) => {
      const c = get(tl, a.id);
      if (a.off) { delete c.smooth_slow_motion; return { id: c.id, smooth_slow_motion: false }; }
      c.smooth_slow_motion = true;
      resolve(tl);
      return { id: c.id, ...smoothReport(p, tl, c) };
    });

  h.op("separate_audio", "Play only the voice or only the music of a clip's sound (sets field stem; fast): AI source separation (Spleeter 2 stems, or Mel-Band RoFormer with model=roformer) computed by prepare into the project cache (.agentcut/cache, keyed by file hash; both stems at once, 44.1 kHz) and mixed in place of the source sound; the two stems add up to the original. Preview, render and audio_check fail with code not_prepared until it exists. Needs uv (downloads onnxruntime on first use); the two models (39 MB each) are downloaded only by prepare with allow_download=true. For both parts: duplicate_clip the audio clip (or detach_audio the video first), then stem voice on one and music on the other, and lower or duck the music. A video with detached audio sets it on its audio clips. off=true removes it.",
    { id: "video/audio clip", stem: "voice|music", model: "spleeter (default) | roformer (cleaner when music is clearly heard under or over a voice that matters; 913 MB download, several GB of memory, about a minute or more per minute of sound; not for a quick draft); omitted keeps the clip's", off: "true to turn it off" },
    (p, tl, a) => {
      const c = get(tl, a.id);
      if (c.type !== "video" && c.type !== "audio") throw new EditError(`'${c.id}' is a ${c.type} clip; needs a video or audio clip`, "bad_type", "pass the id of a video/audio clip with sound");
      const targets = c.type === "video" && linkedAudio(tl, c).length ? linkedAudio(tl, c).map(([, x]) => x) : [c];
      if (a.off) { for (const x of targets) { delete x.stem; delete x.stem_model; } return { ids: targets.map((x) => x.id), stem: false }; }
      if (a.stem !== "voice" && a.stem !== "music") throw new EditError(`stem must be voice or music, got ${JSON.stringify(a.stem)}`, "bad_value", "stem=voice keeps the speech, stem=music the rest");
      if (a.model !== undefined && !STEM_SEPARATORS.includes(a.model)) throw new EditError(`model must be one of ${STEM_SEPARATORS.join(", ")}, got ${JSON.stringify(a.model)}`, "bad_value", "leave model out (or model=spleeter) for the default; model=roformer is the slower, cleaner one");
      const at = tl.assets[c.asset];
      if (!at?.has_audio && at?.kind !== "audio") throw new EditError(`'${c.id}' (asset '${c.asset}') has no audio stream`, "no_audio", "pick a clip whose source has sound");
      for (const x of targets) {
        x.stem = a.stem;
        if (a.model === "roformer") x.stem_model = a.model; else if (a.model !== undefined) delete x.stem_model; // no field is the default model
      }
      const model = targets[0].stem_model;
      const d = V.stemsJob(absPath(p, at.path), { duration: at.duration, root: p?.root, model });
      const why = model === "roformer" ? V.voiceRefusal() : null;
      const out = { ids: targets.map((x) => x.id), stem: a.stem, ...(model === "roformer" ? { model, licence: V.ROFORMER.licence, ...(why ? { warning: `prepare will refuse this here: ${why}; ${V.USE_SPLEETER}` } : {}) } : {}) };
      return V.isReady(d) ? { ...out, file: V.stemFile(d, a.stem) } : { ...out, ...(model === "roformer" ? { estimate: V.voiceEstimate(Number(at.duration ?? 0)) } : {}), ...pendingResult(c.id) };
    });

  h.op("track_to", "Make an overlay/text clip follow an object in a video clip (motion tracking): box [x, y, w, h] in canvas px (or %) around the object at timeline time 'at' is tracked (OpenCV CSRT) through the target's source; writes keyframes x/y on the clip and attaches it to the target. The box is tracked only through the shot of the source on screen at 'at': across a shot change the object is not searched for again, the follower stays where the tracking started or ended, and the result lists those stretches (untracked: [{start, end}] in timeline seconds, plus a warning). On a freeze frame the follower stays on the box. Without box it follows the subject (a YuNet face with a confidence score, else the most salient region) and the result carries subject/warnings as auto_reframe does; that needs the face model, downloaded only by prepare with allow_download=true. Needs uv (downloads opencv on first use). Cached; when not cached yet the request is recorded (pending=true) and prepare tracks and writes the keyframes.",
    { id: "follower clip (text/shape/image/video overlay)", target: "video clip with the object", box: "[x, y, w, h] canvas px or % (top-left + size) at 'at'", at: "timeline seconds where box is drawn (default: the first time both are on screen)", shift: "[dx, dy] px added to the object centre", tracker: "csrt|kcf", fps: "tracking samples/s (15)", smooth: "sigma seconds (0.15)" },
    (p, tl, a) => {
      resolve(tl);
      const f = get(tl, a.id), t = get(tl, a.target);
      if (isPinned(f)) throw new EditError(`'${f.id}' is pinned to corners, which track_to does not move (it writes x/y)`, "unsupported", `update_clip id=${f.id} set={corners: null} (and keyframes.corners) to follow an object by position instead`);
      if (f.id === t.id) throw new EditError("a clip can't track itself", "bad_value", "id = the overlay that moves, target = the video it follows");
      h.refuseAttachedMagnetic(f, findClip(tl, f.id)[0], f.attach_to ?? t.id);
      if (t.type !== "video") throw new EditError(`target '${t.id}' is a ${t.type} clip; tracking needs a video`, "bad_type");
      plainTarget(t);
      const L = layout(tl, t), { in0, speed } = srcRange(t);
      const ts0 = clipStart(t), fs0 = clipStart(f);
      const s0 = Math.max(fs0, ts0), s1 = Math.min(fs0 + clipDur(f), ts0 + clipDur(t));
      if (s1 - s0 < 0.05) throw new EditError(`'${f.id}' (${fs0.toFixed(2)}-${(fs0 + clipDur(f)).toFixed(2)}s) does not overlap '${t.id}' in time`, "out_of_range", "move the follower over the target first");
      const fps = num(a.fps, 15, "fps", 0.5), W0 = tl.settings.width, H0 = tl.settings.height;
      const srcAt = (T: number) => in0 + (T - ts0) * speed;
      const req = { ...pick(a, ["box", "at", "shift", "tracker", "fps", "smooth"]), target: t.id };
      // the box maps to source pixels through the target's focus: a pending reframe of the target must land first
      if (t.pending?.auto_reframe) { ready(f, "track_to", req, null); return pendingResult(f.id, { waiting_for: `auto_reframe ${t.id}` }); }
      let pts: { T: number; u?: number; v?: number }[], shots: V.Shots, lost = 0, extra: Dict = {};
      if (a.box !== undefined) {
        if (!Array.isArray(a.box) || a.box.length !== 4) throw new EditError("box must be [x, y, w, h]", "bad_value", "top-left corner + size in canvas px or %, e.g. [400, 600, 200, 200]");
        const [bx, by, bw, bh] = a.box.map((v: any, i: number) => parseLen(v, i % 2 ? H0 : W0));
        const at = a.at === undefined ? s0 : parseTime(a.at, "at");
        if (at < s0 - 1e-6 || at > s1 + 1e-6) throw new EditError(`'at' ${at}s is outside the tracked span ${s0.toFixed(2)}-${s1.toFixed(2)}s`, "out_of_range", "'at' must be a time where both clips are on screen");
        const [u0, v0] = canvasToSrc(tl, t, L, at - ts0, bx, by), [u1, v1] = canvasToSrc(tl, t, L, at - ts0, bx + bw, by + bh);
        const sb = [clamp01(u0), clamp01(v0), clamp01(u1) - clamp01(u0), clamp01(v1) - clamp01(v0)];
        if (sb[2] <= 0.002 || sb[3] <= 0.002) throw new EditError("box is outside the visible picture of the target", "out_of_range", "draw the box over the object as seen in preview_frame");
        if (a.tracker && !["csrt", "kcf"].includes(a.tracker)) throw new EditError(`unknown tracker '${a.tracker}'`, "bad_value", "csrt|kcf");
        if (t.freeze) { // one picture for all of the clip: what is in the box stays in it, wherever the target's focus moves that picture
          clearPending(f, "track_to");
          const n = Math.max(1, Math.ceil((s1 - s0) * fps));
          pts = Array.from({ length: n + 1 }, (_, i) => ({ T: s0 + ((s1 - s0) * i) / n, u: sb[0] + sb[2] / 2, v: sb[1] + sb[3] / 2 }));
          shots = { of: pts.map(() => 0), from: [-Infinity], at: pts.map((q) => q.T - ts0) };
        } else {
          // the output frame on screen at 'at' shows a shot change before this source time (shotFrame, inverted)
          const rate = tl.settings.fps, shown = in0 + (Math.floor((at - ts0) * rate + 1e-6) + 0.5 - TIE_BIAS) * speed / rate;
          const d = V.trackJob(absPath(p, L.a.path), { start: srcAt(s0), duration: (s1 - s0) * speed, at: srcAt(at), shown, box: sb, fps, container_start: L.a.container_start, pre: preOf(L.a), video_start: L.a.video_start, tracker: a.tracker, srcW: L.a.width, srcH: L.a.height, root: root(p) });
          if (!ready(f, "track_to", req, d)) return pendingResult(f.id);
          const res = V.readResult(d), [from, to] = res.shot ?? [null, null];
          pts = res.samples.map((s) => { if (!s.ok) lost++; return { T: ts0 + (s.t - in0) / speed, u: s.ok ? s.x : undefined, v: s.ok ? s.y : undefined }; });
          // the tracked shot's time on screen, target-local: its first output frame and the first one after it
          const first = from === null ? -Infinity : V.shotFrame(from, { in0, speed, rate }) / rate, next = to === null ? Infinity : V.shotFrame(to, { in0, speed, rate }) / rate;
          shots = { of: pts.map(() => 0), from: [-Infinity], at: pts.map((q) => Math.min(next - 1 / rate, Math.max(first - 0.5 / rate, q.T - ts0))) };
          const ms = (x: number) => Math.round(x * 1000) / 1000, lo = Math.min(s1, ts0 + first), hi = Math.max(s0, ts0 + next);
          const untracked = [...(lo > s0 + 1e-6 ? [{ start: ms(s0), end: ms(lo) }] : []), ...(hi < s1 - 1e-6 ? [{ start: ms(hi), end: ms(s1) }] : [])];
          if (untracked.length) extra = { untracked, warnings: [`not tracked ${untracked.map((u) => `${u.start}-${u.end} s`).join(" and ")}: '${t.id}' shows another shot there, and '${f.id}' stays where the tracking started or ended. To track there, split_clip id=${f.id} where the shot changes and track_to that part with a box in its shot, or remove that part`] };
        }
      } else {
        const d = subjectJob(p, tl, t, Math.min(fps, 10));
        if (!ready(f, "track_to", req, d)) return pendingResult(f.id);
        const tr = subjectTrack(tl, t, d, [s0 - ts0, s1 - ts0]);
        extra = { subject: tr.subject, ...(tr.warnings && { warnings: tr.warnings }) };
        pts = tr.pts.map((q) => ({ T: ts0 + q.t, u: q.x, v: q.y }));
        shots = tr.shots;
        if (!pts.length) throw new EditError("no subject samples in the overlap", "vision_failed", "pass box to track a specific object");
      }
      const Ts = pts.map((q) => q.T), sigma = num(a.smooth, 0.15, "smooth");
      const us = V.smoothShots(Ts, pts.map((q) => q.u), shots.of, sigma), vs = V.smoothShots(Ts, pts.map((q) => q.v), shots.of, sigma);
      const [dx, dy] = Array.isArray(a.shift) ? [parseLen(a.shift[0], W0), parseLen(a.shift[1], H0)] : [0, 0];
      // a shot where the object is never found keeps the follower where it was
      const found = new Set(shots.of.filter((_, i) => pts[i].u !== undefined));
      const use = Ts.map((_, i) => i).filter((i) => !found.size || found.has(shots.of[i]));
      // mapped at the sample's time inside its shot: the target's own focus jumps there
      const xy = use.map((i) => srcToCanvas(tl, t, L, shots.at[i], us[i], vs[i]));
      const shift = ts0 - fs0; // target-local -> follower-local seconds
      const kfs = V.thinShots({ of: use.map((i) => shots.of[i]), from: shots.from.map((x) => x + shift), at: use.map((i) => shots.at[i] + shift) }, [xy.map((q) => q[0] + dx), xy.map((q) => q[1] + dy)], 1.5);
      const kf = (axis: number) => kfs.map((q) => [round6(q.t), Math.round(q.v[axis] * 10) / 10, ...(q.jump ? ["hold"] : [])]);
      f.keyframes = { ...(f.keyframes ?? {}), x: kf(0), y: kf(1) };
      delete f.position;
      if (!f.attach_to) { f.attach_to = t.id; f.offset = round6(fs0 - ts0); delete f.start; }
      return { id: f.id, target: t.id, samples: pts.length, lost, keyframes: kfs.length, attached_to: f.attach_to, ...extra };
    });

  h.op("pin_to", "Make a logo or picture stay on a flat surface in a video clip (a sign, screen, box face): corners = where the clip's four corners sit on the surface at timeline time 'at'; the surface is followed forwards and backwards through the target's footage (OpenCV optical flow against that frame) over the time both are on screen, and written as keyframes.corners (one static corners when it does not move), each frame within 0.75 px of what was measured; attaches the clip to the target and removes x/y/position/margin/scale/rotation, which corners replace (listed in removed). Honest about failure: followed and not_followed [{start, end, why}] are timeline seconds, why = hidden|out_of_frame|no_detail|shot_change|edge_on|target_off_screen; there the corners hold the nearest followed shape, or glide between two followed stretches, and warnings say so. Nothing is followed -> nothing is written. It does not hide the overlay behind things passing in front of the surface. A looped target is refused once the overlay runs past its first pass. Needs uv (downloads opencv on first use). Cached; when not cached yet the request is recorded (pending=true) and prepare follows the surface.",
    { id: "clip to pin (video/image/text/shape)", target: "video clip with the surface", corners: "[[x, y] x4] canvas px or %: the picture's top-left, top-right, bottom-right, bottom-left on the surface at 'at'", at: "timeline seconds the corners are given for (default: the first time both are on screen)" },
    (p, tl, a) => {
      resolve(tl);
      const f = get(tl, a.id), t = get(tl, a.target);
      if (f.id === t.id) throw new EditError("a clip can't be pinned to itself", "bad_value", "id = the overlay to pin, target = the video with the surface");
      if (!PINNABLE.has(f.type)) throw new EditError(`a ${f.type} clip cannot be pinned to corners`, "bad_type", `pin a ${[...PINNABLE].join(", ")} clip`);
      if (f.fit === "blur" || f.motion) throw new EditError(`'${f.id}' has ${f.motion ? "motion, which would move it off the surface" : "fit 'blur', which a pinned clip cannot use"}`, "unsupported", `update_clip id=${f.id} set=${f.motion ? "{motion: null}" : "{fit: 'contain'}"}, then pin_to`);
      h.refuseAttachedMagnetic(f, findClip(tl, f.id)[0], f.attach_to ?? t.id);
      if (t.type !== "video") throw new EditError(`target '${t.id}' is a ${t.type} clip; following a surface needs a video`, "bad_type");
      plainTarget(t);
      const L = layout(tl, t), { in0, speed } = srcRange(t), rate = Number(tl.settings.fps), W0 = tl.settings.width, H0 = tl.settings.height;
      const ts0 = clipStart(t), fs0 = clipStart(f), fs1 = fs0 + clipDur(f);
      const s0 = Math.max(fs0, ts0), s1 = Math.min(fs1, ts0 + clipDur(t));
      // the target's output frames both clips are on screen for: n0 <= n < n1, the frames the renderer draws
      const n0 = Math.ceil((s0 - ts0) * rate - 1e-6), n1 = Math.ceil((s1 - ts0) * rate - 1e-6), count = n1 - n0;
      if (count < 1) throw new EditError(`'${f.id}' (${fs0.toFixed(2)}-${fs1.toFixed(2)}s) does not overlap '${t.id}' in time`, "out_of_range", "move the clip over the target first");
      // past its first pass a looped target shows earlier footage again; the tracker reads the source straight through
      if (t.loop && !t.freeze && in0 + (n1 - 1) * (speed / rate) >= sourceLen(tl.assets[t.asset!], t.type) - 1e-6)
        throw new EditError(`'${t.id}' loops while '${f.id}' is on it: a surface cannot be followed across the start-over`, "unsupported", `keep '${f.id}' within the first pass of '${t.id}' (trim it), or split the target into separate clips`);
      const q = quadOf(a.corners, W0, H0), why = typeof q === "string" ? q : shapeIssue(q);
      if (typeof q === "string" || why) throw new EditError(why!, "bad_value", "the picture's top-left, top-right, bottom-right, bottom-left on the surface, as seen in preview_frame at 'at'");
      const at = a.at === undefined ? s0 : parseTime(a.at, "at");
      if (at < s0 - 1e-6 || at >= s1 - 1e-6) throw new EditError(`'at' ${at}s is outside the time both clips are on screen, ${s0.toFixed(2)}-${s1.toFixed(2)}s`, "out_of_range", "'at' must be a time where both clips are on screen");
      const nAt = Math.min(n1 - 1, Math.max(n0, Math.floor((at - ts0) * rate + 1e-6)));
      const quad = q.map(([x, y]) => canvasToSrc(tl, t, L, nAt / rate, x, y));
      const req = { ...pick(a, ["corners", "at"]), target: t.id };
      // the corners map to source pixels through the target's focus: a pending reframe of the target must land first
      if (t.pending?.auto_reframe) { ready(f, "pin_to", req, null); return pendingResult(f.id, { waiting_for: `auto_reframe ${t.id}` }); }
      let seen: { q?: Pt[]; why?: Why }[];
      if (t.freeze) { clearPending(f, "pin_to"); seen = Array.from({ length: count }, () => ({ q: quad })); } // one picture for all of the clip
      else {
        const step = speed / rate;
        const d = V.surfaceJob(absPath(p, L.a.path), { start: in0 + n0 * step, duration: count * step, at: nAt - n0, shown: in0 + (nAt + 0.5 - TIE_BIAS) * step, quad, fps: rate / speed, container_start: L.a.container_start, pre: preOf(L.a), video_start: L.a.video_start, srcW: L.a.width, srcH: L.a.height, root: root(p) });
        if (!ready(f, "pin_to", req, d)) return pendingResult(f.id);
        const res = V.readSurface(d), [from, to] = res.shot;
        // the samples are those of the shot on screen at 'at'; the frames before and after them show other shots
        const lead = from === null ? 0 : Math.max(0, V.shotFrame(from, { in0, speed, rate }) - n0);
        seen = Array.from({ length: count }, (_, i) => res.samples[i - lead] ?? { why: "shot_change" as const });
      }
      const frames = seen.map((s, i) => {
        const n = n0 + i, corners = s.q?.map(([u, v]) => srcToCanvas(tl, t, L, n / rate, u, v)) as Quad | undefined;
        const bad = corners && (shapeIssue(corners) !== null || typeof quadOf(corners, W0, H0) === "string");
        return { T: ts0 + n / rate, q: bad ? undefined : corners, why: bad ? "edge_on" as const : s.why };
      });
      const ms = (x: number) => Math.round(x * 1000) / 1000;
      const followed: { start: number; end: number }[] = [], lost: { start: number; end: number; why: Why }[] = [];
      const runs: { t: number; q: Quad }[][] = [];
      if (s0 > fs0 + 1e-6) lost.push({ start: ms(fs0), end: ms(s0), why: "target_off_screen" });
      frames.forEach((x, i) => {
        const end = i + 1 < frames.length ? frames[i + 1].T : s1, last = x.q ? followed.at(-1) : lost.at(-1);
        const joins = i > 0 && !!frames[i - 1].q === !!x.q && (x.q || (last as { why?: Why }).why === x.why);
        if (x.q) { if (joins) runs.at(-1)!.push({ t: x.T - fs0, q: x.q }); else runs.push([{ t: x.T - fs0, q: x.q }]); }
        if (joins) last!.end = ms(end);
        else if (x.q) followed.push({ start: ms(x.T), end: ms(end) });
        else lost.push({ start: ms(x.T), end: ms(end), why: x.why! });
      });
      if (fs1 > s1 + 1e-6) lost.push({ start: ms(s1), end: ms(fs1), why: "target_off_screen" });
      const report = lost.map((x) => `${x.start}-${x.end} s (${NOT_FOLLOWED[x.why]})`).join(", ");
      const out = { id: f.id, target: t.id, followed, not_followed: lost };
      if (!runs.length) return { ...out, keyframes: 0, warnings: [`the surface was not followed: ${report}. Nothing was changed on '${f.id}'`] };
      const removed = Object.entries(PLACEMENT).flatMap(([k, same]) => {
        const had = [...(f[k] != null && f[k] !== same ? [k] : []), ...(f.keyframes?.[k] != null ? [`keyframes.${k}`] : [])];
        delete f[k]; delete f.keyframes?.[k];
        return had;
      });
      // a surface that never moves by more than the tolerance gets one shape: measuring noise must not make the picture shiver
      const all = runs.flat(), mean = [0, 1, 2, 3].map((c) => [0, 1].map((ax) => all.reduce((n, x) => n + x.q[c][ax], 0) / all.length)) as Quad;
      const still = shapeIssue(mean) === null && all.every((x) => x.q.every((pt, c) => pt.every((v, ax) => Math.abs(v - mean[c][ax]) <= PIN_TOL - 0.01)));
      const keys = still ? [] : cornerTrack(runs, W0, H0);
      const kf = (f.keyframes ??= {});
      delete kf.corners; delete f.corners;
      if (still) f.corners = mean.map((pt) => pt.map((v) => Math.round(v * 100) / 100)); else kf.corners = keys;
      if (!Object.keys(kf).length) delete f.keyframes;
      if (!f.attach_to) { f.attach_to = t.id; f.offset = round6(fs0 - ts0); delete f.start; }
      return { ...out, keyframes: keys.length, attached_to: f.attach_to, ...(removed.length && { removed }), ...(lost.length && { warnings: [`not followed ${report}: '${f.id}' holds the nearest followed shape there, or glides between two followed stretches; look at those times (preview_frame), and split_clip it there to hide or re-pin that part`] }) };
    });
}

/** how far a thinned corner may lie from the one measured on its frame, canvas px in x and in y */
const PIN_TOL = 0.75;
const NOT_FOLLOWED = {
  hidden: "the surface is covered or no longer looks as it did", out_of_frame: "the surface has left the picture", no_detail: "the surface has too little detail to follow",
  shot_change: "the target shows another shot", edge_on: "the surface is seen too nearly edge-on", target_off_screen: "the target is not on screen",
} as const;
type Why = keyof typeof NOT_FOLLOWED;

/** The keys of corners measured frame by frame, as [t, quad, easing?]. Each unbroken run of frames is thinned on its own, every frame staying within
 *  PIN_TOL of what was measured; between two runs the corners glide, or hold where gliding would fold the shape. */
export function cornerTrack(runs: { t: number; q: Quad }[][], W: number, H: number): [number, Quad, "hold"?][] {
  const keys: [number, Quad, "hold"?][] = runs.flatMap((run) => {
    const series = [0, 1, 2, 3].flatMap((i) => [0, 1].map((a) => run.map((f) => f.q[i][a])));
    return V.simplify(run.map((f) => f.t), series, PIN_TOL - 0.01).map((i) => [round6(run[i].t), run[i].q.map((p) => p.map((v) => Math.round(v * 100) / 100)) as Quad] as [number, Quad, "hold"?]);
  });
  for (;;) {
    const parsed = cornerKeys(keys, W, H);
    if (typeof parsed === "string") throw new EditError(parsed, "vision_failed");
    const way = motionIssue(parsed);
    if (!way) return keys;
    keys.find((k) => k[0] === round6(way.to))![2] = "hold";
  }
}

/** Matte job for a clip with remove_background (path: the asset's absolute path). */
export function matteFor(root: string | undefined, tl: Timeline, c: Clip, path: string) {
  const a = asset(tl, c), rb = c.remove_background;
  return V.matteJob(path, { kind: a.kind, fps: a.fps, duration: a.duration, container_start: a.container_start, srcW: a.width, srcH: a.height, group: a.stream_group, pixFmt: a.pix_fmt, colorSpace: a.color_space, colorPrimaries: a.color_primaries, colorTransfer: a.color_transfer, model: typeof rb === "object" ? rb.model : undefined, root });
}

/** Matte jobs of every enabled remove_background clip (compounds included) of an absolutized timeline. */
export function mattesFor(tl: Timeline, root: string) {
  return eachHashed([...allClips(tl.tracks)].filter((c) => c.remove_background && c.enabled !== false && (c.type === "video" || c.type === "image")),
    (c) => ({ clip: c, job: matteFor(root, tl, c, tl.assets[c.asset].path) }));
}

/** The made-file job of one clip's smooth slow motion (clip.duration resolved); null when the setting has nothing to do. */
export function smoothFor(root: string | undefined, tl: Timeline, c: Clip, path: string) {
  const a = asset(tl, c), plan = smoothPlan(c, a, clipDur(c), Number(tl.settings.fps));
  return plan && { plan, job: V.smoothJob(a, path, plan, root) };
}

/** Smooth slow motion jobs of every enabled video clip with the setting that it can act on (compounds included) of an absolutized timeline. */
export function smoothsFor(tl: Timeline, root: string) {
  const at = resolve(structuredClone(tl)), length = new Map([...allClips(at.tracks)].map((c) => [c.id, clipDur(c)]));
  const wanted = [...allClips(tl.tracks)].filter((c) => c.type === "video" && c.smooth_slow_motion === true && c.enabled !== false && !smoothRefusal(c, tl.assets[c.asset]));
  return eachHashed(wanted, (c) => {
    const made = smoothFor(root, tl, { ...c, duration: length.get(c.id)! }, tl.assets[c.asset].path);
    return made && { clip: c, ...made };
  }).filter((x) => x !== null);
}

/** Point every smooth_slow_motion clip at its made file (`_smooth`, never saved). A clip whose file is not there yet gets null: it draws the source's
 *  own frames. Returns those ids. */
function linkSmooth(tl: Timeline, root: string) {
  for (const c of allClips(tl.tracks)) delete c._smooth; // this is the only source of `_smooth`
  return smoothsFor(tl, root).filter(({ clip, plan, job }) => {
    if (!V.isReady(job)) { clip._smooth = null; return true; }
    const j = job.job as unknown as SmoothJob, fps = (j.rate[0] * j.factor) / j.rate[1], made = j.convert || j.rgb;
    const a = tl.assets[clip.asset], tag = (name: string) => (made ? "bt709" : String(a[name] ?? "unknown"));
    clip._smooth = { path: job.file, from: plan.from, fps, seconds: (plan.frames * plan.factor) / fps,
      facts: { container_start: 0, video_start: 0, format: "mov,mp4,m4a,3gp,3g2,mj2", reorder: 0, pix_fmt: j.pix_fmt, color_space: tag("color_space"), color_primaries: tag("color_primaries"), color_transfer: tag("color_transfer") } };
    return false;
  }).map(({ clip }) => clip.id);
}
/** What an op that turns smooth_slow_motion on answers (the clip resolved): refused where the setting can do nothing, else what prepare will make,
 *  roughly how long it takes on one core and how large the file is, and what to look at. Reads no file: add_clip and update_clip have changed the
 *  timeline by now, and an op that stopped to hash would run again on top of that. */
export function smoothReport(p: Project | null, tl: Timeline, c: Clip): Dict {
  if (c.type !== "video") throw new EditError(`'${c.id}' is a ${c.type} clip; smooth slow motion needs a video clip`, "bad_type", "pass the id of a video clip");
  const a = asset(tl, c), fps = Number(tl.settings.fps), why = smoothRefusal(c, a) ?? smoothIdle(c, a, fps);
  if (why) throw new EditError(`smooth slow motion cannot be used on '${c.id}': ${{ ...SMOOTH_REFUSALS, ...SMOOTH_IDLE }[why]}`, "bad_value", "slow the clip down first (update_clip speed=0.5 or a speed ramp), or leave smooth_slow_motion off", ".smooth_slow_motion");
  requireMakeable(a.width, a.height);
  const plan = smoothPlan(c, a, clipDur(c), fps)!, frames = plan.frames * plan.factor, estimate = smoothEstimate(a.width, a.height, frames);
  let ready = false; // known only when the source is hashed already; else the frames are reported as still to make, and prepare finds them
  try { ready = V.isReady(smoothFor(p?.root, tl, c, absPath(p, a.path))!.job); }
  catch (e) { if (!(e instanceof NeedsHash)) throw e; }
  return { smooth_slow_motion: true, source_frames: plan.frames, made_frames: frames, check: SMOOTH_WARNING,
    ...(ready ? {} : { pending: true, estimate_seconds: estimate.seconds, estimate_mb: estimate.mb, hint: PREPARE_HINT }) };
}

/** Stem jobs of every enabled clip with a stem whose sound is heard (compounds included) of an absolutized timeline. */
export function stemsFor(tl: Timeline, root: string) {
  return eachHashed([...allClips(tl.tracks)].filter((c) => c.stem && c.enabled !== false && hasSound(c, tl.assets)),
    (c) => ({ clip: c, job: V.stemsJob(tl.assets[c.asset].path, { duration: tl.assets[c.asset].duration, root, model: c.stem_model }) }));
}

/** Sound prep on an absolutized copy: point every clip with a stem at its stem file (`_stem`, never saved; any other `_stem` is dropped). Returns the ids still missing one
 *  that the mix plays (a muted track or compound, or a gain of 0, needs none). */
function linkStems(tl: Timeline, root: string) {
  for (const c of allClips(tl.tracks)) delete c._stem; // this is the only source of `_stem`
  const jobs = stemsFor(tl, root);
  const heard = new Set(jobs.length ? audioSources(resolve(structuredClone(tl))).map((s) => s.clip.id) : []);
  return jobs.filter(({ clip, job }) => {
    if (!V.isReady(job)) return heard.has(clip.id);
    clip._stem = V.stemFile(job, clip.stem);
    return false;
  }).map(({ clip }) => clip.id);
}
const stemsMissing = (ids: string[]) => ids.map((id) => `separate_audio ${id} (stems missing)`);

/** For outputs that mix sound only (audio renders, audio_check): stems linked, not_prepared while one is missing; mattes and vision requests are not needed. */
export function attachStems(tl: Timeline, root: string) {
  const stems = linkStems(tl, root);
  if (stems.length) throw new EditError(`not prepared: ${stemsMissing(stems).join(", ")}`, "not_prepared", PREPARE_HINT, undefined, { mattes: [], stems, pending: [] });
  return tl;
}

/** Render prep on an absolutized copy: point every remove_background clip at its matte (`_matte`, never saved; any other `_matte` is dropped). Fails fast
 *  with not_prepared while a matte is missing or a vision request is pending, instead of computing inside a preview. */
export function attachPrepared(tl: Timeline, root: string, final = false) {
  for (const c of allClips(tl.tracks)) delete c._matte; // this is the only source of `_matte`: a hand-set one is never drawn
  const mattes = mattesFor(tl, root).filter(({ clip, job }) => {
    if (!V.isReady(job)) return true;
    clip._matte = { path: job.file, w: job.w, h: job.h };
    return false;
  }).map(({ clip }) => clip.id);
  const stems = linkStems(tl, root), smooth = linkSmooth(tl, root), slow = final ? smooth : [];
  const pending = [...allClips(tl.tracks)].flatMap((c) => Object.keys(c.pending ?? {}).map((op) => `${op} ${c.id}`));
  if (mattes.length || stems.length || slow.length || pending.length)
    throw new EditError(`not prepared: ${[...mattes.map((id) => `remove_background ${id} (matte missing)`), ...stemsMissing(stems), ...slow.map((id) => `smooth_slow_motion ${id} (frames missing)`), ...pending.map((x) => `${x} (pending)`)].join(", ")}`,
      "not_prepared", PREPARE_HINT, undefined, { mattes, stems, smooth: slow, pending });
  return tl;
}
