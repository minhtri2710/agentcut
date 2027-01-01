// Subject-aware text placement (suggest_layout): where each text or captions clip can sit so it stays clear of the subject below it, of regions the
// person protects and of the app UI, on a background it can be read against, and in one place for the whole clip. Reads what is measured and cached:
// the renderer's own text boxes, the cached subject analyses (ops-vision cachedSubject: a face box or a saliency point per sample; nothing is computed
// here, never per frame) and the picture's own luminance under the box. Writes nothing: the result is a batch of update_clip ops to apply (one undo step).
import { type Canvas, createCanvas } from "@napi-rs/canvas";
import { type Clip, clipEnd, clipStart, EditError, parseColor, TEXTY, type Timeline } from "./model.ts";
import { cachedSubject, type SubjectAt } from "./ops-vision.ts";
import { withHashes } from "./file-hash.ts";
import { type Layer, Renderer } from "./render.ts";
import { toLinear } from "./color.ts";
import { overFace, overlap as inter, reviewScale, safeZones } from "./safe-area.ts";
import { FACE_SURE } from "./vision.ts";

type Box = [number, number, number, number]; // project px: x, y, w, h
/** a region the text must stay off: [x, y, w, h] in 0..1 of the frame, for the whole timeline or from start to end (timeline seconds) */
export interface Protect { region: [number, number, number, number]; start?: number; end?: number }
interface Opts { ids?: string[]; protect?: Protect[]; signal?: AbortSignal }

/** WCAG 2 contrast for large text: below this a text with no box or outline of its own is hard to read on the picture under it; of two places,
 *  the one nearer GOOD_CONTRAST (WCAG AA for body text) is preferred */
export const MIN_CONTRAST = 3, GOOD_CONTRAST = 4.5;
/** the picture around the box counts too, this share of the short side each way: a glyph on the edge of a bright patch is not readable */
const HALO = 0.01;
/** a face is padded by this share of its size each side for the soft cost: of two places clear of it, the one farther from it wins */
const FACE_PAD = 0.15;
/** a saliency point counts as under the text inside the box grown by this share of the short side (the point has no extent) */
const SAL_PAD = 0.06;
/** a suggestion must lower the cost by this much to replace the clip's own place: small differences never move a text (no jitter between runs) */
const HYSTERESIS = 0.15;
const STEP = 0.01; // candidate centres every 1% of the height

const r1 = (x: number) => Math.round(x * 10) / 10, r3 = (x: number) => +x.toFixed(3);
const area = (b: Box) => Math.max(0, b[2]) * Math.max(0, b[3]);
const grow = (b: Box, dx: number, dy = dx): Box => [b[0] - dx, b[1] - dy, b[2] + 2 * dx, b[3] + 2 * dy];
/** WCAG relative luminance of an sRGB colour (0..255 channels) */
const lum = (r: number, g: number, b: number) => {
  return 0.2126 * toLinear(r / 255) + 0.7152 * toLinear(g / 255) + 0.0722 * toLinear(b / 255);
};
const LUT = Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
export const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** How a text is read against what is under it: its own opaque box or outline (then the picture does not matter), or its fill on the picture. */
export function legibility(c: Clip): { self: true; ratio: number; by: string } | { self: false; fill: number } | { unchecked: string } {
  if (c.gradient) return { unchecked: "gradient fill: contrast is not measured" };
  const [fr, fg, fb] = parseColor(c.color ?? "white"), fill = lum(fr, fg, fb);
  const bg = typeof c.background === "string" ? { color: c.background } : c.background;
  if (bg) { const [r, g, b, a] = parseColor(bg.color ?? "#000000aa"); if (a >= 153) return { self: true, ratio: r1(ratio(fill, lum(r, g, b))), by: "its background box" }; }
  if (c.stroke && Number(c.stroke.width ?? 0) >= 2) { const [r, g, b, a] = parseColor(c.stroke.color ?? "black"); if (a >= 153) return { self: true, ratio: r1(ratio(fill, lum(r, g, b))), by: "its outline" }; }
  return { self: false, fill };
}

/** a picture-only frame (no text) as a summed-area table of relative luminance, for the mean under any box */
class LumaMap {
  private s: Float64Array; constructor(public w: number, public h: number, public k: number, px: ArrayLike<number>) {
    this.s = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; row += 0.2126 * LUT[px[i]] + 0.7152 * LUT[px[i + 1]] + 0.0722 * LUT[px[i + 2]]; this.s[(y + 1) * (w + 1) + x + 1] = this.s[y * (w + 1) + x + 1] + row; }
    }
  }
  /** the mean of each cell of a cols x rows grid over the box: a text reads only as well as its worst part */
  cells(b: Box, cols = 4, rows = 4): number[] {
    const out: number[] = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) out.push(this.mean([b[0] + (b[2] * i) / cols, b[1] + (b[3] * j) / rows, b[2] / cols, b[3] / rows]));
    return out;
  }
  mean(b: Box) {
    const W = this.w + 1, cl = (v: number, m: number) => Math.min(m, Math.max(0, Math.round(v * this.k)));
    const x0 = cl(b[0], this.w), y0 = cl(b[1], this.h), x1 = Math.max(x0 + 1, cl(b[0] + b[2], this.w)), y1 = Math.max(y0 + 1, cl(b[1] + b[3], this.h));
    const X1 = Math.min(this.w, x1), Y1 = Math.min(this.h, y1);
    return (this.s[Y1 * W + X1] - this.s[y0 * W + X1] - this.s[Y1 * W + x0] + this.s[y0 * W + x0]) / Math.max(1, (X1 - x0) * (Y1 - y0));
  }
}

interface Sample { T: number; faces: { box: Box; score: number }[]; points: [number, number][] }
interface Measure { over_face: number; near_face: number; salient: number; contrast: number | null; unsafe: string[]; protected: boolean; crowds: string[] }

/** Clip-local times at which the box is measured: the middle of a text, each caption page */
function boxTimes(L: Layer): number[] {
  if (L.type !== "captions") return [L.dur / 2];
  return L.pages.slice(0, 40).map((pg) => Math.max(0, L.words[pg[0]].start) + 0.15).filter((t) => t < L.dur);
}
/** the union of the layout boxes a layer is placed at over its times (project px; as review measures them: before rotation and animation) */
async function placedBox(r: Renderer, L: Layer): Promise<Box | null> {
  let u: Box | null = null;
  for (const t of boxTimes(L)) {
    const b = await r.layoutBox(L, t);
    if (!b) continue;
    const p = b.map((v) => v / r.k) as Box;
    if (!u) { u = p; continue; }
    const x0 = Math.min(u[0], p[0]), y0 = Math.min(u[1], p[1]);
    u = [x0, y0, Math.max(u[0] + u[2], p[0] + p[2]) - x0, Math.max(u[1] + u[3], p[1] + p[3]) - y0];
  }
  return u;
}

/** why a box is not where the app UI leaves room for it (review's text_unsafe) */
function unsafeOf(b: Box, z: ReturnType<typeof safeZones>): string[] {
  const out: string[] = [], tol = 1, [tx, ty, tw, th] = z.title;
  if (b[0] < tx - tol || b[1] < ty - tol || b[0] + b[2] > tx + tw + tol || b[1] + b[3] > ty + th + tol) out.push("outside the title-safe area");
  for (const [name, ux, uy, uw, uh] of z.ui) if (inter(b, [ux + tol, uy + tol, uw - 2 * tol, uh - 2 * tol]) > 0) out.push("under the " + name);
  return out;
}

type Pictures = Map<string, ReturnType<typeof cachedSubject>>;
/** What is under a text layer: every picture clip below it on a lower track, read from its cached subject analysis at the times review's
 *  text_over_face reads (each clip's own analysis step over the overlap), so a place clear here is clear there. */
async function subjectsUnder(tl: Timeline, root: string, L: Layer, pics: Pictures, signal?: AbortSignal) {
  const ti = tl.tracks.findIndex((tr) => tr.clips.some((c) => c.id === L.c.id));
  const below = tl.tracks.slice(0, ti).filter((tr) => !tr.hidden && (tr.kind ?? "video") !== "audio").flatMap((tr) => tr.clips)
    .filter((u) => (u.type === "video" || u.type === "image") && u.enabled !== false && clipStart(u) < L.end && clipEnd(u) > L.start);
  const unchecked: { id: string; reason: string }[] = [], kinds = new Set<string>(), scores: number[] = [], samples: Sample[] = [];
  // a pending auto_reframe will move the picture: where its faces are now says nothing about where they will be
  for (const u of below) if (!pics.has(u.id)) pics.set(u.id, u.pending?.auto_reframe ? { unchecked: `${u.id} has a pending auto_reframe (run prepare)` } : await withHashes(() => cachedSubject(root, tl, u), signal));
  for (const u of below) {
    const f = pics.get(u.id)!;
    if ("unchecked" in f) { unchecked.push({ id: u.id, reason: f.unchecked }); continue; }
    for (let T = Math.max(L.start, clipStart(u)) + f.step / 2; T < Math.min(L.end, clipEnd(u)); T += f.step) {
      const at: SubjectAt | null = f.at(T), s: Sample = { T, faces: [], points: [] };
      if (at) {
        kinds.add(at.kind);
        if (at.kind === "face") { s.faces.push({ box: at.box, score: at.score }); scores.push(at.score); } else s.points.push(at.point);
      }
      samples.push(s);
    }
  }
  return { below, samples, unchecked, kinds, scores };
}

/** the smallest size of the caption presets: captions are never shrunk under it */
const SMALLEST_CAPTION = 54;
/** with no clear place, a step further from the preset must take the face out of this much more of the samples */
const STEP_WORTH = 0.02;
/** the face samples a place is chosen from (evenly spread over a longer clip, so choosing stays bounded; the chosen place is judged on all of them) */
const CHOOSE_SAMPLES = 3600;
/** the fields that say where a caption goes: one the caller gave keeps the whole place as given */
const PLACE_FIELDS = ["position", "x", "y", "margin", "keyframes"];
/** A place for a captions clip where every page passes review's text_over_face and text_unsafe, one place for the whole clip. The preset's own place
 *  stays when it passes. Else the clear centre nearest to it; when the box has no room, with fewer words a page, then smaller type. set: what to
 *  change (absent: nothing). problems: what is still wrong when no place is clear (set is then the least bad place). unchecked: the pictures below
 *  whose faces could not be read, with why. given: the fields the caller chose, which are never changed. tl: resolved, assets absolute. */
export async function clearCaptions(tl: Timeline, root: string, id: string, { given = new Set<string>(), signal }: { given?: ReadonlySet<string>; signal?: AbortSignal } = {}) {
  const W = tl.settings.width, H = tl.settings.height, z = safeZones(W, H), k = reviewScale(W);
  const clip = tl.tracks.flatMap((tr) => tr.clips).find((c) => c.id === id)!;
  const words = Number(clip.max_words ?? 3), size = Number(clip.font_size ?? Math.round(0.065 * Math.min(W, H))), small = Math.max(SMALLEST_CAPTION, Math.round(size * 0.75));
  const half = Math.ceil(words / 2), type = small < size ? { font_size: small } : null;
  // least change first: the phrase in smaller type, then half the words a page, then one
  const all: Record<string, number>[] = [{}, ...(type ? [type] : []), ...(half < words ? [{ max_words: half }, ...(type ? [{ max_words: half, ...type }] : [])] : []),
    ...(half > 1 ? [{ max_words: 1 }, ...(type ? [{ max_words: 1, ...type }] : [])] : []),
    ...(small > SMALLEST_CAPTION ? [{ ...(words > 1 && { max_words: 1 }), font_size: SMALLEST_CAPTION }] : [])];
  const variants = all.filter((v) => !Object.keys(v).some((f) => given.has(f)));
  const pics: Pictures = new Map();
  /** the boxes of the clip with these fields: one per page, and the one on screen at each sample with a face */
  let under: Awaited<ReturnType<typeof subjectsUnder>> | undefined;
  const boxesOf = async (fields: Record<string, unknown>, limit = CHOOSE_SAMPLES) => {
    const copy = structuredClone(tl);
    Object.assign(copy.tracks.flatMap((tr) => tr.clips).find((c) => c.id === id)!, fields);
    const r = new Renderer(copy, k);
    try {
      const L = r.layers.find((x) => x.c.id === id);
      if (!L) return { pages: [], shown: [], faced: 0, all: true }; // not drawn (hidden, disabled): no place to choose
      const box = async (t: number) => (await r.layoutBox(L, t))?.map((v) => v / r.k) as Box | undefined;
      const pages: Box[] = [], shown: { box: Box; faces: Box[] }[] = [];
      for (const [a, b] of L.spans) { const p = await box((a + Math.min(b, L.dur)) / 2); if (p) pages.push(p); }
      under ??= await subjectsUnder(tl, root, L, pics, signal);
      const withFace = under.samples.filter((s) => s.faces.length), every = Math.max(1, Math.ceil(withFace.length / limit));
      let faced = 0;
      for (let n = 0; n < withFace.length; n += every) {
        const s = withFace[n];
        faced++;
        signal?.throwIfAborted();
        const b = await box(s.T - L.start);
        if (b) shown.push({ box: b, faces: s.faces.map((f) => f.box) });
      }
      return { pages, shown, faced, all: every === 1 };
    } finally { await r.close(); }
  };
  type Boxes = Awaited<ReturnType<typeof boxesOf>>;
  const judge = (m: Boxes, place: (b: Box) => Box) => {
    const unsafe = new Set(m.pages.flatMap((b) => unsafeOf(place(b), z)));
    const over = m.shown.filter((s) => s.faces.some((f) => overFace(place(s.box), f) > 0)).length;
    const touch = m.shown.reduce((n, s) => n + Math.max(...s.faces.map((f) => inter(place(s.box), f) / Math.max(1, area(f)))), 0);
    return { unsafe: [...unsafe], over: m.faced ? over / m.faced : 0, touch: m.faced ? touch / m.faced : 0 };
  };
  const problemsOf = (j: ReturnType<typeof judge>) => [...(j.over ? [`over the face in ${Math.max(1, Math.round(j.over * 100))}% of the samples with one`] : []), ...j.unsafe];
  const cost = (j: ReturnType<typeof judge>) => (j.unsafe.length ? 10 : 0) + j.over;

  const own = await boxesOf({});
  const unchecked = under?.unchecked ?? [];
  if (!own.pages.length) return { problems: [] as string[], unchecked };
  /** what review would say of the clip with these fields, from every sample */
  const verdict = async (fields: Record<string, unknown>, chosen: Boxes) => problemsOf(judge(chosen.all ? chosen : await boxesOf(fields, Infinity), (b) => b));
  const now = judge(own, (b) => b), home = own.pages[0][1] + own.pages[0][3] / 2;
  if ([...given].some((f) => PLACE_FIELDS.includes(f))) return { problems: await verdict({}, own), unchecked };
  if (!cost(now)) {
    const rest = own.all ? [] : await verdict({}, own);
    if (!rest.length) return { problems: rest, unchecked };
  }
  let least: { set?: Record<string, unknown>; j: ReturnType<typeof judge>; cost: number } = { j: now, cost: cost(now) || Infinity };
  for (const [step, v] of variants.entries()) {
    signal?.throwIfAborted();
    const m = await boxesOf({ ...v, y: "50%" });
    let clear: { y: number; score: number } | null = null;
    for (let pct = 0; pct <= 100; pct += 0.5) {
      const y = (pct / 100) * H, j = judge(m, (b) => [b[0], y - b[3] / 2, b[2], b[3]]);
      // a tenth of the height farther from the preset's place is worth 2.5% less of the face under the text (review lets up to FACE_COVER pass)
      if (!cost(j)) { const score = Math.abs(y - home) / H + 4 * j.touch; if (!clear || score < clear.score - 1e-9) clear = { y: pct, score }; }
      else if (cost(j) + step * STEP_WORTH < least.cost - 1e-9) least = { set: { ...v, y: `${pct}%` }, j, cost: cost(j) + step * STEP_WORTH };
    }
    if (clear) {
      const set = { ...v, y: `${clear.y}%` } as Record<string, unknown>;
      return { set, problems: m.all ? [] : await verdict(set, m), unchecked };
    }
  }
  if (!least.set) return { problems: await verdict({}, own), unchecked };
  return { set: least.set, problems: await verdict(least.set, await boxesOf(least.set)), unchecked };
}

/** Suggest a place for each text and captions clip on the top-level tracks (or the clips in ids). tl: absolutized and prepared (api drawable). */
export async function suggestLayout(tl: Timeline, root: string, o: Opts = {}) {
  const W = tl.settings.width, H = tl.settings.height, short = Math.min(W, H), z = safeZones(W, H), k = reviewScale(W);
  for (const p of o.protect ?? []) {
    const g = p?.region;
    if (!Array.isArray(g) || g.length !== 4 || !g.every((v) => typeof v === "number" && v >= 0 && v <= 1) || g[2] <= 0 || g[3] <= 0 || g[0] + g[2] > 1 + 1e-9 || g[1] + g[3] > 1 + 1e-9)
      throw new EditError("protect: each region is [x, y, w, h] in 0..1 of the frame, inside it", "bad_value", "e.g. {region: [0.3, 0.2, 0.4, 0.4], start: 2, end: 5}");
    if ((p.start !== undefined && !Number.isFinite(p.start)) || (p.end !== undefined && !Number.isFinite(p.end)) || (p.start ?? 0) > (p.end ?? Infinity))
      throw new EditError("protect: start and end are timeline seconds, start before end", "bad_value");
  }
  const protects = (o.protect ?? []).map((p) => ({ box: [p.region[0] * W, p.region[1] * H, p.region[2] * W, p.region[3] * H] as Box, start: p.start ?? -Infinity, end: p.end ?? Infinity }));
  // the band a text box may take: inside the title area, clear of the full-width bars; side zones are checked per box
  const [tx, ty, tw, th] = z.title;
  let top = ty, bottom = ty + th;
  for (const [, ux, uy, uw, uh] of z.ui) if (uw >= W) { if (ux === 0 && uy === 0) top = Math.max(top, uh); if (uy + uh >= H) bottom = Math.min(bottom, uy); }

  const r0 = new Renderer(structuredClone(tl), k);
  // the same timeline with every text given a y: how wide each box wraps once it has one (a centred box with no y keeps off the side zones; one with a y may not)
  const moved = structuredClone(tl);
  for (const tr of moved.tracks) for (const c of tr.clips) if (TEXTY.has(c.type)) c.y = "50%"; // y sets the centre whatever the position anchors (render center)
  const r1r = new Renderer(moved, k);
  const pics: Pictures = new Map();
  let frames: Renderer | null = null;
  const lumas = new Map<string, LumaMap>();
  const lumaAt = async (t: number) => {
    const key = t.toFixed(3);
    if (!lumas.has(key)) {
      frames ??= new Renderer(structuredClone(tl), Math.min(1, 144 / W), true);
      o.signal?.throwIfAborted();
      await frames.frame(t);
      lumas.set(key, new LumaMap(frames.W, frames.H, frames.k, frames.pixels()));
    }
    return lumas.get(key)!;
  };
  try {
    const want = o.ids ? new Set(o.ids) : null;
    const texts = r0.layers.filter((L) => TEXTY.has(L.type));
    if (want) for (const id of want) if (!texts.some((L) => L.c.id === id)) throw new EditError(`'${id}' is not a text or captions clip drawn on a top-level track`, "not_found", "pass the ids of text/captions clips (see the project info); a clip inside a compound is placed in the compound");
    const order = texts.filter((L) => !want || want.has(L.c.id)).sort((a, b) => a.start - b.start);
    const boxes = new Map<string, Box | null>();
    for (const L of texts) boxes.set(L.c.id, await placedBox(r0, L)); // where each text is now; a text this batch moves takes its new box, so the texts after it keep clear of it
    const clips: any[] = [], ops: any[] = [];
    let series: number | null = null; // the centre the previous text took: a run of titles keeps one place
    for (const L of order) {
      o.signal?.throwIfAborted();
      const c = L.c, id = c.id, cur = boxes.get(id), row: any = { id, type: c.type, text: String(c.text ?? (c.words ?? []).map((w: any) => w.text).join(" ")).slice(0, 60), t: r3(L.start), end: r3(L.end) };
      clips.push(row);
      const anim = Object.keys(c.keyframes ?? {}).filter((x) => x === "x" || x === "y");
      if (anim.length) { row.status = "skipped"; row.reason = `its place is keyframed (${anim.join(", ")}): it follows a path (track_to) and is left as it is`; continue; }
      if (L.pin) { row.status = "skipped"; row.reason = "it is pinned to corners, which are its place: it is left as it is"; continue; }
      if (!cur) { row.status = "skipped"; row.reason = "it draws nothing to measure"; continue; }
      const { below, samples, unchecked, kinds, scores } = await subjectsUnder(tl, root, L, pics, o.signal);
      const leg = legibility(c);
      const cuts = "self" in leg && !leg.self ? [L.start + L.dur * 0.2, L.start + L.dur / 2, L.start + L.dur * 0.8].map((t) => Math.min(t, L.end - 1 / (Number(tl.settings.fps) || 30))) : [];
      const maps: LumaMap[] = [];
      for (const t of cuts) maps.push(await lumaAt(t));
      const others = texts.filter((M) => M !== L && M.start < L.end && M.end > L.start).map((M) => ({ id: M.c.id, box: boxes.get(M.c.id) })).filter((x): x is { id: string; box: Box } => !!x.box);
      const measure = (b: Box): Measure => {
        let over = 0, near = 0, faced = 0, sal = 0, salN = 0;
        for (const s of samples) {
          if (!s.faces.length) continue;
          faced++;
          if (s.faces.some((fc) => overFace(b, fc.box) > 0)) over++; // review's text_over_face rule
          near += Math.max(...s.faces.map((fc) => { const g = grow(fc.box, fc.box[2] * FACE_PAD, fc.box[3] * FACE_PAD); return inter(b, g) / Math.max(1, area(g)); }));
        }
        for (const s of samples) {
          for (const p of s.points) { salN++; const g = grow(b, SAL_PAD * short); if (p[0] >= g[0] && p[0] <= g[0] + g[2] && p[1] >= g[1] && p[1] <= g[1] + g[3]) sal++; }
        }
        const contrast = "self" in leg ? (leg.self ? leg.ratio : maps.length ? Math.min(...maps.flatMap((m) => m.cells(grow(b, HALO * short)).map((y) => ratio(leg.fill, y)))) : null) : null;
        return {
          over_face: faced ? r3(over / faced) : 0, near_face: faced ? r3(near / faced) : 0, salient: salN ? r3(sal / salN) : 0, contrast: contrast === null ? null : r1(contrast),
          unsafe: unsafeOf(b, z), protected: protects.some((p) => p.start < L.end && p.end > L.start && inter(b, p.box) > 0), crowds: others.filter((x) => inter(b, x.box) > 0).map((x) => x.id),
        };
      };
      const problems = (m: Measure) => [
        ...(m.over_face > 0 ? [`over the face below in ${Math.round(m.over_face * 100)}% of the samples with one`] : []),
        ...(m.salient >= 0.5 ? [`sits on the picture's most salient point in ${Math.round(m.salient * 100)}% of the samples`] : []),
        ...(m.contrast !== null && m.contrast < MIN_CONTRAST ? [`contrast ${m.contrast}:1 on the picture (under ${MIN_CONTRAST}:1)`] : []),
        ...m.unsafe, ...(m.protected ? ["overlaps a protected region"] : []), ...m.crowds.map((x) => `overlaps the text ${x}`),
      ];
      const cost = (m: Measure, y: number, y0: number) => 4 * m.over_face + m.near_face + m.salient + (m.contrast === null ? 0 : (2 * Math.max(0, MIN_CONTRAST - m.contrast)) / MIN_CONTRAST + (0.5 * Math.max(0, GOOD_CONTRAST - m.contrast)) / GOOD_CONTRAST)
        + (m.unsafe.length ? 10 : 0) + (m.protected ? 10 : 0) + 10 * m.crowds.length + (0.3 * Math.abs(y - y0)) / H + (series === null ? 0 : (0.2 * Math.abs(y - series)) / H);
      const now = measure(cur), cy0 = cur[1] + cur[3] / 2, issues = problems(now);
      row.current = { y: r1((cy0 / H) * 100), box: cur.map(Math.round), ...now };
      row.subject = {
        seen: kinds.size ? [...kinds] : [], samples: samples.length,
        ...(scores.length && { face_score_min: r3(Math.min(...scores)) }), ...(unchecked.length && { unchecked }),
      };
      const notes: string[] = [];
      if (unchecked.length) notes.push(`not checked against ${unchecked.map((u) => u.id).join(", ")}: ${unchecked[0].reason}`);
      if (kinds.has("face") && Math.min(...scores) < FACE_SURE) notes.push(`a face-like region was found with a score down to ${r3(Math.min(...scores))} (under ${FACE_SURE}): the detector is trained on human faces, so this may be another subject's face or a false find`);
      if (kinds.has("saliency")) notes.push("where no face was found, the subject is the most salient region's centre: a point whose extent is not known");
      if (!kinds.size && !unchecked.length && below.length) notes.push("the cached analysis found nothing to avoid under this text");
      if ("unchecked" in leg) notes.push(leg.unchecked);
      else if (leg.self) notes.push(`readable on any picture: ${leg.by} gives ${leg.ratio}:1`);
      if (notes.length) row.notes = notes;
      // candidate centres: the clip as placed by y, measured at the size it wraps to with a y; across, where it is now and, when the box is narrow
      // enough to leave room beside the subject, against either side of the title area (a landscape frame has room beside a face)
      const M = r1r.layers.find((x) => x.c.id === id)!, mb = M && (await placedBox(r1r, M));
      let best: { x: number; y: number; m: Measure; cost: number; box: Box } | null = null;
      if (mb) {
        const w = mb[2], h = mb[3], lo = top + h / 2, hi = bottom - h / 2, ys: number[] = [], cx0 = mb[0] + w / 2;
        const xs = [cx0, ...(w <= 0.6 * tw ? [tx + w / 2, tx + tw - w / 2] : [])];
        for (let y = lo; y <= hi + 1e-6; y += STEP * H) ys.push(y);
        if (cy0 >= lo && cy0 <= hi) ys.push(cy0);
        if (series !== null && series >= lo && series <= hi) ys.push(series);
        for (const x of xs) for (const y of ys) {
          const b: Box = [x - w / 2, y - h / 2, w, h], m = measure(b), cc = cost(m, y, cy0) + (0.3 * Math.abs(x - cx0)) / W;
          if (!best || cc < best.cost - 1e-9) best = { x, y, m, cost: cc, box: b };
        }
      }
      const curCost = cost(now, cy0, cy0);
      if (!issues.length) { row.status = "ok"; row.reason = "nothing to fix where it is"; series = cy0; continue; }
      const left = best ? problems(best.m) : issues;
      if (!best || best.cost > curCost - HYSTERESIS || left.length >= issues.length && best.m.over_face >= now.over_face) {
        row.status = "no_fit"; row.problems = issues;
        row.reason = !mb ? "it cannot be measured with a y" : "no place inside the safe area does better: " + issues.join("; ");
        row.hint = "shorten the text or lower font_size, give it a background box (background) or an outline (stroke) for contrast, trim it to the part of the shot with room, or protect less";
        series = cy0;
        continue;
      }
      const yPct = r1((best.y / H) * 100), moveX = Math.abs(best.x - (mb![0] + mb![2] / 2)) > 1, xPct = r1((best.x / W) * 100);
      const set: Record<string, string> = moveX ? { x: `${xPct}%`, y: `${yPct}%` } : { y: `${yPct}%` };
      row.status = "move"; row.problems = issues; row.suggested = { ...(moveX && { x: xPct }), y: yPct, box: best.box.map(Math.round), ...best.m };
      if (left.length) row.remaining = left;
      row.reason = `moves to ${moveX ? `x ${xPct}%, ` : ""}y ${yPct}%: ${issues.join("; ")}${left.length ? ` (still: ${left.join("; ")})` : ""}`;
      row.op = { op: "update_clip", id, set };
      ops.push(row.op);
      boxes.set(id, best.box);
      series = best.y;
    }
    return { clips, ops };
  } finally { await Promise.all([r0.close(), r1r.close(), (frames as Renderer | null)?.close()]); }
}

/** A before | after picture of a suggestion: the timeline at t as it is and with the batch applied, at scale, safe-area guides drawn. */
export async function beforeAfter(before: Timeline, after: Timeline, t: number, scale: number): Promise<Buffer> {
  const pics: Canvas[] = [];
  for (const tl of [before, after]) {
    const r = new Renderer(structuredClone(tl), scale);
    try { const f = await r.frame(t, true), cv = createCanvas(f.width, f.height); cv.getContext("2d").drawImage(f, 0, 0); pics.push(cv); } finally { await r.close(); }
  }
  const gap = 8, head = 22, out = createCanvas(pics[0].width * 2 + gap, pics[0].height + head), ctx = out.getContext("2d");
  ctx.fillStyle = "#1e1e1e"; ctx.fillRect(0, 0, out.width, out.height);
  ctx.font = "600 14px Menlo, Consolas, monospace"; ctx.fillStyle = "#ffd600";
  ctx.fillText(`before  ${t.toFixed(2)}s`, 4, 16); ctx.fillText("after", pics[0].width + gap + 4, 16);
  ctx.drawImage(pics[0], 0, head); ctx.drawImage(pics[1], pics[0].width + gap, head);
  return out.encodeSync("jpeg", 85);
}
