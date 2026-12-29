// Smooth slow motion (clip.smooth_slow_motion): the made frames against a 120 fps truth, what stays as it was, and what is refused.
// Run: bun tests/smooth.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, probeValue, removeTmp, undoLatest } from "./harness.ts";

const tmp = makeTmp("smooth");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { Project } = await import("../src/project.ts");
const t0 = performance.now();
const W = 320, H = 240, FPS = 30;

/** every frame of a file as RGB24, the decoder's own count */
function frames(file: string, w = W, h = H): Buffer[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file, "-fps_mode", "passthrough", "-vf", `scale=${w}:${h}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  const n = w * h * 3;
  return Array.from({ length: r.stdout.length / n }, (_, i) => r.stdout.subarray(i * n, (i + 1) * n));
}
/** mean squared difference of two pictures, inside a border (motion brings new picture in there, which nothing can guess) */
function differ(a: Buffer, b: Buffer, edge = 16) {
  let sum = 0, n = 0;
  for (let y = edge; y < H - edge; y++) for (let x = edge * 3; x < (W - edge) * 3; x++) { const d = a[y * W * 3 + x] - b[y * W * 3 + x]; sum += d * d; n++; }
  return sum / n;
}
const same = (a: Buffer[], b: Buffer[]) => a.length === b.length && a.every((f, i) => f.equals(b[i]));
/** how two renders differ: their lengths, how many frames do, and the first of those with their mean squared and largest byte difference */
function unlike(a: Buffer[], b: Buffer[]) {
  const off = a.flatMap((f, i) => (!b[i] || f.equals(b[i]) ? [] : [{ frame: i, mse: +differ(f, b[i], 0).toFixed(4), max: f.reduce((m, v, k) => Math.max(m, Math.abs(v - b[i][k])), 0) }]));
  return { frames: [a.length, b.length], differing: off.length, first: off.slice(0, 8) };
}
/** how two stills differ: their file sizes and their decoded pixels, as `unlike` */
const unlikeStills = (a: Buffer, b: Buffer) => ({ bytes: [a.length, b.length], ...unlike(pixelsOf(a), pixelsOf(b)) });
const pixelsOf = (png: Buffer) => [spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: png, maxBuffer: 1 << 26 }).stdout];
const x264 = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
/** a textured picture that pans 2 px a frame at 120 fps: every 4th frame is the 30 fps source, all of them are the truth at 0.25x */
const PAN = ["-f", "lavfi", "-i", `mandelbrot=size=${W * 3}x${H}:rate=1,trim=end_frame=1,loop=loop=-1:size=1,setpts=N/120/TB,fps=120,crop=${W}:${H}:x=2*n:y=0`];
const pan = join(tmp, "pan.mp4"), truth = join(tmp, "truth.mp4");
ff(...PAN, "-frames:v", "120", ...x264, truth);
ff("-i", truth, "-vf", "select=not(mod(n\\,4)),setpts=N/30/TB", "-r", "30", ...x264, pan);

async function project(name: string, clips: Record<string, unknown>[], w = W, h = H) {
  const dir = join(tmp, name);
  api.create(dir, { width: w, height: h, fps: FPS });
  await applyLatest(dir, clips.map((c) => ({ op: "add_clip", track: "main", ...c })));
  return dir;
}
const clipsOf = (dir: string) => new Project(dir).load().tracks[0].clips;
const smoothFiles = (dir: string) => { const d = join(dir, ".agentcut/cache"); return existsSync(d) ? readdirSync(d).filter((n) => n.startsWith("smooth-")).sort() : []; };
const set = (dir: string, fields: Record<string, unknown>) => applyLatest(dir, [{ op: "update_clip", id: clipsOf(dir)[0].id, set: fields }]);
let outs = 0;
async function render(dir: string, workers = 1, ext = "mp4") {
  const out = join(tmp, `r${outs++}.${ext}`);
  await api.render(dir, { out, workers, sheet: false, quality: "high" });
  return frames(out);
}
const still = async (dir: string, at: number, reuse = false) => Buffer.from((await api.frameImage(dir, at, { scale: 1, format: "png", reuse })).data);
async function refused(run: () => Promise<unknown>) {
  try { await run(); return ""; } catch (e: any) { return `${e.code}: ${e.message}`; }
}

{
  console.log("off, and before prepare");
  const d = await project("pan", [{ src: pan, speed: 0.25 }]);
  const plain = await render(d), plainStill = await still(d, 1.3);
  const r: any = await set(d, { smooth_slow_motion: true });
  check("turning it on says what will be made and what to look at", r.results[0].made_frames === 120 && r.results[0].pending === true && /hands/.test(r.results[0].check), r.results[0]);
  check("a preview before prepare draws the source's own frames and says so", (await still(d, 1.3)).equals(plainStill) && (await api.frameImage(d, 1.3, { scale: 1 })).smooth_missing?.[0] === clipsOf(d)[0].id);
  check("a render before prepare is refused", (await refused(() => render(d))).startsWith("not_prepared:"));
  const playKey = async () => (await import("../src/preview-names.ts")).playName(new Project(d), new Project(d).load(), 0, 120, true);
  const name0 = await playKey();
  await api.prepare(d);
  check("a quick Play drawn before prepare is not served after it", (await playKey()) !== name0);
  const smooth = await render(d), real = frames(truth);
  check("prepared, the render has every frame it had", smooth.length === plain.length && smooth.length === 120, [smooth.length, plain.length]);
  const err = (fs: Buffer[]) => fs.slice(0, 116).reduce((n, f, i) => n + differ(f, real[i]), 0) / 116;
  check("the made frames of a pan are much closer to the 120 fps truth than repeats", err(smooth) < err(plain) / 3, [err(smooth), err(plain)]);
  check("the frames at source times are the source's", [0, 40, 80, 116].every((i) => differ(smooth[i], real[i]) < 16), [0, 40, 80, 116].map((i) => differ(smooth[i], real[i])));
  const made = join(d, ".agentcut/cache", smoothFiles(d)[0]);
  check("the made file holds factor x the source frames, the last ones too", probeValue(made, "stream=nb_read_packets", { countPackets: true }) === "120");
  check("no frame of the render repeats until the source runs out", smooth.slice(1, 117).every((f, i) => !f.equals(smooth[i])) && differ(smooth[116], real[116]) < 16);

  console.log("the same frame however reached");
  // ProRes codes each frame alone: what a worker's share of the file changes is only what it drew
  check("1 worker and 4 workers render the same frames", same(await render(d, 1, "mov"), await render(d, 4, "mov")));
  const seek = await still(d, 2.5);
  await still(d, 0.2, true);
  const later = await still(d, 3.9, true), back = await still(d, 2.5, true);
  check("a seek, and the editor's kept renderer going forth and back, give the same frame", back.equals(seek) && !later.equals(seek));
  const png = join(tmp, "frame.png");
  await api.frame(d, 2.5, { out: png, scale: 1 });
  const sheet = join(tmp, "sheet.png");
  await api.sheet(d, { times: [2.5], tileWidth: W, cols: 1, out: sheet });
  const tile = spawnSync("ffmpeg", ["-v", "error", "-i", sheet, "-vf", `crop=${W}:${H}:0:0`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 26 }).stdout;
  const [shot] = frames(png);
  check("the frame, the render and the contact sheet show that picture", differ(shot, smooth[75]) < 8 && differ(shot, tile) < 40 && differ(shot, plain[75]) > differ(shot, smooth[75]) * 4, [differ(shot, smooth[75]), differ(shot, tile)]);

  console.log("key, cache, off again");
  const key = smoothFiles(d)[0];
  const jobs = async () => (await api.prepareStatus(d)).missing.filter((m: any) => m.kind === "smooth").length;
  check("prepared: nothing left to make", (await jobs()) === 0);
  for (const [what, fields] of [["speed", { speed: 0.5 }], ["a trim", { in: 0.4, duration: 2 }]] as const) {
    await set(d, fields);
    check(`${what} asks for other frames`, (await jobs()) === 1);
    await undoLatest(d);
    check(`${what} undone finds the made file again`, (await jobs()) === 0);
  }
  const other = join(tmp, "other.mp4");
  ff("-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=30:duration=1`, ...x264, other);
  await applyLatest(d, [{ op: "update_clip", id: clipsOf(d)[0].id, set: { src: other } }]);
  check("another source asks for other frames", (await jobs()) === 1);
  await undoLatest(d);
  const info: any = await api.cache.info(d);
  check("the cache lists it as referenced", info.cache.kinds.smooth?.files === 1 && info.cache.kinds.smooth.referenced === 1, info.cache.kinds);
  await set(d, { smooth_slow_motion: null });
  const again = await render(d), stillAgain = await still(d, 1.3);
  check("off again: the render has the frames it had before", same(again, plain), unlike(plain, again));
  check("off again: the still at 1.3 s is the one it was", stillAgain.equals(plainStill), unlikeStills(plainStill, stillAgain));
  await (await import("../src/frame-cache.ts")).closeFrameCache(); // the editor's kept renderer holds the file it read
  const off: any = await api.cache.info(d);
  await api.cache.prune(d, { maxMb: 0 });
  check("off, the cache no longer counts the file as referenced and a prune removes it", off.cache.kinds.smooth?.referenced === 0 && off.cache.kinds.smooth.files === 1 && !smoothFiles(d).includes(key), [off.cache.kinds, smoothFiles(d)]);
  await undoLatest(d);
  check("one undo turns it back on", clipsOf(d)[0].smooth_slow_motion === true);
}

{
  console.log("package and hand-off");
  const d = await project("pack", [{ src: pan, speed: 0.25, smooth_slow_motion: true }]);
  await api.prepare(d);
  const to = join(tmp, "packed");
  const packed: any = await api.packageProject(d, { out: to });
  check("a portable copy carries the made frames", smoothFiles(to).join() === smoothFiles(d).join() && smoothFiles(to).length === 1 && (await api.prepareStatus(to)).ready, [packed.omitted, smoothFiles(to)]);
  const handed: any = await api.exportTimeline(d, { out: join(tmp, "edit.fcpxml") });
  check("the hand-off says it does not carry smooth slow motion", JSON.stringify(handed.skipped).includes("smooth slow motion"), handed.skipped);
}

{
  console.log("cut");
  const cut = join(tmp, "cut.mp4");
  ff(...PAN, "-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=30:duration=0.5`, "-filter_complex", "[0:v]select=not(mod(n\\,4)),setpts=N/30/TB,trim=end_frame=15,format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1[v]", "-map", "[v]", "-r", "30", ...x264, cut);
  const d = await project("cut", [{ src: cut, speed: 0.25, smooth_slow_motion: true }]);
  await api.prepare(d);
  const out = await render(d), src = frames(cut);
  const near = out.slice(52, 68).map((f) => Math.min(differ(f, src[13]), differ(f, src[14]), differ(f, src[15]), differ(f, src[16])));
  const across = out.slice(57, 60).map((f) => Math.min(differ(f, src[14]), differ(f, src[15])));
  check("between the two shots a frame is one of them, never a mix", across.every((e) => e < 16) && differ(src[14], src[15]) > 500, [across, near, differ(src[14], src[15])]);
}

{
  console.log("ramp, reverse, compound");
  const d = await project("ramp", [{ src: pan, duration: 1.6, keyframes: { speed: [[0, 1], [0.8, 0.25], [1.6, 1]] } }]);
  const plain = await render(d);
  await set(d, { smooth_slow_motion: true });
  await api.prepare(d);
  check("a speed ramp gets more different pictures", (await render(d)).filter((f, i, a) => !i || !f.equals(a[i - 1])).length > plain.filter((f, i, a) => !i || !f.equals(a[i - 1])).length);
  const r = await project("rev", [{ src: pan, speed: 0.25, reverse: true, smooth_slow_motion: true }]);
  await api.prepare(r);
  const back = await render(r), real = frames(truth);
  check("reversed, the frames run back along the truth", [20, 61, 101].every((i) => Math.min(...[-2, -1, 0, 1, 2].map((k) => differ(back[i], real[119 - i + k] ?? real[0]))) < 30), [20, 61, 101].map((i) => differ(back[i], real[119 - i])));
  // reversed, a ramp reads back from the segment's end (duration x the scalar speed), far past what the ramp itself adds up to
  const q = await project("revramp", [{ src: pan, duration: 0.8, reverse: true, keyframes: { speed: [[0, 0.25], [0.8, 0.5]] } }]);
  const where = (fs: Buffer[]) => fs.map((f) => real.reduce((best, t, k) => (differ(f, t) < differ(f, real[best]) ? k : best), 0));
  await set(q, { smooth_slow_motion: true });
  await api.prepare(q);
  // the source position at clip time t, in truth frames: from 0.8 s back by the ramp's integral, 0.25t + 0.25t²/1.6
  const shown = where(await render(q)), expected = shown.map((_, i) => Math.round((0.8 - 0.25 * (i / FPS) - (0.25 / 1.6) * (i / FPS) ** 2) * 120));
  check("reversed with a ramp, the made frames show the stretch of the source the clip reads", shown.length === 24 && shown.every((k, i) => Math.abs(k - expected[i]) <= 2), { shown, expected });
  const c = await project("comp", [{ src: pan, speed: 0.25, smooth_slow_motion: true }]);
  await applyLatest(c, [{ op: "make_compound", ids: [clipsOf(c)[0].id] }]);
  await api.prepare(c);
  check("a clip inside a compound is prepared and drawn", smoothFiles(c).length === 1 && (await render(c)).every((f, i, a) => !i || i > 116 || !f.equals(a[i - 1])));
}

{
  console.log("split, crop and grade");
  const d = await project("split", [{ src: pan, speed: 0.25, smooth_slow_motion: true }]);
  await api.prepare(d);
  const whole = await render(d);
  await applyLatest(d, [{ op: "split_clip", id: clipsOf(d)[0].id, at: 2 }]);
  check("split after preparing: each half asks for its own stretch", clipsOf(d).every((c: any) => c.smooth_slow_motion) && (await api.prepareStatus(d)).missing.length === 2);
  await api.prepare(d);
  const halves = await render(d);
  check("the halves show what the whole clip showed", halves.length === whole.length && halves.every((f, i) => i > 116 || differ(f, whole[i]) < 16), Math.max(...halves.slice(0, 117).map((f, i) => differ(f, whole[i]))));
  const look = { crop: { left: 0.1, right: 0.1 }, color: { exposure: 0.4, saturation: 0.5 }, filters: [{ type: "hflip" }] };
  const g = await project("graded", [{ src: pan, speed: 0.25, ...look }]);
  const plain = await render(g);
  await set(g, { smooth_slow_motion: true });
  await api.prepare(g);
  const graded = await render(g);
  check("crop, filters and grade apply to the made frames as to the source's", [0, 40, 80].every((i) => differ(graded[i], plain[i]) < 32) && !same(graded, plain), [0, 40, 80].map((i) => differ(graded[i], plain[i])));
}

{
  console.log("colour and geometry");
  const kinds: [string, string[]][] = [
    ["10bit", ["-vf", "format=yuv420p10le", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p10le"]],
    ["hdr", ["-vf", "format=yuv420p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p10le", "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "smpte2084"]],
    ["fullrange", ["-vf", "scale=out_range=pc,format=yuvj420p", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuvj420p", "-color_range", "pc"]],
    ["anamorphic", ["-vf", "setsar=4/3", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"]],
  ];
  for (const [name, args] of kinds) {
    const file = join(tmp, `${name}.mp4`);
    ff("-i", pan, ...args, file);
    const d = await project(name, [{ src: file, speed: 0.25 }]);
    const plain = await render(d);
    await set(d, { smooth_slow_motion: true });
    await api.prepare(d);
    const smooth = await render(d), at = [0, 40, 80];
    check(`${name}: at source times the picture is the one drawn without it`, at.every((i) => differ(smooth[i], plain[i], 24) < 32) && !same(smooth, plain), at.map((i) => differ(smooth[i], plain[i], 24)));
  }
  const rotated = join(tmp, "rotated.mp4");
  ff("-display_rotation", "90", "-i", pan, "-c", "copy", rotated);
  const d = await project("rotated", [{ src: rotated, speed: 0.25 }], H, W);
  const out = join(tmp, "rot-plain.mp4"), out2 = join(tmp, "rot-smooth.mp4");
  await api.render(d, { out, sheet: false, quality: "high" });
  await set(d, { smooth_slow_motion: true });
  await api.prepare(d);
  await api.render(d, { out: out2, sheet: false, quality: "high" });
  check("rotated: the same way up and the same picture at source times", differ(frames(out2, H, W)[40], frames(out, H, W)[40], 0) < 12, differ(frames(out2, H, W)[40], frames(out, H, W)[40], 0));
}

{
  console.log("refused");
  const file = (name: string, args: string[], out = `${name}.mp4`) => { const f = join(tmp, out); ff(...args, f); return f; };
  const fast = file("fast", ["-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=120:duration=1`, ...x264]);
  const alpha = file("alpha", ["-f", "lavfi", "-i", `color=red@0.5:size=${W}x${H}:rate=30:duration=1,format=argb`, "-c:v", "qtrle"], "alpha.mov");
  const png = file("photo", ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1"], "photo.png");
  const d = await project("no", [{ src: pan }]);
  const revision = () => new Project(d).load().revision, was = revision();
  for (const [what, fields, why] of [
    ["normal speed", {}, /normal or fast speed/], ["fast speed", { speed: 2 }, /normal or fast speed/], ["freeze", { speed: 0.5, freeze: true }, /frozen/],
    ["loop", { speed: 0.5, loop: true }, /loops/], ["background removal", { speed: 0.5, remove_background: true }, /background/],
  ] as const) {
    const got = await refused(() => set(d, { ...fields, smooth_slow_motion: true }));
    check(`${what} is refused with the reason`, why.test(got), got);
  }
  check("a refused op changes nothing", revision() === was);
  check("a wrong value is refused", (await refused(() => set(d, { speed: 0.5, smooth_slow_motion: "yes" }))) !== "" && revision() === was);
  for (const [what, clip, why] of [["a source with enough frames", { src: fast, speed: 0.5 }, /enough frames/], ["transparency", { src: alpha, speed: 0.5 }, /transparency/], ["a still", { src: png, duration: 1 }, /unknown add_clip argument/]] as const) {
    const got = await refused(() => project(what.replaceAll(" ", "-"), [{ ...clip, smooth_slow_motion: true }]));
    check(`${what} is refused`, why.test(got), got);
  }
  await set(d, { speed: 0.5, smooth_slow_motion: true });
  const r: any = await set(d, { speed: 1 });
  check("a later edit that leaves it nothing to do is reported", r.issues.some((i: any) => i.level === "warning" && /no effect/.test(i.message)), r.issues);
  const two = await project("two", [{ src: pan, speed: 0.25, smooth_slow_motion: true }]);
  check("one add_clip adds one clip", clipsOf(two).length === 1, clipsOf(two));

  const vfr = file("vfr", ["-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=30:duration=2`, "-vf", "select=not(between(n\\,10\\,13))*not(eq(n\\,20))", "-fps_mode", "vfr", ...x264]);
  const v = await project("vfr", [{ src: vfr, speed: 0.5, duration: 2, smooth_slow_motion: true }]);
  const got = await refused(() => api.prepare(v));
  check("a variable frame rate is refused at prepare", /variable frame rate/.test(got) && !smoothFiles(v).length, got);
}

{
  console.log("cancel");
  const long = join(tmp, "long.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=640x480:rate=30:duration=8", ...x264, long);
  const d = await project("cancel", [{ src: long, speed: 0.25, smooth_slow_motion: true }], 640, 480);
  const stop = new AbortController();
  let seen = 0;
  const got = await refused(() => api.prepare(d, { signal: stop.signal, progress: (n: number) => { if (n > 0 && !seen) { seen = n; stop.abort(); } } }));
  const left = existsSync(join(d, ".agentcut/cache")) ? readdirSync(join(d, ".agentcut/cache")) : [];
  check("cancelled part way: an error, and no file or part of one", got !== "" && seen > 0 && seen < 960 && !left.length, { got, seen, left });
}

console.log(failures() ? `${failures()} FAILED` : "all smooth slow motion checks passed", `${((performance.now() - t0) / 1000).toFixed(1)}s`);
await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
