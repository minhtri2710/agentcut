// Corner pin: a picture, video, text or shape clip laid on a slanted plane by four canvas points. Where the picture lands is judged by a perspective
// mapping written here, apart from the renderer (a homography solved by elimination, supersampled), on frames from the renderer and from a render.
// Run: bun tests/pin.ts          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, clipOf, failures, ff, makeTmp, removeTmp, undoLatest } from "./harness.ts";

const tmp = makeTmp("pin");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();

type Q = number[][];
const W = 1280, H = 720, SW = 800, SH = 600;
const rgbOf = (f: string, extra: string[] = []) => spawnSync("ffmpeg", ["-v", "error", ...extra, "-i", f, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1 << 27 }).stdout;

/** the projective map that takes the four points `from` to `to` */
function homography(from: Q, to: Q) {
  const A: number[][] = [];
  from.forEach(([x, y], i) => { const [u, v] = to[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]); });
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; }
  }
  const h = A.map((r, i) => r[8] / r[i]);
  return (x: number, y: number): [number, number] => { const w = h[6] * x + h[7] * y + 1; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w]; };
}
const corners = (w: number, h: number): Q => [[0, 0], [w, 0], [w, h], [0, h]];
/** `src` (sw x sh) laid on `quad` over black, 8x8 samples a pixel */
function reference(src: Buffer, sw: number, sh: number, quad: Q) {
  const inv = homography(quad, corners(sw, sh)), out = Buffer.alloc(W * H * 3), N = 8;
  const xs = quad.map((p) => p[0]), ys = quad.map((p) => p[1]);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(H, Math.max(...ys)); y++) for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(W, Math.max(...xs)); x++) {
    const s = [0, 0, 0];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const [u, v] = inv(x + (i + 0.5) / N, y + (j + 0.5) / N);
      if (u < 0 || v < 0 || u > sw || v > sh) continue;
      const px = Math.min(sw - 1, Math.max(0, u - 0.5)), py = Math.min(sh - 1, Math.max(0, v - 0.5)), x0 = px | 0, y0 = py | 0, x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1), fx = px - x0, fy = py - y0;
      for (let c = 0; c < 3; c++) s[c] += (src[(y0 * sw + x0) * 3 + c] * (1 - fx) + src[(y0 * sw + x1) * 3 + c] * fx) * (1 - fy) + (src[(y1 * sw + x0) * 3 + c] * (1 - fx) + src[(y1 * sw + x1) * 3 + c] * fx) * fy;
    }
    for (let c = 0; c < 3; c++) out[(y * W + x) * 3 + c] = Math.round(s[c] / (N * N));
  }
  return out;
}
/** is the pixel centre at least `by` px inside the shape (clockwise on screen)? a negative `by`: within that far outside it */
const inside = (quad: Q, x: number, y: number, by: number) => quad.every(([x0, y0], k) => { const [x1, y1] = quad[(k + 1) % 4]; return ((x1 - x0) * (y - y0) - (y1 - y0) * (x - x0)) / Math.hypot(x1 - x0, y1 - y0) > by; });
function diff(a: Buffer, b: Buffer, where?: (x: number, y: number) => boolean) {
  let sum = 0, n = 0, max = 0;
  for (let p = 0; p < a.length / 3; p++) { if (where && !where((p % W) + 0.5, Math.floor(p / W) + 0.5)) continue; for (let c = 0; c < 3; c++) { const d = Math.abs(a[p * 3 + c] - b[p * 3 + c]); sum += d; n++; if (d > max) max = d; } }
  return { mean: n ? sum / n : NaN, max, px: n / 3 };
}
const px = (rgb: Buffer, x: number, y: number) => [...rgb.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];

// ---- fixtures: dots at the grid crossings of an 800x600 picture, a busy picture, a half-transparent white one, two flat colours side by side
const dots = join(tmp, "dots.png"), busy = join(tmp, "busy.png"), half = join(tmp, "half.png"), split2 = join(tmp, "two.png"), movie = join(tmp, "busy.mp4"), lines = join(tmp, "lines.png");
const points: Q = [];
for (let y = 100; y < SH; y += 100) for (let x = 100; x < SW; x += 100) points.push([x, y]);
{
  const rgb = Buffer.alloc(SW * SH * 3);
  for (const [cx, cy] of points) for (let y = cy - 8; y < cy + 8; y++) for (let x = cx - 8; x < cx + 8; x++) rgb.fill(Math.round(255 * Math.min(1, Math.max(0, 7 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)))), (y * SW + x) * 3, (y * SW + x) * 3 + 3);
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${SW}x${SH}`, "-i", "pipe:0", "-frames:v", "1", dots], { input: rgb });
  if (r.status !== 0) throw new Error(String(r.stderr));
}
ff("-f", "lavfi", "-i", `testsrc2=size=${SW}x${SH}:rate=1:duration=1`, "-frames:v", "1", "-pix_fmt", "rgb24", busy);
ff("-f", "lavfi", "-i", `color=c=white:size=${SW}x${SH}`, "-vf", "format=rgba,colorchannelmixer=aa=0.5", "-frames:v", "1", "-pix_fmt", "rgba", half);
ff("-f", "lavfi", "-i", "color=c=red:size=400x600", "-f", "lavfi", "-i", "color=c=blue:size=400x600", "-filter_complex", "[0][1]hstack,format=rgb24", "-frames:v", "1", split2);
ff("-f", "lavfi", "-i", "color=c=white:size=1200x800", "-vf", "drawgrid=w=40:h=40:t=20:c=black,format=rgb24", "-frames:v", "1", lines);
ff("-loop", "1", "-i", busy, "-t", "4", "-r", "30", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", movie);

let seq = 0;
async function mk(clip: Record<string, unknown>, bg = "#000000", settings: Record<string, unknown> = {}) {
  const d = join(tmp, "p" + seq++);
  api.create(d, { preset: "720p" });
  await applyLatest(d, [{ op: "set_settings", fps: 30, ...settings }, { op: "add_clip", track: "main", type: "color", color: bg, duration: 4 }, { op: "add_clip", track: "overlay", id: "p", at: 0, duration: 4, ...clip }]);
  return d;
}
let shot = 0;
async function frame(d: string, t = 1) {
  const out = join(tmp, `f${shot++}.png`);
  await api.frame(d, t, { out, scale: 1 });
  return rgbOf(out);
}
const refusal = (p: Promise<unknown>) => p.then(() => "accepted", (e: any) => `${e?.message} | ${e?.hint} | ${JSON.stringify(e)}`);

const MILD: Q = [[200, 130], [1000, 170], [990, 600], [190, 630]];
const STRONG: Q = [[330, 80], [800, 270], [770, 430], [100, 670]];
const SMALL: Q = [[600, 330], [760, 350], [750, 440], [605, 430]];

console.log("grid crossings land where perspective puts them");
for (const [name, quad, bound] of [["mild", MILD, 0.3], ["strong", STRONG, 0.5], ["160 px wide", SMALL, 1]] as const) {
  const rgb = await frame(await mk({ src: dots, corners: quad })), map = homography(corners(SW, SH), quad);
  let worst = 0;
  for (const [x, y] of points) {
    const [cx, cy] = map(x, y), [ax, ay] = map(x + 10, y), [bx, by] = map(x, y + 10), R = Math.ceil(Math.max(Math.hypot(ax - cx, ay - cy), Math.hypot(bx - cx, by - cy)));
    let sx = 0, sy = 0, s = 0;
    for (let j = Math.floor(cy) - R; j <= cy + R; j++) for (let i = Math.floor(cx) - R; i <= cx + R; i++) { const v = rgb[(j * W + i) * 3]; sx += v * (i + 0.5); sy += v * (j + 0.5); s += v; }
    worst = Math.max(worst, s ? Math.hypot(sx / s - cx, sy / s - cy) : Infinity);
  }
  check(`${name}: all ${points.length} crossings within ${bound} px`, worst <= bound, worst);
}
{
  // the middle of the picture is not the average of the corners: an affine or two-triangle drawing would put it there
  const [mx, my] = homography(corners(SW, SH), STRONG)(SW / 2, SH / 2), ax = STRONG.reduce((a, p) => a + p[0], 0) / 4, ay = STRONG.reduce((a, p) => a + p[1], 0) / 4;
  check("strong: the middle is far from the corners' average", Math.hypot(mx - ax, my - ay) > 30, Math.hypot(mx - ax, my - ay));
}

console.log("the picture itself, smooth edges and no seams");
const src = rgbOf(busy);
for (const [name, quad, bound] of [["mild", MILD, 1], ["strong", STRONG, 1], ["160 px wide", SMALL, 1]] as const) {
  const rgb = await frame(await mk({ src: busy, corners: quad })), ref = reference(src, SW, SH, quad);
  const all = diff(rgb, ref, (x, y) => inside(quad, x, y, -3));
  check(`${name}: mean difference from the reference over the shape and its edge <= ${bound}`, all.mean <= bound, all);
}
{
  const rgb = await frame(await mk({ src: half, corners: STRONG }));
  const d = diff(rgb, Buffer.alloc(rgb.length, 128), (x, y) => inside(STRONG, x, y, 1.5));
  check("half-transparent: every inside pixel is the same, no seam or double blend", d.max <= 2 && d.px > 50000, d);
  let partial = 0, out = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = rgb[(y * W + x) * 3];
    if (v > 12 && v < 116) partial++;
    if (v > 2 && !inside(STRONG, x + 0.5, y + 0.5, -1)) out++;
  }
  check("edges are antialiased and nothing is drawn outside the shape", partial > 500 && out === 0, { partial, out });
}
{
  // a fine pattern shrunk 7x, moved a quarter pixel at a time: an aliasing draw changes its level from step to step
  const msrc = rgbOf(lines), levels: number[] = [], diffs: number[] = [];
  for (let k = 0; k < 6; k++) {
    const q = SMALL.map(([x, y]) => [x + k / 4, y + k / 8]), rgb = await frame(await mk({ src: lines, corners: q }));
    let s = 0, n = 0;
    for (let y = 360; y < 420; y++) for (let x = 630; x < 730; x++) { s += rgb[(y * W + x) * 3]; n++; }
    levels.push(s / n);
    diffs.push(diff(rgb, reference(msrc, 1200, 800, q), (x, y) => inside(q, x, y, 1)).mean);
  }
  check("a small mark does not shimmer as it moves by parts of a pixel", Math.max(...levels) - Math.min(...levels) < 3 && Math.max(...diffs) < 3, { levels, diffs });
}

console.log("footage, the same frame in preview and render");
{
  const still = await mk({ src: busy, corners: STRONG }), video = await mk({ src: movie, corners: STRONG });
  const a = await frame(still), b = await frame(video);
  check("a video frame is laid like the same still", diff(a, b).mean < 1, diff(a, b));
  const styled = await mk({ src: movie, corners: STRONG, border: { color: "#00ff00", width: 10 } });
  const g = await frame(styled), [ex, ey] = homography(corners(SW, SH), STRONG)(SW / 2, 0).map(Math.round);
  check("a border is drawn along the slanted edge", px(g, ex, ey)[1] > 200 && px(g, ex, ey)[0] < 80, px(g, ex, ey));
  for (const [name, d] of [["still", still], ["video", video]] as const) {
    for (const draft of [true, false]) {
      const out = join(tmp, `r${shot++}.mp4`);
      await api.render(d, { out, draft });
      const want = await frame(d, 1);
      const got = rgbOf(out, ["-ss", "1"]);
      if (got.length === want.length) check(`${name}: the ${draft ? "draft" : "final"} render shows the preview's frame`, diff(got, want).mean < 3, diff(got, want));
      else {
        const small = join(tmp, `s${shot++}.png`), dims = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", out], { encoding: "utf8" }).stdout.trim().split("x");
        const full = join(tmp, `w${shot++}.png`);
        await api.frame(d, 1, { out: full, scale: 1 });
        ff("-i", full, "-vf", `scale=${dims[0]}:${dims[1]}:flags=area`, small);
        const x = rgbOf(out, ["-ss", "1"]), y = rgbOf(small);
        let sum = 0; for (let i = 0; i < x.length; i++) sum += Math.abs(x[i] - y[i]);
        check(`${name}: the ${draft ? "draft" : "final"} render shows the preview's frame`, x.length === y.length && sum / x.length < 5, sum / x.length);
      }
    }
  }
}

console.log("footage finer than its shape shows");
{
  const fine = join(tmp, "fine.mp4"), grid = join(tmp, "grid.mp4");
  ff("-loop", "1", "-i", busy, "-t", "2", "-r", "30", "-vf", "scale=3200:2400:flags=neighbor:out_color_matrix=bt709", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", "-colorspace", "bt709", fine); // tagged: untagged HD is read as bt709
  ff("-loop", "1", "-i", lines, "-t", "2", "-r", "30", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", grid);
  const whole = rgbOf(fine);
  for (const [name, quad] of [["mild", MILD], ["160 px wide", SMALL]] as const) {
    const rgb = await frame(await mk({ src: fine, corners: quad }));
    const off = diff(rgb, reference(whole, 3200, 2400, quad), (x, y) => inside(quad, x, y, -3));
    check(`${name}: a 3200 px wide video matches the reference (mean <= 2)`, off.mean <= 2, off);
  }
  const msrc = rgbOf(lines), levels: number[] = [], diffs: number[] = [];
  for (let k = 0; k < 6; k++) {
    const q = SMALL.map(([x, y]) => [x + k / 4, y + k / 8]), rgb = await frame(await mk({ src: grid, corners: q }));
    let s = 0, n = 0;
    for (let y = 360; y < 420; y++) for (let x = 630; x < 730; x++) { s += rgb[(y * W + x) * 3]; n++; }
    levels.push(s / n);
    diffs.push(diff(rgb, reference(msrc, 1200, 800, q), (x, y) => inside(q, x, y, 1)).mean);
  }
  check("a small mark in footage does not shimmer as it moves by parts of a pixel", Math.max(...levels) - Math.min(...levels) < 3 && Math.max(...diffs) < 3, { levels, diffs });
}

console.log("size, fit, crop, mask, opacity, off the canvas");
{
  // on a square shape without size, 800x600 is stretched over it; with the surface's own 1:1 and contain it keeps its shape, with margins
  const q: Q = [[340, 60], [940, 60], [940, 660], [340, 660]];
  const stretched = await frame(await mk({ src: split2, corners: q })), kept = await frame(await mk({ src: split2, corners: q, size: [600, 600], fit: "contain" }));
  check("without size the whole source reaches the corners", px(stretched, 345, 65)[0] > 200 && px(stretched, 935, 655)[2] > 200);
  check("size + contain keeps the picture's shape inside the surface", px(kept, 345, 65)[0] < 20 && px(kept, 345, 360)[0] > 200 && px(kept, 935, 360)[2] > 200, [px(kept, 345, 65), px(kept, 345, 360)]);
  const cropped = await frame(await mk({ src: split2, corners: q, crop: { left: 0.5 } }));
  check("crop: the corners hold what is left of the source", px(cropped, 345, 360)[2] > 200 && px(cropped, 345, 360)[0] < 20, px(cropped, 345, 360));
  const masked = await frame(await mk({ src: split2, corners: q, mask: { shape: "circle" } }));
  check("mask is cut from the flat picture", px(masked, 345, 65)[0] < 20 && px(masked, 640, 360)[0] + px(masked, 640, 360)[2] > 200);
  const faint = await frame(await mk({ src: split2, corners: q, opacity: 0.5 }));
  check("opacity", Math.abs(px(faint, 400, 360)[0] - 127) < 5, px(faint, 400, 360));
  const off = await frame(await mk({ src: split2, corners: [[-200, -100], [500, 100], [480, 500], ["-10%", "90%"]] }));
  check("corners outside the canvas: the part inside is drawn", px(off, 2, 200)[0] > 200 && px(off, 700, 360)[0] < 20, [px(off, 2, 200)]);
}

console.log("text and shape");
{
  const d = await mk({ track: "text", text: "SALE", font_size: 120, color: "#ffffff", preset: "title_bold", position: undefined, corners: MILD });
  const rgb = await frame(d);
  let out = 0, on = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (rgb[(y * W + x) * 3] > 200) { on++; if (!inside(MILD, x + 0.5, y + 0.5, -2)) out++; }
  check("a preset's place is not applied to pinned text", (await clipOf(d, "p")).position === undefined && (await clipOf(d, "p")).y === undefined);
  check("text lies inside its shape", on > 2000 && out === 0, { on, out });
  const s = await frame(await mk({ type: "shape", shape: "rect", fill: "#ff0000", size: [400, 300], corners: STRONG }));
  const d2 = diff(s, reference(Buffer.from(Array.from({ length: 4 * 4 }, () => [255, 0, 0]).flat()), 4, 4, STRONG), (x, y) => inside(STRONG, x, y, 2));
  check("a rect fills exactly the shape", d2.max <= 4, d2);
}

console.log("moving corners, animation and motion blur");
{
  const shift = (q: Q, dx: number, dy: number) => q.map(([x, y]) => [x + dx, y + dy]);
  const to: Q = [[500, 200], [1100, 120], [1200, 640], [450, 600]];
  const d = await mk({ src: busy, keyframes: { corners: [[0, SMALL], [2, to]] } });
  const mid = SMALL.map(([x, y], i) => [(x + to[i][0]) / 2, (y + to[i][1]) / 2]);
  const got = await frame(d, 1);
  check("between two keys each corner goes straight", diff(got, reference(src, SW, SH, mid), (x, y) => inside(mid, x, y, -3)).mean < 3);
  const slide = { keyframes: { corners: [[0.4, MILD], [0.6, shift(MILD, 240, 0)]] } };
  const sharp = await frame(await mk({ src: split2, ...slide }), 0.5), blurred = await frame(await mk({ src: split2, ...slide, motion_blur: true }), 0.5);
  const mixed = (rgb: Buffer) => { let n = 0; for (let x = 200; x < 1180; x++) { const [r, , b] = px(rgb, x, 380); if (r > 25 && r < 230 && b > 25 && b < 230) n++; } return n; };
  check("motion blur smears moving corners", mixed(sharp) <= 3 && mixed(blurred) > 12, [mixed(sharp), mixed(blurred)]);
  const e = await mk({ src: split2, corners: MILD, enter: { type: "slide_left", duration: 1 } });
  check("enter moves the shape", diff(await frame(e, 0.1), await frame(e, 2)).mean > 5 && diff(await frame(e, 2), await frame(await mk({ src: split2, corners: MILD }), 2)).mean < 0.01);
}

console.log("refused shapes and combinations");
{
  const d = await mk({ src: busy, corners: MILD });
  const set = (patch: Record<string, unknown>) => refusal(applyLatest(d, [{ op: "update_clip", id: "p", set: patch }]));
  const keys = (list: unknown) => refusal(applyLatest(d, [{ op: "set_keyframes", id: "p", prop: "corners", keyframes: list }]));
  const bad: [string, unknown][] = [
    ["crossed", [[100, 100], [500, 400], [500, 100], [100, 400]]], ["concave", [[100, 100], [500, 100], [250, 180], [100, 400]]],
    ["mirrored", [[500, 100], [100, 100], [100, 400], [500, 400]]], ["collapsed", [[100, 100], [500, 100], [500, 100.2], [100, 100.2]]],
    ["three points", [[100, 100], [500, 100], [500, 400]]], ["not a number", [[100, 100], [500, "a"], [500, 400], [100, 400]]], ["huge", [[0, 0], [1e9, 0], [1e9, 500], [0, 500]]],
  ];
  for (const [name, q] of bad) { const r = await set({ corners: q }); check(`refused: ${name}`, r !== "accepted" && /corner/i.test(r), r); }
  // each key is fine, the way between them is not: the square turns inside out through a line
  const a: Q = [[100, 100], [500, 100], [500, 400], [100, 400]], b: Q = [[500, 400], [100, 400], [100, 100], [500, 100]];
  const r1 = await keys([[0, a], [2, b]]);
  check("refused: a shape that collapses between two keys", r1 !== "accepted" && /corner/i.test(r1), r1);
  const r2 = await keys([[0, a], [1, [[100, 100], [500, 100], [500, 112], [100, 112]], "back_out"]]);
  check("refused: an easing that overshoots into a mirrored shape", r2 !== "accepted" && /corner/i.test(r2), r2);
  for (const [name, patch] of [["x", { x: 100 }], ["y", { y: 100 }], ["position", { position: "top" }], ["margin", { margin: "5%" }], ["scale", { scale: 1.2 }], ["scale_x", { scale_x: 1.2 }], ["scale_y", { scale_y: 1.2 }], ["rotation", { rotation: 5 }], ["fit blur", { fit: "blur" }]] as const) {
    const r = await set(patch);
    check(`refused beside corners: ${name}`, r !== "accepted" && /corner|pinned clip/i.test(r), r);
  }
  for (const prop of ["x", "y", "scale", "rotation"]) {
    const r = await refusal(applyLatest(d, [{ op: "set_keyframes", id: "p", prop, keyframes: [[0, 1], [1, 2]] }]));
    check(`refused beside corners: keyframes.${prop}`, r !== "accepted" && /corner/i.test(r), r);
  }
  const colour = await refusal(applyLatest(d, [{ op: "add_clip", track: "overlay", type: "color", color: "red", duration: 1, at: 0, corners: MILD }]));
  check("refused: a type that cannot be pinned", colour !== "accepted", colour);
  await applyLatest(d, [{ op: "add_clip", track: "extra", id: "o", src: busy, at: 0, duration: 4, size: [100, 100] }, { op: "add_clip", track: "clips", id: "v", src: movie, at: 0, duration: 4 }]);
  const tr = await refusal(applyLatest(d, [{ op: "track_to", id: "p", target: "v" }]));
  check("refused: track_to of a pinned clip", tr !== "accepted" && /pinned to corners/.test(tr), tr);
  await applyLatest(d, [{ op: "update_clip", id: "v", set: { corners: MILD } }]);
  for (const [name, op] of [["track_to following a pinned clip", { op: "track_to", id: "o", target: "v" }], ["auto_reframe of a pinned clip", { op: "auto_reframe", id: "v" }]] as const) {
    const r = await refusal(applyLatest(d, [op]));
    check(`refused: ${name}`, r !== "accepted" && /corners/.test(r), r);
  }
  await applyLatest(d, [{ op: "update_clip", id: "p", set: { corners: null } }]);
  check("unpinned: corners are gone", (await clipOf(d, "p")).corners === undefined);
}

console.log("edits keep the shape on the same moments");
{
  const to: Q = [[500, 200], [1100, 120], [1200, 640], [450, 600]];
  const moving = { src: movie, keyframes: { corners: [[0, MILD], [4, to]] } };
  const whole = await mk(moving), before = [await frame(whole, 1), await frame(whole, 3)];
  await applyLatest(whole, [{ op: "split_clip", id: "p", at: 2 }]);
  check("split: both halves draw what the clip drew", diff(await frame(whole, 1), before[0]).mean < 0.01 && diff(await frame(whole, 3), before[1]).mean < 0.01);
  await undoLatest(whole);
  check("undo: one clip, its keys as written", JSON.stringify((await clipOf(whole, "p")).keyframes.corners) === JSON.stringify(moving.keyframes.corners));
  await applyLatest(whole, [{ op: "trim_clip", id: "p", trim_start: 1 }, { op: "move_clip", id: "p", at: 1 }]);
  check("trim: the shape stays on its moment", diff(await frame(whole, 3), before[1]).mean < 0.01, diff(await frame(whole, 3), before[1]));
  const fast = await mk(moving);
  await applyLatest(fast, [{ op: "update_clip", id: "p", set: { speed: 2 } }]);
  check("speed: keys are scaled with the clip", diff(await frame(fast, 0.5), before[0], (x, y) => inside(MILD, x, y, -200)).mean < 1 && (await clipOf(fast, "p")).keyframes.corners[1][0] === 2, (await clipOf(fast, "p")).keyframes);
  const nested = await mk(moving);
  await applyLatest(nested, [{ op: "make_compound", ids: ["p"], name: "box" }]);
  check("inside a compound the clip draws as it did", diff(await frame(nested, 1), before[0]).mean < 0.01 && diff(await frame(nested, 3), before[1]).mean < 0.01, diff(await frame(nested, 1), before[0]));
  const copy = await mk({ src: busy, corners: STRONG });
  await applyLatest(copy, [{ op: "duplicate_clip", id: "p", at: 0, track: "text" }]);
  const all = (await api.info(copy, "json")).timeline.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.corners);
  check("duplicate keeps the corners", all.length === 2 && JSON.stringify(all[0].corners) === JSON.stringify(all[1].corners));
  const packed = join(tmp, "packed");
  await api.packageProject(copy, { out: packed } );
  check("package keeps the corners and draws them", JSON.stringify((await clipOf(packed, "p")).corners) === JSON.stringify(STRONG) && diff(await frame(packed), await frame(copy)).mean < 0.01);
}

console.log("text that comes in: a letter stands where it stands in the complete text");
{
  const lit = (rgb: Buffer) => { const on: number[] = []; for (let p = 0; p < W * H; p++) if (rgb[p * 3] > 200) on.push(p); return on; };
  const words = { track: "text", text: "SPRING SALE\nnow on", font_size: 110, color: "#ffffff", corners: STRONG };
  const cases: [string, Record<string, unknown>, number][] = [
    ["enter typewriter", { enter: { type: "typewriter", duration: 2 } }, 0.8],
    ["the typewriter preset, with a border and rounded corners", { preset: "typewriter", color: "#ffffff", enter: { type: "typewriter", duration: 2 }, border: { color: "#800000", width: 8 }, radius: 20 }, 0.8],
    ["enter words", { enter: { type: "words", duration: 2 } }, 0.8],
    ["reveal by letter", { reveal: { unit: "grapheme", stagger: 0.1, duration: 0.2, rise: 0 } }, 0.75],
    ["reveal by word, on a background", { reveal: { unit: "word", stagger: 0.6, duration: 0.2, rise: 0 }, background: { color: "#202020" } }, 0.75],
  ];
  for (const [name, extra, early] of cases) {
    const d = await mk({ ...words, ...extra }), part = lit(await frame(d, early)), all = await frame(d, 3.5), whole = lit(all);
    const astray = part.filter((p) => all[p * 3] < 180).length;
    check(`${name}: partly shown`, part.length > 300 && part.length < 0.8 * whole.length, { part: part.length, whole: whole.length });
    check(`${name}: every lit pixel is lit in the complete text`, astray <= 0.005 * part.length, { astray, part: part.length });
  }
}

console.log("a frame is its time alone, whatever was drawn before it");
{
  const { Renderer } = await import("../src/render.ts"), { Project } = await import("../src/project.ts"), { resolve } = await import("../src/model.ts");
  const footage = join(tmp, "moving.mp4");
  ff("-f", "lavfi", "-i", `testsrc2=size=${SW}x${SH}:rate=30:duration=4`, "-c:v", "libx264", "-g", "15", "-pix_fmt", "yuv420p", footage);
  const shift = (q: Q, dx: number) => q.map(([x, y]) => [x + dx, y]);
  const d = await mk({ src: footage, keyframes: { corners: [[0, SMALL], [1.5, MILD], [2, MILD]] }, motion_blur: true });
  await applyLatest(d, [
    { op: "add_clip", track: "still-shape", src: footage, at: 0, duration: 4, corners: shift(SMALL, -500), border: { color: "#00ff00", width: 6 }, shadow: true },
    { op: "add_clip", track: "picture", src: busy, at: 0, duration: 4, corners: shift(SMALL, 420), radius: 30 },
    { op: "add_clip", track: "moving-picture", src: split2, at: 0, duration: 4, keyframes: { corners: [[0, shift(SMALL, -550)], [4, shift(SMALL, -350)]] } },
    { op: "add_clip", track: "words", type: "text", text: "COMING SOON", font_size: 90, at: 0, duration: 4, enter: { type: "typewriter", duration: 3 }, corners: [[150, 40], [900, 70], [880, 200], [170, 190]] },
    { op: "add_clip", track: "letters", type: "text", text: "again", font_size: 90, at: 0, duration: 4, reveal: { stagger: 0.4 }, keyframes: { corners: [[0, [[300, 500], [700, 520], [690, 660], [310, 650]]], [3, [[500, 500], [900, 520], [890, 660], [510, 650]]]] } },
  ]);
  const pj = new Project(d), load = () => pj.absolutized(resolve(pj.load())), times = [0.2, 0.7, 1.1, 1.6, 1.9, 2.4, 3.2, 3.8], scales = [1, 0.5];
  const draw = async (r: InstanceType<typeof Renderer>, t: number) => { await r.frame(t); return r.pixels(); };
  const alone = new Map<string, Buffer>();
  for (const s of scales) for (const t of times) { const r = new Renderer(load(), s); alone.set(`${s}@${t}`, await draw(r, t)); await r.close(); }
  const orders = { forwards: times, "forwards, each twice": times.flatMap((t) => [t, t]), backwards: [...times].reverse(), seeking: [3.2, 0.7, 3.8, 1.6, 0.2, 2.4, 1.1, 1.9, 0.7] };
  for (const [name, order] of Object.entries(orders)) {
    // one renderer per scale, their frames interleaved
    const rs = scales.map((s) => new Renderer(load(), s)), off: string[] = [];
    for (const t of order) for (const [i, s] of scales.entries()) if (!(await draw(rs[i], t)).equals(alone.get(`${s}@${t}`)!)) off.push(`${s}@${t}`);
    await Promise.all(rs.map((r) => r.close()));
    check(`${name}: every frame is the frame drawn alone`, off.length === 0, off);
  }
  check("the footage and the text do change from frame to frame", times.every((t, i) => !i || !alone.get(`1@${t}`)!.equals(alone.get(`1@${times[i - 1]}`)!)));
}

console.log("the page's key editor and pinned clips");
{
  const { DEFINES } = await import("../src/ui-defines.ts"), { kfMoveBatch } = await import("../src/ui/edits.ts");
  check("Add key never offers corners: a key there is four points, and the editor holds one number", !DEFINES.FORM.animatable.includes("corners") && DEFINES.FORM.animatable.includes("opacity"), DEFINES.FORM.animatable);
  const moved = kfMoveBatch({ id: "p", type: "image", start: 0, duration: 4, keyframes: { corners: [{ t: 0, v: MILD }, { t: 2, v: STRONG, ease: "ease_in" }] } } as any, 2, 0.5);
  check("dragging a corners tick on the timeline moves the key with its four points", JSON.stringify(moved) === JSON.stringify([{ op: "set_keyframes", id: "p", prop: "corners", keyframes: [[0, MILD], [2.5, STRONG, "ease_in"]] }]), moved);
}

console.log("pinning where the clip is drawn");
{
  // the page's "Pin to a surface" starts from api.pinStart: at full scale the pinned frame is the frame before it
  const full = async (d: string) => rgbOf((await api.frame(d, 0.5, { scale: 1 }) as any).image);
  for (const [name, clip] of [
    ["a turned, scaled picture", { src: dots, size: [320, 240], x: 700, y: 360, rotation: 25, scale: 1.3 }],
    ["a picture in a box of another shape", { src: busy, size: [480, 200], fit: "contain", position: "top_right" }],
    ["a cropped cover", { src: busy, size: [300, 300], crop: { left: 0.3 }, x: 500, y: 400 }],
    ["a shape", { type: "shape", shape: "rect", fill: "red", size: [300, 200], x: 600, y: 400, rotation: 10 }],
    ["a title", { type: "text", text: "Xin chào\nthế giới", preset: "title_bold", position: "top", margin: "10%" }],
  ] as const) {
    const d = await mk(clip), before = await full(d), at: any = await api.pinStart(d, "p", 0.5);
    const gone = Object.fromEntries(["x", "y", "position", "margin", "scale", "rotation"].filter((k) => (clip as any)[k] !== undefined).map((k) => [k, null]));
    await applyLatest(d, [{ op: "update_clip", id: "p", set: { corners: at.corners, ...(at.size ? { size: at.size } : {}), ...gone } }]);
    const after = await full(d);
    let moved = 0, drawn = 0;
    for (let i = 0; i < before.length; i += 3) {
      if (Math.max(before[i], before[i + 1], before[i + 2], after[i], after[i + 1], after[i + 2]) > 30) drawn++;
      if (Math.max(...[0, 1, 2].map((c) => Math.abs(before[i + c] - after[i + c]))) > 60) moved++;
    }
    check(`${name} stays where it was when pinned`, drawn > 1000 && moved / drawn < 0.02, { moved, drawn, at });
  }
}

console.log("review, layout and hand-off");
{
  const d = await mk({ track: "text", text: "edge of the frame", font_size: 80, corners: [[0, 0], [500, 40], [490, 160], [5, 120]] });
  const rv = (await api.review(d, { black: false })).findings.find((f: any) => f.type === "text_unsafe" && f.id === "p");
  check("review judges the box around the shape, and says to move corners", !!rv && /\b0, 0, 500, 160\b/.test(rv.message) && /corners/.test(rv.hint ?? ""), rv);
  const s = await mk({ track: "text", text: "hi", corners: MILD });
  const out = join(tmp, "x.fcpxml"), r = await api.exportTimeline(s, { format: "fcpxml", out });
  check("hand-off lists the corner pin as not carried", r.skipped.some((x: any) => x.id === "p" && /corner pin/.test(x.reason)), r.skipped);
  const baked: any = await api.exportTimeline(s, { format: "fcpxml", out: join(tmp, "b.fcpxml"), bake: true });
  check("bake renders the pinned clip", !!baked.baked?.some((b: any) => b.clips.includes("p")) && /corner/.test(JSON.stringify(baked.baked)) && readFileSync(join(tmp, "b.fcpxml"), "utf8").includes(".mov"), baked.baked);
}

console.log(failures() ? `\n${failures()} failed` : "\nall passed", `(${((performance.now() - t0) / 1000).toFixed(0)}s)`);
await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
