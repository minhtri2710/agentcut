// Footage for tests/pin-track.ts: a sign on a wall, filmed by a camera that moves, drawn pixel by pixel from known homographies, so where the sign's
// corners are on every frame is known without looking at the picture. Nothing here is shared with the renderer or the tracker.
import { spawnSync } from "node:child_process";

export const W = 1920, H = 1080, FPS = 30, FRAMES = 72;
export const SCENES = ["still", "pan", "zoom", "tilt", "shake", "blur", "noise", "light", "hand", "covered", "exit", "cut", "plain", "blank"] as const;
export type Scene = (typeof SCENES)[number];
type Pt = [number, number];
type M = number[];

/** the homography that takes the four points \`from\` to \`to\`, as 9 numbers row by row */
function solve(from: Pt[], to: Pt[]): M {
  const A: number[][] = [];
  from.forEach(([x, y], i) => { const [u, v] = to[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]); });
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; }
  }
  return [...A.map((r, i) => r[8] / r[i]), 1];
}
const apply = (m: M, x: number, y: number): Pt => { const w = m[6] * x + m[7] * y + m[8]; return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w]; };

function random(seed: number) { let s = seed * 2654435761 >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

interface Tex { w: number; h: number; d: Uint8Array }
/** soft blotches under many small shapes: a wall, or what is painted on a sign */
function painted(w: number, h: number, rnd: () => number, base: number[], shapes: number, size: number, grain: number): Tex {
  const d = new Uint8Array(w * h * 3), cell = 48, gw = Math.ceil(w / cell) + 2, grid = Array.from({ length: gw * (Math.ceil(h / cell) + 2) }, () => (rnd() - 0.5) * grain);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = x / cell, gy = y / cell, x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0, g = (i: number, j: number) => grid[j * gw + i];
    const n = (g(x0, y0) * (1 - fx) + g(x0 + 1, y0) * fx) * (1 - fy) + (g(x0, y0 + 1) * (1 - fx) + g(x0 + 1, y0 + 1) * fx) * fy;
    for (let c = 0; c < 3; c++) d[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, base[c] + n));
  }
  for (let k = 0; k < shapes; k++) {
    const cx = rnd() * w, cy = rnd() * h, rx = size * (0.25 + rnd()), ry = size * (0.15 + rnd() * 0.6), round = rnd() < 0.4, col = [rnd() * 255, rnd() * 255, rnd() * 255], a = 0.35 + rnd() * 0.55;
    for (let y = Math.max(0, cy - ry | 0); y < Math.min(h, cy + ry); y++) for (let x = Math.max(0, cx - rx | 0); x < Math.min(w, cx + rx); x++) {
      if (round && ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 > 1) continue;
      const p = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) d[p + c] = d[p + c] * (1 - a) + col[c] * a;
    }
  }
  return { w, h, d };
}
const flatTex = (w: number, h: number, col: number[]): Tex => ({ w, h, d: Uint8Array.from({ length: w * h * 3 }, (_, i) => col[i % 3]) });
/** colour of \`t\` at (x, y), bilinear, into out[0..2] */
function sample(t: Tex, x: number, y: number, out: number[]) {
  const px = x < 0.5 ? 0 : x > t.w - 0.5 ? t.w - 1 : x - 0.5, py = y < 0.5 ? 0 : y > t.h - 0.5 ? t.h - 1 : y - 0.5;
  const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0, x1 = x0 < t.w - 1 ? x0 + 1 : x0, y1 = y0 < t.h - 1 ? y0 + 1 : y0;
  const a = (y0 * t.w + x0) * 3, b = (y0 * t.w + x1) * 3, c = (y1 * t.w + x0) * 3, e = (y1 * t.w + x1) * 3, d = t.d;
  for (let i = 0; i < 3; i++) out[i] = (d[a + i] * (1 - fx) + d[b + i] * fx) * (1 - fy) + (d[c + i] * (1 - fx) + d[e + i] * fx) * fy;
}

export interface Footage {
  path: string; at: number;
  /** the sign's top-left, top-right, bottom-right, bottom-left on frame n, px */
  truth: (n: number) => Pt[];
  /** "shown": it should be followed; "gone": nothing there to follow; "either": mostly hidden, following it or not is right */
  state: (n: number) => "shown" | "gone" | "either";
}

export function footage(name: Scene, seed: number, path: string): Footage {
  const rnd = random(seed * 100 + SCENES.indexOf(name) + 1), held = seed > 1, dir = rnd() < 0.5 ? -1 : 1;
  const SW = held ? 520 : 640, SH = held ? 600 : 440;
  const wall = painted(2600, 1600, rnd, held ? [96, 112, 120] : [128, 116, 100], 700, 60, 90);
  const sign = name === "plain" ? flatTex(SW, SH, [232, 232, 226]) : painted(SW, SH, rnd, held ? [40, 62, 110] : [214, 208, 190], held ? 110 : 150, held ? 46 : 36, 30);
  for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) if (name !== "plain" && (x < 14 || y < 14 || x >= SW - 14 || y >= SH - 14)) sign.d.set(held ? [230, 180, 40] : [40, 40, 46], (y * SW + x) * 3);
  const other = painted(2600, 1600, rnd, [60, 90, 70], 900, 50, 100), hand = painted(420, 520, rnd, [188, 138, 112], 260, 18, 40);
  // where the sign hangs, in the first frame's pixels
  const j = () => (rnd() - 0.5) * 60;
  const home: Pt[] = held ? [[760 + j(), 280 + j()], [1200 + j(), 220 + j()], [1230 + j(), 820 + j()], [740 + j(), 760 + j()]] : [[640 + j(), 300 + j()], [1240 + j(), 350 + j()], [1215 + j(), 760 + j()], [660 + j(), 730 + j()]];
  const cutAt = 48, T = (n: number) => n / (FRAMES - 1), wave = (n: number, f: number, phase: number) => Math.sin(2 * Math.PI * f * n / FPS + phase);
  const phases = Array.from({ length: 6 }, () => rnd() * 6.28);
  /** the camera: where the first frame's pixel (x, y) is on frame n; \`depth\` < 1 moves less (what is behind the sign) */
  const camera = (n: number, depth = 1): M => {
    let dx = 0, dy = 0, zoom = 1, turn = 0, keystone = 0;
    const u = T(n);
    if (name === "pan" || name === "cut" || name === "plain") { dx = dir * 420 * u; dy = 90 * wave(n, 0.3, phases[0]); }
    if (name === "zoom") { zoom = Math.exp((held ? -0.45 : 0.6) * u); dx = 60 * u; }
    if (name === "tilt") { keystone = dir * 0.00022 * Math.sin(Math.PI * u); turn = dir * 0.14 * u; dx = -120 * dir * u; }
    if (name === "shake") { dx = 22 * wave(n, 7.3, phases[0]) + 12 * wave(n, 11.1, phases[1]); dy = 18 * wave(n, 8.7, phases[2]) + 9 * wave(n, 13, phases[3]); turn = 0.02 * wave(n, 5.5, phases[4]); }
    if (name === "blur") { dx = dir * (300 * wave(n, 0.8, 0) + 30 * wave(n, 5, phases[1])); dy = 60 * wave(n, 1.3, 0); }
    if (name === "noise" || name === "light" || name === "hand" || name === "covered") { dx = dir * 140 * u; dy = 40 * wave(n, 0.5, 0); zoom = 1 + 0.12 * u; turn = 0.03 * u; }
    if (name === "exit") { dx = dir * 1650 * Math.sin(Math.PI * u) ** 2; }
    const cos = Math.cos(turn) * zoom, sin = Math.sin(turn) * zoom, cx = W / 2, cy = H / 2;
    const m: M = [cos, -sin, cx - cos * cx + sin * cy + dx * depth, sin, cos, cy - sin * cx - cos * cy + dy * depth, 0, 0, 1];
    if (keystone) { const k: M = [1, 0, 0, 0, 1, 0, keystone, 0, 1 - keystone * cx]; return [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => k[r * 3] * m[c] + k[r * 3 + 1] * m[3 + c] + k[r * 3 + 2] * m[6 + c])); }
    return m;
  };
  const truth = (n: number): Pt[] => {
    if (name === "blank") return [[300, 330], [760, 350], [750, 700], [310, 690]];
    const c = camera(n);
    return home.map(([x, y]) => apply(c, x, y));
  };
  const corners = (w: number, h: number): Pt[] => [[0, 0], [w, 0], [w, h], [0, h]];
  // the hand: where its middle is on frame n, and how large
  const handAt = (n: number): [number, number, number] | null => {
    if (name !== "hand" && name !== "covered") return null;
    const u = (n - 18) / (name === "hand" ? 40 : 30);
    if (u < 0 || u > 1) return null;
    const mid = apply(camera(n), (home[0][0] + home[2][0]) / 2, (home[0][1] + home[2][1]) / 2);
    return name === "hand" ? [mid[0] - 700 + 1400 * u, mid[1] + 120, 1] : [mid[0] - 2400 + 4800 * u, mid[1], 3.4];
  };
  /** the share of the sign that can be seen on frame n */
  const share = (n: number) => {
    const S = solve(corners(1, 1), truth(n)), h = handAt(n);
    let seen = 0, count = 0;
    for (let v = 0.01; v < 1; v += 0.02) for (let u = 0.01; u < 1; u += 0.02) {
      const [x, y] = apply(S, u, v);
      count++;
      if (x >= 0 && y >= 0 && x < W && y < H && !(h && ((x - h[0]) / (150 * h[2])) ** 2 + ((y - h[1]) / (230 * h[2])) ** 2 < 1)) seen++;
    }
    return seen / count;
  };
  const state = (n: number) => {
    if (name === "blank" || name === "plain" || (name === "cut" && n >= cutAt)) return "gone" as const;
    const s = share(n);
    return s > 0.55 ? "shown" as const : s < 0.1 ? "gone" as const : "either" as const;
  };
  const at = name === "shake" || name === "tilt" || name === "light" ? 36 : 0;

  const noisy = name === "noise", buf = Buffer.alloc(W * H * 3), frames: Buffer[] = [];
  const grain = Float32Array.from({ length: 1 << 16 }, () => (rnd() + rnd() + rnd() - 1.5) * 2);
  const enc = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "pipe:0",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", noisy ? "32" : "17", "-pix_fmt", "yuv420p", path], { input: Buffer.concat(render()), maxBuffer: 1 << 26 });
  if (enc.status !== 0) throw new Error(String(enc.stderr));
  return { path, at, truth, state };

  function render() {
    for (let n = 0; n < FRAMES; n++) {
      const cut = name === "cut" && n >= cutAt, light = name === "light" ? 1 - 0.5 * Math.sin(Math.PI * T(n) * 1.4) : 1;
      // motion blur: a shutter open for 0.6 of a frame, sampled so finely (a copy every 1.5 px at most) that it smears and leaves no ghosts
      const travel = name === "blur" ? Math.max(...truth(n + 0.3).map((p, i) => Math.hypot(p[0] - truth(n - 0.3)[i][0], p[1] - truth(n - 0.3)[i][1]))) : 0;
      const copies = name === "blur" ? Math.max(2, Math.ceil(travel / 1.5)) : 1, shutter = Array.from({ length: copies }, (_, i) => (copies > 1 ? -0.3 + (0.6 * (i + 0.5)) / copies : 0));
      const sum = copies > 1 ? new Float32Array(W * H * 3) : null;
      for (const off of shutter) {
        const t = n + off, C = camera(t), wallAt = camera(t, 0.8), toWall = solve(corners(W, H).map(([x, y]) => apply(wallAt, x, y)), corners(W, H));
        const S = name === "blank" || cut ? null : solve(corners(SW, SH), home.map(([x, y]) => apply(C, x, y)));
        const toSign = S && solve(corners(SW, SH).map(([x, y]) => apply(S, x, y)), corners(SW, SH));
        const h = handAt(t), px = [0, 0, 0], acc = [0, 0, 0];
        const shade = (x: number, y: number) => {
          if (h && ((x - h[0]) / (150 * h[2])) ** 2 + ((y - h[1]) / (230 * h[2])) ** 2 < 1) return sample(hand, (x - h[0]) / h[2] + 210, (y - h[1]) / h[2] + 260, px);
          if (toSign) { const [u, v] = apply(toSign, x, y); if (u >= 0 && v >= 0 && u <= SW && v <= SH) return sample(sign, u, v, px); }
          const [u, v] = apply(toWall, x, y);
          if (name === "blank" && u > 100 && u < 900 && v > 150 && v < 900) { px[0] = 150; px[1] = 150; px[2] = 146; return; }
          sample(cut ? other : wall, u + 340, v + 260, px);
        };
        const edges = S ? corners(SW, SH).map(([x, y]) => apply(S, x, y)) : [];
        const nearEdge = (x: number, y: number) => edges.some(([x0, y0], k) => {
          const [x1, y1] = edges[(k + 1) % 4], dx = x1 - x0, dy = y1 - y0, l = dx * dx + dy * dy, s = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l));
          return Math.abs(x - x0 - s * dx) < 1.5 && Math.abs(y - y0 - s * dy) < 1.5;
        });
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const p = (y * W + x) * 3;
          if (nearEdge(x + 0.5, y + 0.5)) {
            acc[0] = acc[1] = acc[2] = 0;
            for (const oy of [0.25, 0.75]) for (const ox of [0.25, 0.75]) { shade(x + ox, y + oy); for (let c = 0; c < 3; c++) acc[c] += px[c] / 4; }
            for (let c = 0; c < 3; c++) px[c] = acc[c];
          } else shade(x + 0.5, y + 0.5);
          const gain = name === "light" ? light * (1 + 0.35 * Math.sin((x + y * 0.5) / 700 + T(n) * 5)) : 1;
          for (let c = 0; c < 3; c++) {
            const v = px[c] * gain;
            if (sum) sum[p + c] += v / shutter.length; else buf[p + c] = Math.max(0, Math.min(255, v + (noisy ? grain[(p + c + n * 7919) & 65535] * 14 : 0)));
          }
        }
      }
      if (sum) for (let i = 0; i < sum.length; i++) buf[i] = sum[i];
      frames.push(Buffer.from(buf));
    }
    return frames;
  }
}
