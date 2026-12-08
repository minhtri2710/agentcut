// Visual self-checks: dense frame strips around transitions / a time window, and an editorial review (lint) with times.
import { createCanvas } from "@napi-rs/canvas";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import * as AN from "./analyze.ts";
import { loadDarkMemo, saveDarkMemo } from "./cache.ts";
import { ffmpegVersion, HWACCEL, HW_DECODE_MIN, type FrameSource } from "./media.ts";
import {
  type Clip, clipDur, clipEnd, clipStart, EditError, type Issue, normAnim, PAIR, parseTime, playsFrom, resolve, TEXTY, type Timeline, totalDuration, type Track,
} from "./model.ts";
import { hwDecodeWorks, type Layer, refuseJpegSize, Renderer, renderTiles, reviewScale, tileSize } from "./render.ts";
import { cachedFaces } from "./ops-vision.ts";
import { rememberReview, reviewSuggestions } from "./review-memory.ts";
import { reviewPacing } from "./review-pacing.ts";
import { readReviewFile, reviewFrames, reviewFrameKey, writeReviewFile } from "./review-visual.ts";
import { safeZones } from "./safe.ts";
import { VERSION } from "./version.ts";

const r3 = (x: number) => +x.toFixed(3);
const visual = (tl: Timeline) => tl.tracks.filter((t) => !t.hidden && (t.kind ?? "video") !== "audio");

// ------------------------------------------------------------------ motion strips
export interface Window { label: string; start: number; end: number }

/** Every transition on a visual track: the overlap plus `pad` s either side. tl must be resolved. */
export function transitionWindows(tl: Timeline, pad = 0.15): Window[] {
  const out: Window[] = [];
  for (const tr of visual(tl)) tr.clips.forEach((c, i) => {
    const from = c.transition ? playsFrom(tr, i, PAIR) : null, spec = from ? normAnim(c.transition, 0.5) : null;
    if (!spec || !from) return;
    const d = Math.min(spec.duration, clipDur(c), clipDur(from)), s = clipStart(c);
    out.push({ label: `${spec.type} ${from.id} -> ${c.id} (${tr.id})`, start: s - pad, end: s + d + pad });
  });
  return out.sort((a, b) => a.start - b.start);
}

/** One strip (row of `frames` time-labelled frames) per window; rows are paged `perImage` to an image. tl absolutized. */
export async function motionStrips(tl: Timeline, root: string, windows: Window[], o: { frames?: number; tileWidth?: number; perImage?: number } = {}) {
  resolve(tl);
  const T = totalDuration(tl), fps = Number(tl.settings.fps) || 30;
  const n = o.frames ?? 10; // api.motion refuses a count outside 2..24
  const ws = windows.map((w) => ({ ...w, start: Math.max(0, w.start), end: Math.min(T, w.end) })).filter((w) => w.end > w.start);
  if (!ws.length) throw new EditError("no time window to inspect", "empty", "the timeline has no transitions: pass start/end (or times) to inspect a range");
  const times = ws.map((w) => Array.from({ length: n }, (_, i) => +Math.min(w.start + ((w.end - w.start) * i) / (n - 1), T - 1 / fps).toFixed(3)));
  const tileW = o.tileWidth ?? Math.max(80, Math.min(320, Math.floor(1800 / n))), gap = 3, head = 20, per = Math.max(1, o.perImage ?? 6), rowsMax = Math.min(per, ws.length);
  refuseJpegSize("a motion image", tileW, (w) => { const t = tileSize(tl, w); return [n * t.W + (n - 1) * gap, rowsMax * (head + t.H + gap)]; }, { width: ["fewer frames"], height: [] });
  const tiles = await renderTiles(tl, root, times.flat(), tileW);
  const tw = tiles[0].width, th = tiles[0].height;
  const images: Buffer[] = [];
  for (let p = 0; p < ws.length; p += per) {
    const rows = ws.slice(p, p + per);
    const cv = createCanvas(n * tw + (n - 1) * gap, rows.length * (head + th + gap)), ctx = cv.getContext("2d");
    ctx.fillStyle = "#1e1e1e"; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.font = "600 13px Menlo, Consolas, monospace";
    rows.forEach((w, r) => {
      const y = r * (head + th + gap);
      ctx.fillStyle = "#ffd600"; ctx.fillText(`${w.label}  ${w.start.toFixed(2)}-${w.end.toFixed(2)}s  (${((w.end - w.start) / (n - 1)).toFixed(3)}s/frame)`, 4, y + 15);
      for (let i = 0; i < n; i++) ctx.drawImage(tiles[(p + r) * n + i], i * (tw + gap), y + head);
    });
    images.push(cv.encodeSync("jpeg", 85));
  }
  return { images, strips: ws.map((w, i) => ({ label: w.label, start: r3(w.start), end: r3(w.end), times: times[i] })) };
}

// ------------------------------------------------------------------ review
export interface ReviewOpts {
  beats?: number[] | "music"; minShot?: number; maxShot?: number; cps?: number; black?: boolean; contrast?: boolean; issues?: Issue[]; signal?: AbortSignal;
  progress?: (done: number, total: number) => void; // black-frame samples taken of all to take
  stats?: ScanStats; // filled with how the black-frame samples were answered
}
export interface Finding {
  type: string; t: number; end?: number; id?: string; text_ids?: string[]; message: string; hint?: string; wpm?: number; ratio?: number;
  picture_id?: string;
  caption_page_words?: string[];
  caption_page_key?: string;
  evidence?: { clip_id: string | null; t: number; path: string | null; kind: "preview" | "crop" };
  fix?: { op: string; id: string; start: number; end: number };
}

/** Beat times on the timeline: explicit list, "music" (analyse the music-role tracks' clips), else markers named beat*. */
async function timelineBeats(tl: Timeline, b: ReviewOpts["beats"], signal?: AbortSignal): Promise<{ beats: number[]; from: string }> {
  if (Array.isArray(b)) return { beats: b.map(Number).sort((x, y) => x - y), from: "option" };
  if (b === "music") {
    const out: number[] = [];
    for (const tr of tl.tracks) if (tr.role === "music" && !tr.muted) for (const c of tr.clips) {
      const a = tl.assets[c.asset];
      if (!a || c.type !== "audio" && c.type !== "video") continue;
      const cin = parseTime(c.in ?? 0), sp = Number(c.speed ?? 1) || 1, s = clipStart(c), e = clipEnd(c);
      for (const x of (await AN.beats(a.path, signal)).beats) { const t = s + (x - cin) / sp; if (t >= s - 1e-6 && t <= e + 1e-6) out.push(t); }
    }
    if (!out.length) throw new EditError("no beats found on music tracks", "no_beats", "add music (track role=music) or pass beats as a list of timeline seconds");
    return { beats: out.sort((x, y) => x - y), from: "music" };
  }
  return { beats: (tl.markers ?? []).filter((m) => /^beat/i.test(String(m.label ?? ""))).map((m) => Number(m.t)).sort((x, y) => x - y), from: "markers" };
}

/** Review a resolved, absolutized timeline. Returns findings sorted by time. */
export async function review(tl: Timeline, root: string, o: ReviewOpts = {}) {
  o.signal?.throwIfAborted();
  resolve(tl);
  const W = tl.settings.width, H = tl.settings.height, T = totalDuration(tl), fps = Number(tl.settings.fps) || 30;
  const out: Finding[] = [];
  const at = new Map<string, Clip>();
  for (const tr of tl.tracks) for (const c of tr.clips) at.set(c.id, c);

  // validation warnings/errors (incl. clips needing more source than the media has) - reused, not re-checked
  for (const i of o.issues ?? []) {
    if (i.level === "info") continue;
    const id = /<([^>]+)>/.exec(i.path)?.[1], c = id ? at.get(id) : undefined;
    out.push({ type: `validation_${i.level}`, t: c ? r3(clipStart(c)) : 0, id, message: `${i.path}: ${i.message}`, hint: i.hint });
  }

  // shots on the primary storyline
  const portrait = H > W, minShot = o.minShot ?? 0.4, maxShot = o.maxShot ?? (portrait ? 6 : 12);
  const main = visual(tl).find((t) => t.magnetic);
  const shots = (main?.clips ?? []).filter((c) => c.enabled !== false && c.type !== "gap");
  for (const c of shots) {
    const d = clipDur(c);
    if (d < minShot) out.push({ type: "shot_too_short", t: r3(clipStart(c)), end: r3(clipEnd(c)), id: c.id, message: `${c.id} is on screen ${d.toFixed(2)}s (< ${minShot}s): reads as a flash frame`, hint: "lengthen it, or remove it (remove_clip)" });
    if (d > maxShot) out.push({ type: "shot_too_long", t: r3(clipStart(c)), end: r3(clipEnd(c)), id: c.id, message: `${c.id} holds ${d.toFixed(1)}s (> ${maxShot}s)`, hint: "split it (split_clip) or trim it; add motion (ken_burns) if it must stay" });
  }

  // cuts vs beats
  const { beats, from } = await timelineBeats(tl, o.beats, o.signal);
  if (beats.length >= 2 && main) {
    const tol = Math.max(1.5 / fps, 0.05);
    main.clips.slice(1).forEach((c) => {
      const t = clipStart(c);
      if (t < beats[0] - tol || t > beats[beats.length - 1] + tol) return;
      const near = beats.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b), beats[0]);
      if (Math.abs(near - t) > tol) out.push({ type: "cut_off_beat", t: r3(t), id: c.id, message: `cut into ${c.id} at ${t.toFixed(2)}s is ${((t - near) * 1000).toFixed(0)} ms from the beat at ${near.toFixed(2)}s`, hint: "snap_to_beats, or roll_edit the cut onto the beat" });
    });
  }

  // text: reading time + safe area (boxes measured by the renderer's own layout at a small scale)
  const cps = o.cps ?? 15;
  const r = new Renderer(structuredClone(tl), root, reviewScale(W));
  try {
    const z = safeZones(W, H), [sx, sy, sw, sh] = z.title, tol = Math.max(0.5, 1 / r.k); // the preview is drawn at scale k with its height rounded to an even size: a box edge is known to one preview pixel
    const texts = r.layers.filter((L) => TEXTY.has(L.type));
    for (const L of texts) {
      o.signal?.throwIfAborted();
      const c = L.c;
      if (L.type === "text") {
        const chars = [...String(c.text ?? "").replace(/\s+/g, " ").trim()].length, need = Math.max(1, chars / cps);
        if (L.dur < need) out.push({ type: "text_too_short", t: r3(L.start), end: r3(L.end), id: c.id, message: `"${String(c.text).slice(0, 40)}" (${chars} chars) is on screen ${L.dur.toFixed(2)}s; needs ~${need.toFixed(1)}s at ${cps} chars/s`, hint: `update_clip ${c.id} set duration=${need.toFixed(1)} (or shorten the text)` });
      }
      for (const t of probeTimes(L)) {
        const b = await r.layoutBox(L, t);
        if (!b) continue;
        const [x, y, w, h] = b.map((v) => v / r.k);
        const where: string[] = [], yIn = y >= sy - tol && y + h <= sy + sh + tol;
        if (x < sx - tol || !yIn || x + w > sx + sw + tol) where.push("outside the title-safe area (5% inset)");
        const hits = z.ui.filter(([, ux, uy, uw, uh]) => x < ux + uw - tol && x + w > ux + tol && y < uy + uh - tol && y + h > uy + tol);
        for (const [name] of hits) where.push(`under the ${name}`);
        if (where.length) {
          // a centred box flagged only across (title-safe sides, side zones) is too wide: moving it does not help
          const wide = Math.abs(x + w / 2 - W / 2) <= tol && yIn && hits.every(([, , , uw]) => uw < W);
          const fit = Math.floor(2 * (Math.min(sx + sw, ...hits.map(([, ux]) => ux)) - W / 2) - L.ring(c.highlight_bg)); // the box adds its ring to the wrap width
          const hint = wide ? `the box is centred and too wide: set max_width to at most ${fit}px (or shrink font_size); check with preview_frame guides=true`
            : "move it toward the centre (position/margin or y: \"40%\"-\"75%\"), shrink font_size/max_width; check with preview_frame guides=true";
          out.push({ type: "text_unsafe", t: r3(L.start + t), id: c.id, message: `${c.id} box [${[x, y, w, h].map(Math.round).join(", ")}] is ${where.join(" and ")}`, hint });
          break;
        }
      }
    }
    const { uncheckedPairs, ...faceChecks } = await textOverFaces(tl, root, r, texts, out, o.signal);
    const key = reviewFrameKey(r);
    const pacing = reviewPacing(tl, root, out);
    const black = o.black !== false && T > 0 ? reviewedBlackRuns(r, T, fps, o, key) : Promise.resolve([]);
    const visual = reviewFrames(r, out, o.contrast !== false, black, key, o.signal);
    const [result] = await Promise.allSettled([visual, black]); // reap both compositors even if either fails
    if (result.status === "rejected") throw result.reason;
    const { written, checked, visibleCaptionWords, ...contrast } = result.value;
    o.signal?.throwIfAborted();
    out.sort((a, b) => a.t - b.t);
    const counts: Record<string, number> = {};
    for (const f of out) counts[f.type] = (counts[f.type] ?? 0) + 1;
    const diff = rememberReview(tl, root, o, out, checked, visibleCaptionWords, new Set(pacing.map((p) => p.clip_id)), uncheckedPairs);
    return { revision: tl.revision, clean: !out.length, findings: out, counts, diff, suggestions: reviewSuggestions(tl, root, T, diff), pacing, written,
      checked: { duration: r3(T), shots: shots.length, beats: beats.length ? `${beats.length} (${from})` : "none known", black_frames: o.black !== false,
        faces: faceChecks, contrast: { ...contrast, enabled: o.contrast !== false } } };
  } finally { await r.close(); }
}

const BLACK_STEP = 0.2;

async function reviewedBlackRuns(r: Renderer, duration: number, fps: number, o: ReviewOpts, key?: string) {
  if (!key || o.stats) return blackRuns(r.tl, r.root, duration, fps, o);
  const file = join(r.root, ".agentcut", "cache", "review-black.json");
  const cached = readReviewFile<{ key: string; findings: Finding[] }>(r.root, file);
  if (cached?.key === key && Array.isArray(cached.findings)) {
    if (o.progress) {
      const total = Math.ceil((duration - 1e-6) / BLACK_STEP);
      for (let n = 1; n <= total; n++) { o.signal?.throwIfAborted(); o.progress(n, total); }
    }
    o.signal?.throwIfAborted();
    return cached.findings;
  }
  const findings = await blackRuns(r.tl, r.root, duration, fps, o);
  o.signal?.throwIfAborted();
  if (key === reviewFrameKey(r)) writeReviewFile(r.root, file, JSON.stringify({ key, findings }));
  return findings;
}

/** A text box is reported over a face when their overlap is at least this share of the smaller box (a small label inside the face counts,
 *  and so does a wide band across its chin). */
const FACE_COVER = 0.25;

/** text_over_face: text and captions boxes over the largest face of a picture clip drawn below them (on a lower track), read from cached subject
 *  analyses only. Returns how many picture clips were checked and which could not be (no cached analysis, or a layout vision ops cannot map). */
async function textOverFaces(tl: Timeline, root: string, r: Renderer, texts: Layer[], out: Finding[], signal?: AbortSignal) {
  const trackOf = new Map<string, number>();
  tl.tracks.forEach((tr, i) => { for (const c of tr.clips) trackOf.set(c.id, i); });
  const faces = new Map<string, ReturnType<typeof cachedFaces>>(), unchecked: { id: string; reason: string }[] = [];
  const uncheckedPairs = new Map<string, Set<string>>();
  for (const L of texts) {
    const ti = trackOf.get(L.c.id);
    if (ti === undefined) continue; // inside a compound
    for (const tr of visual({ ...tl, tracks: tl.tracks.slice(0, ti) })) {
      for (const u of tr.clips) {
        if ((u.type !== "video" && u.type !== "image") || u.enabled === false) continue;
        const a = Math.max(L.start, clipStart(u)), b = Math.min(L.end, clipEnd(u));
        if (b - a <= 0) continue;
        if (!faces.has(u.id)) {
          const f = cachedFaces(root, tl, u);
          faces.set(u.id, f);
          if ("unchecked" in f) unchecked.push({ id: u.id, reason: f.unchecked });
        }
        const f = faces.get(u.id)!;
        if ("unchecked" in f) {
          if (!uncheckedPairs.has(L.c.id)) uncheckedPairs.set(L.c.id, new Set());
          uncheckedPairs.get(L.c.id)!.add(u.id);
          continue;
        }
        const hits: { T: number; share: number }[] = [];
        for (let T = a + f.step / 2; T < b; T += f.step) {
          signal?.throwIfAborted();
          const fb = f.at(T);
            if (!fb) continue;
          const tb = await r.layoutBox(L, T - L.start);
          if (!tb) continue;
          const [x, y, w, h] = tb.map((v) => v / r.k);
          const ix = Math.min(x + w, fb[0] + fb[2]) - Math.max(x, fb[0]), iy = Math.min(y + h, fb[1] + fb[3]) - Math.max(y, fb[1]);
          const inter = ix > 0 && iy > 0 ? ix * iy : 0;
          if (inter >= FACE_COVER * Math.min(w * h, fb[2] * fb[3])) hits.push({ T, share: inter / (fb[2] * fb[3]) });
        }
        if (!hits.length) continue;
        const t0 = hits[0].T, t1 = hits[hits.length - 1].T, most = Math.max(...hits.map((h) => h.share));
        out.push({ type: "text_over_face", t: r3(t0), end: r3(t1), id: L.c.id, picture_id: u.id, message: `${L.c.id} covers up to ${Math.round(most * 100)}% of the face in ${u.id} (${t0.toFixed(2)}-${t1.toFixed(2)}s)`,
          hint: `move ${L.c.id} off the face (y / position / margin), or shorten it; check with preview_frame at ${t0.toFixed(2)}` });
      }
    }
  }
  return { clips: [...faces.values()].filter((f) => !("unchecked" in f)).length, ...(unchecked.length && { unchecked }), uncheckedPairs };
}

/** clip-local times at which a text layer's box is measured: middle (text), each caption page start */
function probeTimes(L: Layer): number[] {
  if (L.type !== "captions") return [L.dur / 2];
  return L.pages.slice(0, 40).map((pg) => Math.max(0, L.words[pg[0]].start) + 0.15).filter((t) => t < L.dur);
}

/** Clip fields a plain video clip may carry: none moves, scales, fades, masks or draws over the picture, so a sample the clip is on top of
 *  is its source frame as decoded. Any other field (a new one included) sends the clip through the renderer. */
const PLAIN_KEYS = new Set(["id", "type", "name", "start", "duration", "enabled", "note", "group", "preset", "until_end", "end_at", "attach_to", "offset", "match_duration", "end_offset",
  "asset", "src", "in", "transition", "volume", "muted", "fade_in", "fade_out", "denoise", "eq", "compressor", "pan", "pitch", "normalize", "fit", "focus", "crop", "filters", "color", "speed", "keyframes"]);
/** Filters that look at one frame alone (the others look at earlier frames, at a file, or key out alpha). */
const PLAIN_FILTERS = new Set(["eq", "blur", "sharpen", "grayscale", "vignette", "hflip", "vflip"]);
const BRIGHT = 24, DARK = 0.03; // a pixel is bright above this luma; a picture is dark when fewer than this fraction is

export interface ScanStats { frames: number; memo: number; read: number; rendered: number } // frames decoded for the memo; samples answered by the memo, by a read of this scan, by the renderer

const brightCount = (px: ArrayLike<number>) => {
  let bright = 0;
  for (let i = 0; i < px.length; i += 4) if (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] > BRIGHT) bright++;
  return bright;
};

/** What a plain clip's samples share with other clips: `base` is the source frame (at the timeline rate) its in-point sits on, `phase` how far past it. */
interface Plain { layer: Layer; src: FrameSource; key: string; base: number; file: string; mtime: number; size: number }
interface Group { key: string; owner: Plain; memo: Map<number, number>; want: Map<number, number[]> } // want: frame -> the samples that need it

/** The raw-copy fast path of Renderer.frame, seen from outside: the clip is the whole picture wherever it is the top layer and no transition runs. Null: render it. */
function plainOf(L: Layer, r: Renderer): Plain | null {
  const c = L.c, a = L.asset;
  if (L.type !== "video" || a?.kind !== "video" || a.format === "concat" || !L.opaque || (c.fit ?? "cover") !== "cover" && c.fit !== "fill") return null;
  if (Object.keys(c).some((k) => !PLAIN_KEYS.has(k)) || Number(c.speed ?? 1) !== 1) return null;
  if (Object.keys(c.keyframes ?? {}).some((k) => k !== "volume") || (c.filters ?? []).some((f: any) => !PLAIN_FILTERS.has(typeof f === "string" ? f : f?.type))) return null;
  const path = r.path(a.path), st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  const x = parseTime(c.in ?? 0) * r.fps, near = Math.round(x), phase = Math.abs(x - near) < 1e-6 ? 0 : x - Math.floor(x);
  const src = L.media(), base = phase ? Math.floor(x) : near;
  return { layer: L, src, base, file: path, mtime: st.mtimeMs, size: st.size, key: JSON.stringify([path, st.size, st.mtimeMs, src.pixelKey, r.W, r.H, phase.toFixed(5)]) };
}

/** [id, start, end] of the text and captions clips that are drawn on the timeline. A compound's nested clips are mapped through its in-point and speed (as Layer.subT) and cut to the compound's own span. */
function textSpans(tracks: Track[], map: (u: number) => number, lo: number, hi: number): [string, number, number][] {
  const out: [string, number, number][] = [];
  for (const tr of tracks) if (!tr.hidden && (tr.kind ?? "video") !== "audio") for (const c of tr.clips) {
    if (c.enabled === false) continue;
    const s = clipStart(c), e = clipEnd(c);
    if (TEXTY.has(c.type)) out.push([c.id, Math.max(lo, map(s)), Math.min(hi, map(e))]);
    else if (c.type === "compound" && Array.isArray(c.tracks)) {
      const i = parseTime(c.in ?? 0), v = Number(c.speed ?? 1) || 1;
      out.push(...textSpans(c.tracks, (u) => map(s + (u - i) / v), Math.max(lo, map(s)), Math.min(hi, map(e))));
    }
  }
  return out;
}

/** Seconds from the layer's start during which its own transition runs. */
const transitionLen = (L: Layer) => { const s = L.prev ? normAnim(L.c.transition, 0.5) : null; return s ? Math.min(s.duration, L.dur, L.prev!.dur) : 0; };

function compositeKey(r: Renderer, times: number[], drawn: number[]): string | undefined {
  const files = new Map<string, number[]>(), assets = new Map<string, Timeline["assets"][string]>();
  const addFile = (path: string) => {
    if (files.has(path)) return true;
    try {
      const st = statSync(path, { throwIfNoEntry: false });
      if (!st?.isFile()) return false;
      files.set(path, [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]);
      return true;
    } catch { return false; }
  };
  const eligible = (tracks: Track[]): boolean => visual({ ...r.tl, tracks }).every((tr) => tr.clips.every((c) => {
    if (c.enabled === false) return true;
    // Lottie can read external images and fonts; hardware decoders can fall back mid-scan.
    if (c.type === "lottie") return false;
    if (c.type === "compound") return eligible(c.tracks ?? []);
    if (c.type !== "video" && c.type !== "image") return true;
    const a = r.tl.assets[c.asset], m = c._matte;
    if (!a || a.format === "concat" || (HWACCEL && c.type === "video" && (m?.w ?? a.width ?? 0) * (m?.h ?? a.height ?? 0) >= HW_DECODE_MIN)) return false;
    assets.set(c.asset, a);
    return addFile(r.path(a.path)) && (!m || addFile(m.path)) &&
      (c.filters ?? []).every((f: any) => f?.type !== "lut" || addFile(f.path));
  }));
  if (!eligible(r.tl.tracks)) return;
  const data = [VERSION, process.platform, process.arch, assets.size ? ffmpegVersion() : null,
    r.W, r.H, r.tl.settings, r.tl.tracks, [...assets], [...files], times, drawn];
  return `composite-dark-v1:${createHash("sha256").update(JSON.stringify(data)).digest("hex")}`;
}

/**
 * Black stretches: the composite is sampled every 0.2 s at 64 px; a sample is dark when under 3% of its pixels are bright.
 * Text and captions layers are left out of the composite (Renderer skipText), so a stretch is judged on the picture under them; a stretch a text
 * clip overlaps is reported as the footage under the text, with the clips' ids. A clip after a text clip on its track shows alone through its transition.
 * A sample whose top layer is a plain clip is that clip's source frame, so its brightness comes from the frame number under the key of
 * `plainOf`: it is remembered in the project cache (cache.ts, one file per key), and the frames a scan still needs are read once per
 * source in source order, whatever the clips that show them. Other samples use a separate memo for the resolved composite.
 */
async function blackRuns(tl: Timeline, root: string, T: number, fps: number, o: ReviewOpts): Promise<Finding[]> {
  await hwDecodeWorks(tl); // before the keys are taken: a key names the decoder, and one that fell back at its first read would never be saved
  const step = BLACK_STEP, r = new Renderer(structuredClone(tl), root, Math.min(1, 64 / tl.settings.width), true);
  const dips: [number, number][] = [];
  for (const tr of visual(tl)) tr.clips.forEach((c, i) => {
    const s = c.transition && playsFrom(tr, i, PAIR) ? normAnim(c.transition, 0.5) : null;
    if (s && s.type === "dip_black") dips.push([clipStart(c), clipStart(c) + s.duration]);
  });
  const times: number[] = [];
  for (let t = 0; t < T - 1e-6; t += step) times.push(t);
  const tts = times.map((t) => Math.min(t, T - 1 / fps)), total = tts.length, dim = r.W * r.H;
  const dark: boolean[] = new Array(total).fill(false), stats = Object.assign(o.stats ?? ({} as ScanStats), { frames: 0, memo: 0, read: 0, rendered: 0 });
  let done = 0;
  const resolved = (n: number, bright: number) => { dark[n] = bright / dim < DARK; o.progress?.(++done, total); };
  const plains = new Map<Layer, Plain | null>(), groups = new Map<string, Group>(), drawn: number[] = [];
  try {
    // which samples are a plain clip's frame, and which frame; the rest are drawn
    for (const [n, tt] of tts.entries()) {
      const live = r.live(tt), L = live.at(-1), p = L && !tl.settings.effects?.length ? (plains.has(L) ? plains.get(L)! : plains.set(L, plainOf(L, r)).get(L)!) : null;
      if (!L || !p) { drawn.push(n); continue; }
      const t = tt - L.start, own = transitionLen(L);
      if (own > 0 && t < own + 1e-6 || L.next.some((nx) => { const d = transitionLen(nx); return d > 0 && tt >= nx.start - 1e-6 && tt < nx.start + d + 1e-6; })) { drawn.push(n); continue; }
      const g = groups.get(p.key) ?? groups.set(p.key, { key: p.key, owner: p, memo: loadDarkMemo(root, p.key), want: new Map() }).get(p.key)!;
      if (p.base < g.owner.base) g.owner = p;
      const j = p.base + Math.max(0, Math.round(t * r.fps));
      if (g.memo.has(j)) { o.signal?.throwIfAborted(); stats.memo++; resolved(n, g.memo.get(j)!); } else g.want.set(j, [...(g.want.get(j) ?? []), n]);
    }
    for (const g of groups.values()) {
      if (!g.want.size) continue;
      const { layer, src, base, file, size, mtime } = g.owner, js = [...g.want.keys()].sort((a, b) => a - b), pk = src.pixelKey;
      const gap = Math.max(4, 5 * r.fps); // frames: a gap up to this is read through; a longer one is seeked over (a heuristic; measured: 45-frame reads at 1080p, seek included, at 0.11-0.35 s, and about 1.3 ms a frame once streaming)
      for (let i = 0, hi = 0; i < js.length; i = hi + 1) {
        for (hi = i; hi + 1 < js.length && js[hi + 1] - js[hi] <= gap; hi++);
        for (let j = js[i]; j <= js[hi]; j++) {
          o.signal?.throwIfAborted();
          const bright = brightCount(await src.readAt((j - base) / r.fps));
          g.memo.set(j, bright); stats.frames++;
          for (const n of g.want.get(j) ?? []) { stats.read++; resolved(n, bright); }
        }
      }
      await layer.close(); // through the layer: a closed source starts no decoder, so a sample drawn later reads a fresh one
      const now = statSync(file, { throwIfNoEntry: false });
      if (now?.size === size && now.mtimeMs === mtime && src.pixelKey === pk) saveDarkMemo(root, g.key, g.memo); // a file that changed while it was read, or a decoder that fell back, is not that key's
    }
    if (drawn.length) {
      const key = compositeKey(r, tts, drawn);
      const memo = key ? loadDarkMemo(root, key) : new Map<number, number>();
      // A partial memo must not change the sequence of reads through the compositor.
      if (drawn.every((n) => (memo.get(n) ?? Infinity) <= dim)) {
        for (const n of drawn) { o.signal?.throwIfAborted(); stats.memo++; resolved(n, memo.get(n)!); }
      } else {
        memo.clear();
        if (drawn.length <= 128) {
          const times = drawn.map((n) => tts[n]);
          for (const L of r.layers) L.reviewSamples(times);
        }
        for (const n of drawn) {
          o.signal?.throwIfAborted();
          await r.frame(tts[n]);
          stats.rendered++;
          const bright = brightCount(r.pixels());
          memo.set(n, bright);
          resolved(n, bright);
        }
        if (key && key === compositeKey(r, tts, drawn)) saveDarkMemo(root, key, memo);
      }
    }
  } finally { await r.close(); }
  const black = tts.filter((tt, n) => dark[n] && !dips.some(([a, b]) => tt >= a - 1e-6 && tt <= b + 1e-6));
  const out: Finding[] = [], texts = textSpans(tl.tracks, (u) => u, 0, T);
  for (let i = 0; i < black.length; i++) {
    let j = i;
    while (j + 1 < black.length && black[j + 1] - black[j] < step * 1.5) j++;
    // shortcut: needs >= 2 consecutive dark samples (>= ~0.2-0.4 s); a single one is usually a fade's darkest frame
    if (j > i) {
      const a = black[i], b = Math.min(T, black[j] + step), over = texts.filter(([, s, e]) => s < b - 1e-6 && e > a + 1e-6).map(([id]) => id);
      const hint = "a gap with nothing below it, a clip past its media, or a dark source: fill it or check the clip there";
      out.push(over.length
        ? { type: "black_frames", t: r3(a), end: r3(b), text_ids: over, message: `the footage under the text is black from ~${a.toFixed(1)}s to ~${b.toFixed(1)}s`, hint: `${hint}, or a title card on black, which is fine as it is` }
        : { type: "black_frames", t: r3(a), end: r3(b), message: `the picture is black from ~${a.toFixed(1)}s to ~${b.toFixed(1)}s`, hint });
    }
    i = j;
  }
  return out;
}
