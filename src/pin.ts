// Corner pin: a clip's picture laid on a slanted plane by saying where its four corners go (clip.corners, keyframes.corners).
// The shapes, their movement, the perspective mapping and the per-pixel warp. A leaf beside the renderer: schema, validate and render share it.
import { ease, type Easing, EASING_SPELLING, easingIssue } from "./ease.ts";
import { parseTime } from "./parse.ts";

export type Pt = [number, number];
/** where the picture's top-left, top-right, bottom-right and bottom-left corners go, in that order */
export type Quad = [Pt, Pt, Pt, Pt];

/** the clip types that can be pinned */
export const PINNABLE: ReadonlySet<string> = new Set(["video", "image", "text", "shape"]);
export const isPinned = (c: { [k: string]: any }) => c.corners != null || c.keyframes?.corners != null;
/** the fields that place a clip by its box, which the corners replace, with the value of each that changes nothing */
export const PLACEMENT: Record<string, unknown> = { x: undefined, y: undefined, position: undefined, margin: undefined, scale: 1, scale_x: 1, scale_y: 1, rotation: 0 };
/** corner coordinates reach this far (px): beyond it the mapping loses the precision a pixel needs */
const FAR = 1e6;
/** the shortest distance (project px) of a corner from the line through its two neighbours: under it the shape is collapsed */
const THIN = 1;

const LENGTH = /^\s*-?(\d+(\.\d*)?|\.\d+)\s*(px|%)?\s*$/;
const coordinate = (v: unknown, side: number): number => {
  if (typeof v === "number") return v;
  if (typeof v !== "string" || !LENGTH.test(v)) return NaN;
  return v.trim().endsWith("%") ? (parseFloat(v) / 100) * side : parseFloat(v);
};

/** `v` as a quad in the px of a W x H canvas, or why it is not one */
export function quadOf(v: unknown, W: number, H: number): Quad | string {
  if (!Array.isArray(v) || v.length !== 4 || !v.every((p) => Array.isArray(p) && p.length === 2))
    return "corners must be four [x, y] points: top-left, top-right, bottom-right, bottom-left of the picture";
  const q = v.map((p: unknown[]) => [coordinate(p[0], W), coordinate(p[1], H)]) as Quad;
  return q.every((p) => p.every((n) => Math.abs(n) <= FAR)) ? q : `each corner coordinate must be px or a percentage ('10%'), at most ${FAR} px from the canvas origin`;
}

/** cross product of the two edges that meet at corner i: positive where the outline turns clockwise on screen (y down) */
const turn = (q: Quad, i: number) => {
  const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
  return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
};

/** the area inside a quad, px² */
export const shapeArea = (q: Quad) => Math.abs(q.reduce((s, [x, y], i) => s + x * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * y, 0)) / 2;

export type ShapeFault = "collapsed" | "mirrored" | "crossed";
const SHAPE_FAULTS: Record<ShapeFault, string> = {
  collapsed: "the shape is collapsed: a corner lies on (or within 1 px of) the line through its neighbours",
  mirrored: "the corners run anticlockwise, which would mirror the picture",
  crossed: "the shape is crossed or folded: two edges cross, or one corner points inwards",
};

/** what keeps a flat picture from being seen as this shape, or null. A surface seen from the front is convex, its corners clockwise on screen. */
export function shapeFault(q: Quad): ShapeFault | null {
  const t = [0, 1, 2, 3].map((i) => turn(q, i));
  const thin = [0, 1, 2, 3].some((i) => {
    const a = q[(i + 3) % 4], c = q[(i + 1) % 4], base = Math.hypot(c[0] - a[0], c[1] - a[1]);
    return !(base > THIN && Math.abs(t[i]) / base >= THIN);
  });
  if (thin) return "collapsed";
  if (t.every((x) => x > 0)) return null;
  return t.every((x) => x < 0) ? "mirrored" : "crossed";
}

/** shapeFault in words, or null */
export const shapeIssue = (q: Quad): string | null => { const f = shapeFault(q); return f && SHAPE_FAULTS[f]; };

export type CornerKey = [number, Quad, Easing | undefined];

/** keyframes.corners ([[t, four points, easing?], ...] or {t, v, ease}) sorted by time, or why it cannot be read */
export function cornerKeys(list: unknown, W: number, H: number): CornerKey[] | string {
  if (!Array.isArray(list) || !list.length) return "keyframes.corners must be a non-empty list of [t, [four points], easing?]";
  const out: CornerKey[] = [];
  for (const k of list as any[]) {
    const [t, v, e] = Array.isArray(k) ? k : [k?.t ?? 0, k?.v ?? k?.value, k?.ease];
    let time: number;
    try { time = parseTime(t); } catch { return `bad keyframe time ${JSON.stringify(t)}`; }
    const q = quadOf(v, W, H);
    if (typeof q === "string") return `keyframe at ${time} s: ${q}`;
    out.push([time, q, e || undefined]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

const between = (a: Quad, b: Quad, s: number) => a.map((p, i) => [p[0] + (b[i][0] - p[0]) * s, p[1] + (b[i][1] - p[1]) * s]) as Quad;

/** the quad at clip time t: each corner moves as a keyframed x and y would */
export function quadAt(keys: CornerKey[], t: number): Quad {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [t0, a] = keys[i - 1], [t1, b, e] = keys[i];
    if (t <= t1) return t1 - t0 <= 1e-9 ? b : between(a, b, ease(e || "linear", (t - t0) / (t1 - t0)));
  }
  return keys[keys.length - 1][1];
}

/** Why some moment between two keys shows no possible shape, or null (each key's own shape is checked apart). A curve may overshoot, so the whole
 *  range of its values is checked: each corner's turn is a quadratic in that value, so its least is at an end or at its vertex. */
export function motionIssue(keys: CornerKey[]): { from: number; to: number; why: string } | null {
  for (let i = 1; i < keys.length; i++) {
    const [t0, a] = keys[i - 1], [t1, b, e] = keys[i];
    if (t1 - t0 <= 1e-9) continue; // a jump
    const values = Array.from({ length: 1001 }, (_, n) => ease(e || "linear", n / 1000));
    if (values.every((v) => v === 0 || v === 1)) continue; // a hold: only the two keys are ever shown
    const lo = Math.min(...values), hi = Math.max(...values), at = Array.from({ length: 65 }, (_, n) => lo + ((hi - lo) * n) / 64);
    for (let c = 0; c < 4; c++) {
      const c0 = turn(a, c), half = turn(between(a, b, 0.5), c), c1 = turn(b, c), quad = 2 * (c1 + c0 - 2 * half), line = c1 - c0 - quad;
      const vertex = -line / (2 * quad);
      if (vertex > lo && vertex < hi) at.push(vertex);
    }
    for (const s of at) {
      const why = shapeIssue(between(a, b, s));
      if (why) return { from: t0, to: t1, why };
    }
  }
  return null;
}

export interface PinIssue { path: string; message: string; hint: string }
const SHAPE_HINT = "give the points as the picture's top-left, top-right, bottom-right, bottom-left, clockwise around a convex shape";

/** What is wrong with a pinned clip: its type, its corners (fixed, and moving between keys), and the placement fields the corners replace.
 *  Paths are relative to the clip. */
export function pinIssues(c: { [k: string]: any }, W: number, H: number): PinIssue[] {
  if (!PINNABLE.has(c.type)) return [{ path: c.corners != null ? ".corners" : ".keyframes.corners", message: `a ${c.type} clip cannot be pinned to corners`, hint: `pin a ${[...PINNABLE].join(", ")} clip` }];
  const out: PinIssue[] = [];
  const bad = (path: string, message: string, hint: string) => out.push({ path, message, hint });
  if (c.corners != null) {
    const q = quadOf(c.corners, W, H), why = typeof q === "string" ? q : shapeIssue(q);
    if (why) bad(".corners", why, SHAPE_HINT);
  }
  if (c.keyframes?.corners != null) {
    const keys = cornerKeys(c.keyframes.corners, W, H), at = ".keyframes.corners";
    if (typeof keys === "string") bad(at, keys, "[[t, [[x, y], [x, y], [x, y], [x, y]], easing?], ...]");
    else {
      for (const [t, , e] of keys) { const fault = e === undefined ? null : easingIssue(e); if (fault) bad(at, `keyframe at ${t} s: ${fault}`, EASING_SPELLING); }
      if (!out.length) {
        for (const [t, q] of keys) { const why = shapeIssue(q); if (why) bad(at, `keyframe at ${t} s: ${why}`, SHAPE_HINT); }
        const way = out.length ? null : motionIssue(keys);
        if (way) bad(at, `between the keyframes at ${way.from} s and ${way.to} s: ${way.why}`, "add a key between them, or use an easing that does not overshoot");
      }
    }
  }
  for (const [k, same] of Object.entries(PLACEMENT)) {
    if (c[k] != null && c[k] !== same) bad(`.${k}`, `'${k}' places a clip by its box, and this clip is pinned: its corners are its place`, `remove it (update_clip set={${k}: null}), or move the corners`);
    if (c.keyframes?.[k] != null) bad(`.keyframes.${k}`, `keyframes on '${k}' move a clip's box, and this clip is pinned: its corners are its place`, `set_keyframes prop=${k} keyframes=null, and animate corners instead`);
  }
  if (c.fit === "blur") bad(".fit", "fit 'blur' cannot be used on a pinned clip: its background reaches past the picture", "use fit 'contain', 'cover' or 'fill'");
  return out;
}

/** the 3x3 matrix, row by row, that takes (s, t) of the unit square to the quad: the perspective a flat surface seen as `q` has */
export function squareTo(q: Quad): number[] {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1, g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
}
/** where (s, t) of the unit square lands, or null when that is behind the viewer */
export function project(m: number[], s: number, t: number): Pt | null {
  const w = m[6] * s + m[7] * t + m[8];
  return w > 1e-9 ? [(m[0] * s + m[1] * t + m[2]) / w, (m[3] * s + m[4] * t + m[5]) / w] : null;
}

/** A flat picture to lay on a surface: premultiplied RGBA, with half-size copies made when a shrunken part first needs them. */
export class Picture {
  private levels: { data: Uint8ClampedArray; w: number; h: number }[];
  /** `rgba`: w x h pixels, alpha not multiplied in (as getImageData and FFmpeg give them); read, never kept */
  constructor(rgba: ArrayLike<number>, readonly w: number, readonly h: number) {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i += 4) {
      const a = rgba[i + 3];
      if (a === 255) { data[i] = rgba[i]; data[i + 1] = rgba[i + 1]; data[i + 2] = rgba[i + 2]; }
      else { data[i] = (rgba[i] * a) / 255; data[i + 1] = (rgba[i + 1] * a) / 255; data[i + 2] = (rgba[i + 2] * a) / 255; }
      data[i + 3] = a;
    }
    this.levels = [{ data, w, h }];
  }

  level(n: number): { data: Uint8ClampedArray; w: number; h: number } {
    while (this.levels.length <= n) {
      const { data: from, w, h } = this.levels[this.levels.length - 1];
      if (w === 1 && h === 1) return this.levels[this.levels.length - 1];
      const nw = Math.ceil(w / 2), nh = Math.ceil(h / 2), data = new Uint8ClampedArray(nw * nh * 4);
      for (let y = 0; y < nh; y++) {
        const a = 2 * y * w * 4, b = Math.min(2 * y + 1, h - 1) * w * 4;
        for (let x = 0; x < nw; x++) {
          const l = 2 * x * 4, r = Math.min(2 * x + 1, w - 1) * 4, o = (y * nw + x) * 4;
          for (let c = 0; c < 4; c++) data[o + c] = (from[a + l + c] + from[a + r + c] + from[b + l + c] + from[b + r + c]) / 4;
        }
      }
      this.levels.push({ data, w: nw, h: nh });
    }
    return this.levels[n];
  }
}

/** where the whole of a picture goes: the matrix from its unit square, and its outline on the canvas */
export interface Placing { m: number[]; outline: Quad }
/** the place of a picture whose box (bw x bh, inset by `pad` from its edges) goes to `q`: what lies outside the box (half of a border) continues the plane.
 *  Null when that margin would reach behind the viewer. */
export function placing(q: Quad, bw: number, bh: number, pad: number): Placing | null {
  const box = squareTo(q), px = pad / bw, py = pad / bh;
  if (!pad) return { m: box, outline: q };
  const outline = ([[-px, -py], [1 + px, -py], [1 + px, 1 + py], [-px, 1 + py]] as Pt[]).map(([s, t]) => project(box, s, t));
  if (outline.some((p) => !p)) return null;
  return { m: squareTo(outline as Quad), outline: outline as Quad };
}

/** the whole-pixel rectangle [x, y, w, h] of a W x H canvas that the outlines touch, or null when they are all off it */
export function coverRect(places: Placing[], W: number, H: number): [number, number, number, number] | null {
  const xs = places.flatMap((p) => p.outline.map((c) => c[0])), ys = places.flatMap((p) => p.outline.map((c) => c[1]));
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - 1)), y0 = Math.max(0, Math.floor(Math.min(...ys) - 1));
  const x1 = Math.min(W, Math.ceil(Math.max(...xs) + 1)), y1 = Math.min(H, Math.ceil(Math.max(...ys) + 1));
  return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}

/** the most samples taken across one canvas pixel in each direction, where the picture is shrunk */
const MOST = 4;
/** (texels per canvas pixel)² up to which one bilinear sample, which reads two texels each way, leaves nothing out worth a second one */
const ONE = 1.35 ** 2;

/** Add the picture at `place`, times `weight`, to `out`: premultiplied RGBA of the canvas rectangle `rect`. Every canvas pixel is mapped back into the
 *  picture: where it covers more than a texel it averages several samples (from a half-size copy past 4x), and an edge pixel takes the share of it that
 *  lies inside the outline, so edges are smooth and nothing inside has a seam. */
export function warp(picture: Picture, { m, outline }: Placing, out: Float32Array, [rx, ry, rw, rh]: [number, number, number, number], weight: number): void {
  const { w: tw, h: th } = picture;
  // the inverse (adjugate) of m, its u and v rows scaled to texels: canvas (X, Y) -> (u w, v w, w)
  const [a, b, c, d, e, f, g, h, i] = m;
  let A = (e * i - f * h) * tw, B = (c * h - b * i) * tw, C = (b * f - c * e) * tw;
  let D = (f * g - d * i) * th, E = (a * i - c * g) * th, F = (c * d - a * f) * th;
  let G = d * h - e * g, H = b * g - a * h, I = a * e - b * d;
  // w is positive over the picture's own side of the horizon
  const mx = (outline[0][0] + outline[1][0] + outline[2][0] + outline[3][0]) / 4, my = (outline[0][1] + outline[1][1] + outline[2][1] + outline[3][1]) / 4;
  if (G * mx + H * my + I < 0) { A = -A; B = -B; C = -C; D = -D; E = -E; F = -F; G = -G; H = -H; I = -I; }
  // each edge as nx X + ny Y + k = the signed distance of a point inward from it
  const edges = outline.map(([x0, y0], n) => {
    const [x1, y1] = outline[(n + 1) % 4], len = Math.hypot(x1 - x0, y1 - y0) || 1, nx = -(y1 - y0) / len, ny = (x1 - x0) / len, k = -(nx * x0 + ny * y0);
    return nx * mx + ny * my + k < 0 ? [-nx, -ny, -k] : [nx, ny, k];
  });
  const [[ax, ay, ak], [bx, by, bk], [cx, cy, ck], [dx, dy, dk]] = edges;
  const base = picture.level(0), texels = base.data, row = tw * 4, right0 = tw - 1, low0 = th - 1;
  for (let y = 0; y < rh; y++) {
    const Y = ry + y + 0.5;
    // the part of the row that can be inside: each edge allows one side of where the pixel is half outside it
    let from = 0, to = rw;
    for (const [nx, ny, k] of edges) {
      const at = ny * Y + k + 0.5;
      if (Math.abs(nx) < 1e-12) { if (at <= 0) to = 0; continue; }
      const x = -at / nx - rx - 0.5;
      if (nx > 0) from = Math.max(from, Math.floor(x)); else to = Math.min(to, Math.ceil(x) + 1);
    }
    for (let x = from; x < to; x++) {
      const X = rx + x + 0.5;
      const d0 = ax * X + ay * Y + ak + 0.5, d1 = bx * X + by * Y + bk + 0.5, d2 = cx * X + cy * Y + ck + 0.5, d3 = dx * X + dy * Y + dk + 0.5;
      let cover = 1;
      if (!(d0 >= 1 && d1 >= 1 && d2 >= 1 && d3 >= 1)) {
        if (d0 <= 0 || d1 <= 0 || d2 <= 0 || d3 <= 0) continue;
        cover = Math.min(d0, 1) * Math.min(d1, 1) * Math.min(d2, 1) * Math.min(d3, 1);
      }
      const wd = G * X + H * Y + I;
      if (!(wd > 0)) continue;
      const iw = 1 / wd, u = (A * X + B * Y + C) * iw, v = (D * X + E * Y + F) * iw;
      // texels per canvas pixel, across and down
      const ux = (A - u * G) * iw, vx = (D - v * G) * iw, uy = (B - u * H) * iw, vy = (E - v * H) * iw;
      const across = ux * ux + vx * vx, down = uy * uy + vy * vy;
      let nx = 1, ny = 1, level = base;
      if (across <= ONE && down <= ONE) {
        // one sample, the common case: what the loops below would do, written out
        let px = u - 0.5, py = v - 0.5;
        px = px > 0 ? (px < right0 ? px : right0) : 0; py = py > 0 ? (py < low0 ? py : low0) : 0;
        const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0;
        const p = (y0 * tw + x0) * 4, q = fx > 0 ? p + 4 : p, s = fy > 0 ? p + row : p, t = fx > 0 ? s + 4 : s;
        const w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01, share = cover * weight, o = (y * rw + x) * 4;
        out[o] += (texels[p] * w00 + texels[q] * w10 + texels[s] * w01 + texels[t] * w11) * share;
        out[o + 1] += (texels[p + 1] * w00 + texels[q + 1] * w10 + texels[s + 1] * w01 + texels[t + 1] * w11) * share;
        out[o + 2] += (texels[p + 2] * w00 + texels[q + 2] * w10 + texels[s + 2] * w01 + texels[t + 2] * w11) * share;
        out[o + 3] += (texels[p + 3] * w00 + texels[q + 3] * w10 + texels[s + 3] * w01 + texels[t + 3] * w11) * share;
        continue;
      }
      const p = Math.sqrt(across), q = Math.sqrt(down);
      nx = across <= ONE ? 1 : Math.min(MOST, Math.ceil(p));
      ny = down <= ONE ? 1 : Math.min(MOST, Math.ceil(q));
      const wide = Math.max(p / nx, q / ny);
      if (wide > 1.5) level = picture.level(Math.floor(Math.log2(wide)));
      const data = level.data, w = level.w, lh = level.h, sx = w / tw, sy = lh / th, right = w - 1, low = lh - 1;
      let r = 0, gg = 0, bb = 0, aa = 0;
      for (let j = 0; j < ny; j++) {
        const oy = (j + 0.5) / ny - 0.5;
        for (let k = 0; k < nx; k++) {
          const ox = (k + 0.5) / nx - 0.5;
          // bilinear between texel centres, held at the picture's edge
          let px = (u + ux * ox + uy * oy) * sx - 0.5, py = (v + vx * ox + vy * oy) * sy - 0.5;
          px = px > 0 ? (px < right ? px : right) : 0; py = py > 0 ? (py < low ? py : low) : 0;
          const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0;
          const p = (y0 * w + x0) * 4, q = fx > 0 ? p + 4 : p, s = fy > 0 ? p + w * 4 : p, t = fx > 0 ? s + 4 : s;
          const w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01;
          r += data[p] * w00 + data[q] * w10 + data[s] * w01 + data[t] * w11;
          gg += data[p + 1] * w00 + data[q + 1] * w10 + data[s + 1] * w01 + data[t + 1] * w11;
          bb += data[p + 2] * w00 + data[q + 2] * w10 + data[s + 2] * w01 + data[t + 2] * w11;
          aa += data[p + 3] * w00 + data[q + 3] * w10 + data[s + 3] * w01 + data[t + 3] * w11;
        }
      }
      const share = (cover * weight) / (nx * ny), o = (y * rw + x) * 4;
      out[o] += r * share; out[o + 1] += gg * share; out[o + 2] += bb * share; out[o + 3] += aa * share;
    }
  }
}

/** warp()'s premultiplied sums as RGBA pixels, alpha not multiplied in (what putImageData takes) */
export function unpremultiply(sums: Float32Array, out: Uint8ClampedArray): void {
  for (let i = 0; i < out.length; i += 4) {
    const a = sums[i + 3];
    if (a <= 0) continue;
    if (a >= 254.999) { out[i] = sums[i]; out[i + 1] = sums[i + 1]; out[i + 2] = sums[i + 2]; out[i + 3] = 255; continue; }
    const k = 255 / a;
    out[i] = sums[i] * k; out[i + 1] = sums[i + 1] * k; out[i + 2] = sums[i + 2] * k; out[i + 3] = a;
  }
}
