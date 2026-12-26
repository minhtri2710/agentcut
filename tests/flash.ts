// Flash screening of a written render (WCAG 2.3.1): the counter in src/flash.ts fed synthetic grids, then the output QA end to end through api.render.
// Run: bun tests/flash.ts [--keep]          (needs ffmpeg on PATH)
import { delimiter, join } from "node:path";
import { flashScreen, frameSplitter } from "../src/flash.ts";
import { fakeBin } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("flash");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();

type Rgb = [number, number, number];
/** the sRGB byte of a linear-light value */
const enc = (l: number) => Math.round(255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055));
/** the grey of relative luminance l */
const grey = (l: number): Rgb => [enc(l), enc(l), enc(l)];
const BLACK = grey(0), WHITE = grey(1), FPS = 30, W = 64, H = 36;
/** screen `n` frames; paint(i, x, y) is the colour of a cell */
function screen(n: number, paint: (i: number, x: number, y: number) => Rgb, w = W, h = H) {
  const s = flashScreen(w, h, FPS), f = Buffer.alloc(w * h * 3);
  for (let i = 0; i < n; i++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f.set(paint(i, x, y), (y * w + x) * 3);
    s.push(f);
  }
  return s.end();
}
/** the picture changes between a and b at each of the frames `at` */
const toggles = (at: number[], a = BLACK, b = WHITE) => (i: number) => (at.filter((k) => k <= i).length % 2 ? b : a);
/** a and b swapped every `half` frames */
const blink = (half: number, a = BLACK, b = WHITE) => (i: number) => (Math.floor(i / half) % 2 ? b : a);
const every = (from: number, step: number, n: number) => Array.from({ length: n }, (_, k) => from + k * step);

console.log("counting");
{
  check("a steady picture has no flash", !screen(90, () => WHITE).length);
  check("exactly 3 flashes in every second is within the limit", !screen(120, blink(5)).length);
  const four = screen(120, toggles([1, 5, 9, 13, 17, 21, 25, 29]));
  check("4 flashes in one second are over it, with their times and peak", four.length === 1 && four[0].start === 1 / FPS && four[0].end === 30 / FPS && four[0].peak === 4 && !four[0].red, four);
  check("the 8th change one frame under a second after the 1st counts", screen(90, toggles([1, 5, 9, 13, 17, 21, 25, 30])).length === 1);
  check("the 8th change a whole second after the 1st does not", !screen(90, toggles([1, 5, 9, 13, 17, 21, 25, 31])).length);
  check("a window that straddles two whole seconds is counted", screen(90, toggles(every(17, 4, 8))).length === 1);
  check("a slow ramp up and down is no flashing", !screen(120, (i) => grey(1 - Math.abs((i % 30) - 15) / 15)).length);
  check("a change spread over several frames counts", screen(90, (i) => grey([0, 0.05, 0.1, 0.15, 0.1, 0.05][i % 6])).length === 1);
  check("small noise does not", !screen(90, blink(1, grey(0.4), grey(0.46))).length);
  check("changes whose darker state is at or above 0.80 are no flash", !screen(90, blink(2, grey(0.82), WHITE)).length);
  check("with the darker state under 0.80 they are", screen(90, blink(2, grey(0.75), WHITE)).length === 1);
  check("hard cuts twice a second are not flashing", !screen(120, blink(15)).length);
  check("one white flash over a picture is not", !screen(90, toggles([30, 33], grey(0.2))).length);
}
console.log("area");
{
  // the window is 21x12 of the 64x36 grid: a quarter of it is 63 cells
  const block = (cells: number, x0 = 0, y0 = 0) => (i: number, x: number, y: number) =>
    x >= x0 && x < x0 + 9 && y >= y0 && (y - y0) * 9 + (x - x0) < cells ? blink(3)(i) : BLACK;
  check("62 flashing cells, just under a quarter of a window, are not reported", !screen(90, block(62)).length);
  check("63 cells are", screen(90, block(63)).length === 1);
  check("flashing in one corner only is reported", screen(90, block(63, W - 9, H - 7)).length === 1);
  check("a portrait grid is screened the same way", screen(90, block(63, 36 - 9, 64 - 7), 36, 64).length === 1);
  check("the same share spread thinly over the frame is not", !screen(90, (i, x, y) => (x % 5 === 0 ? blink(3)(i) : BLACK)).length);
  // bars two cells wide sliding a cell every frame: every cell changes 15 times a second, but as much of each window darkens as brightens
  check("detail that moves, darkening as much as it brightens, is no flashing", !screen(90, (i, x) => ((x + i) % 4 < 2 ? BLACK : WHITE)).length);
}
console.log("red");
{
  const red: Rgb = [255, 0, 0], level = grey(0.2126);
  const r = screen(90, blink(3, red, level));
  check("a saturated red flash at nearly equal luminance is reported as red", r.length === 1 && r[0].red === true, r);
  check("the same rate between two greys of that luminance is not", !screen(90, blink(3, grey(0.2), grey(0.23))).length);
}
console.log("stretches");
{
  const two = screen(240, (i) => (i < 45 || (i >= 150 && i < 195) ? blink(2)(i) : BLACK));
  check("two separated stretches are two issues", two.length === 2 && two[0].end < 2 && two[1].start >= 5 && two[1].end < 7, two);
  const one = screen(150, blink(2));
  check("one continuous stretch is one issue, not one per window", one.length === 1 && one[0].start === 2 / FPS && one[0].end === 149 / FPS && one[0].peak === 7, one);
}
console.log("frames split across chunks");
{
  const got: string[] = [], feed = frameSplitter(4, (f) => got.push(f.toString()));
  for (const c of ["ab", "c", "defghij", "", "kl", "m"]) feed(Buffer.from(c));
  check("whole frames come out in order; a trailing part stays", got.join() === "abcd,efgh,ijkl", got);
}

console.log("output QA of a render");
const flashing = (qa: any) => (qa?.issues ?? []).filter((i: any) => i.type === "flashing_picture");
const near = (a: number, b: number) => Math.abs(a - b) <= 0.15;
const strobe = async (name: string, freq?: number) => {
  const dir = join(tmp, name);
  api.create(dir, { width: 320, height: 240, fps: 30 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 },
    { op: "add_clip", track: "main", type: "color", color: "white", duration: 2, effects: [{ type: "strobe", ...(freq ? { freq } : {}) }] },
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 },
  ]);
  return dir;
};
{
  const dir = await strobe("strobe8");
  const r: any = await api.render(dir, { out: join(dir, "renders", "s.mp4"), workers: 1, sheet: false }), f = flashing(r.qa);
  check("a strobe at its default 8 Hz is flashing_picture with its times; the render still succeeds",
    r.qa?.ok === false && f.length === 1 && near(f[0].t, 1) && near(f[0].end, 3) && /8 times a second/.test(f[0].message), r.qa);
  const part: any = await api.render(dir, { out: join(dir, "renders", "p.mp4"), workers: 1, sheet: false, start: 1.5 }), g = flashing(part.qa);
  check("a range render reports timeline times", g.length === 1 && near(g[0].t, 1.5) && near(g[0].end, 3), part.qa);
}
{
  const dir = await strobe("strobe2", 2);
  const r: any = await api.render(dir, { out: join(dir, "renders", "s.mp4"), workers: 1, sheet: false });
  check("a strobe at 2 Hz is not", r.qa && !flashing(r.qa).length, r.qa);
}
{
  const src = join(tmp, "flashes.mp4"), dir = join(tmp, "imported");
  ff("-f", "lavfi", "-i", "color=c=black:size=320x240:rate=30:duration=2,format=yuv420p,geq=lum='16+219*mod(floor(N/3)\\,2)':cb=128:cr=128", "-pix_fmt", "yuv420p", src);
  api.create(dir, { width: 320, height: 240, fps: 30 });
  await applyLatest(dir, [{ op: "add_clip", track: "main", src }]);
  const r: any = await api.render(dir, { out: join(dir, "renders", "i.mp4"), workers: 1, sheet: false }), f = flashing(r.qa);
  check("flashing in imported footage is reported", f.length === 1 && near(f[0].t, 0) && near(f[0].end, 2), r.qa);
  const { outputQa } = await import("../src/analyze.ts");
  const stopped = await outputQa(r.output, { duration: 2, width: 320, height: 240, fps: 30, has_audio: false }, [], 0, AbortSignal.abort()).then(() => "", (e) => String(e.name));
  check("an aborted QA pass rejects", stopped === "AbortError", stopped);
  // a decode that dies part way through a frame of the grid is still decode_failed
  const bin = join(tmp, "bin"), path0 = process.env.PATH;
  fakeBin(bin, "ffmpeg", `process.stdout.write(Buffer.alloc(100), () => { process.stderr.write("broken picture\\n"); process.exit(1); });`);
  process.env.PATH = `${bin}${delimiter}${path0}`;
  try {
    const bad = await outputQa(r.output, { duration: 2, width: 320, height: 240, fps: 30, has_audio: false }, [], 0);
    check("a picture that does not decode to its end is decode_failed", bad.issues.map((i) => i.type).join() === "decode_failed" && /broken picture/.test(bad.issues[0].message), bad);
  } finally { process.env.PATH = path0; }
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
