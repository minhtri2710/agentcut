// Output codec / alpha / audio-only export tests: calls renderVideo directly on a tiny synthetic project.
// Run: bun tests/codecs.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { fakeBin, passThrough, realBin } from "./fake-bin.ts";
import { VIDEO_FACTS } from "./video-facts.ts";
import { applyLatest, check, CLI_TS, failures, ff, makeTmp, probeJson, probeValue, removeTmp, rewriteInPlace, sleep, SRC_CLI } from "./harness.ts";

const tmp = makeTmp("codecs");
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store - set before importing the API
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
// this suite's rows are about media and rendering, not concurrency: a write reads the project's revision (info) and applies at it
const { renderVideo, workerFailure } = await import("../src/encode.ts");
const { HOST_TAG } = await import("../src/safe-write.ts");
const { ffmpegVersion, parseFfmpegVersion } = await import("../src/media.ts");
const { openProject } = api;

const t0 = performance.now();
/** The colour tags of a file's video stream: range, matrix, transfer, primaries. Every video output carries the BT.709 set. */
const tagsOf = (f: string) => { const s = probeJson(f).streams.find((x) => x.codec_type === "video"); return [s?.color_range ?? (s?.codec_name === "prores" ? "tv" : undefined), s?.color_space, s?.color_transfer, s?.color_primaries].join(","); }; // ProRes is limited range by specification; ffprobe may omit the range field.
const BT709 = "tv,bt709,bt709,bt709";
/** The centre pixel of a file's first picture, read with the BT.709 matrix as a tagged player does. */
function centreAs709(f: string): number[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-frames:v", "1", "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`decode failed: ${r.stderr}`);
  const b = r.stdout as Buffer, o = ((H / 2) * W + W / 2) * 3;
  return [b[o], b[o + 1], b[o + 2]];
}
/** Decode one frame at t to straight RGBA bytes. */
function rgbaFrame(f: string, t: number, vp9 = false): Buffer {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", ...(vp9 ? ["-c:v", "libvpx-vp9"] : []), "-ss", String(t), "-i", f,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`decode failed: ${r.stderr}`);
  return r.stdout as Buffer;
}
const W = 320, H = 240;
const px = (b: Buffer, x: number, y: number) => Array.from(b.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
const maxAlpha = (b: Buffer) => { let m = 0; for (let i = 3; i < b.length; i += 4) if (b[i] > m) m = b[i]; return m; };
async function timed<T>(label: string, f: () => Promise<T>): Promise<T> {
  const s = performance.now();
  const r = await f();
  console.log(`  - ${label}: ${((performance.now() - s) / 1000).toFixed(2)}s`);
  return r;
}
async function expectError(f: () => Promise<unknown>) {
  try { await f(); return null; } catch (e: any) { return e; }
}

{
  const dir = join(tmp, "sheet-story"), ids = ["a", "b", "c", "d"];
  api.create(dir, { width: W, height: H, fps: 30, empty: true });
  await applyLatest(dir, [
    { op: "add_track", id: "bg" }, { op: "add_track", id: "story", magnetic: true },
    { op: "add_clip", track: "bg", type: "color", color: "black", duration: 4 },
    ...ids.map((id) => ({ op: "add_clip", track: "story", type: "color", id, color: "red", duration: 1 })),
  ]);
  const r = await api.sheet(dir);
  check("sheet covers the magnetic story above a free background regardless of track names", !r.uncovered.length
    && ids.every((id, i) => r.tiles.some((x) => x.t > i && x.t < i + 1 && x.clips.includes(id) && x.reason.includes("shot"))), r);
}
{
  const dir = join(tmp, "sheet-empty-main"), ids = ["a", "b", "c", "d"];
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    { op: "add_track", id: "story", magnetic: true },
    ...ids.map((id) => ({ op: "add_clip", track: "story", type: "color", id, color: "red", duration: 1 })),
  ]);
  const r = await api.sheet(dir);
  check("an empty default main does not hide the populated magnetic story", !r.uncovered.length
    && ids.every((id, i) => r.tiles.some((x) => x.t > i && x.t < i + 1 && x.clips.includes(id) && x.reason.includes("shot"))), r);
  await applyLatest(dir, [
    { op: "set_settings", duration: 4 },
    { op: "add_clip", track: "main", type: "gap", duration: 5 },
    { op: "add_clip", track: "main", type: "color", color: "blue", duration: 1 },
  ]);
  const trimmed = await api.sheet(dir);
  check("a picture beyond the project duration does not take over the story", trimmed.duration === 4
    && !trimmed.uncovered.length && ids.every((id) => trimmed.tiles.some((x) => x.clips.includes(id) && x.reason.includes("shot"))), trimmed);
}
{
  const dir = join(tmp, "sheet-reveal");
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 2.4 },
    { op: "add_clip", track: "text", id: "reveal", at: 1, duration: 1, style: "reveal", font_size: 32,
      words: [{ text: "One", start: 0, end: 0.2 }, { text: "Two", start: 0.2, end: 0.9 }] },
  ]);
  const r = await api.sheet(dir), tile = r.tiles.find((x) => x.reason.includes("text") && x.clips.includes("reveal"));
  const frame = async (t: number) => (await api.frameImage(dir, t, { scale: 1, format: "png" })).data;
  const partial = await frame(36 / 30), full = await frame(37 / 30);
  check("stable caption tile actually shows both words when the shot midpoint is just before the local reveal", !partial.equals(full)
    && tile && full.equals(await frame(tile.t)) && !r.uncovered.length, r);
}
{
  const dir = join(tmp, "sheet-midpoint");
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", id: "a", type: "color", color: "red", duration: 2 },
    { op: "add_clip", track: "main", id: "b", type: "color", color: "blue", duration: 2, transition: "crossfade" },
  ]);
  const manual = await api.sheet(dir, { times: [0.875, 1.75, 2.625] }), grid = await api.sheet(dir, { count: 1 });
  check("an explicit off-grid crossfade midpoint counts on both manual and count sheets", [manual, grid].every((r) =>
    r.tiles.some((x) => x.t === 1.75 && x.clips.join() === "a,b" && x.reason.includes("transition"))
    && !r.uncovered.some((x) => x.reason === "transition")), { manual, grid });
}
{
  const dir = join(tmp, "sheet-crossfade-start");
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    ...Array.from({ length: 64 }, (_, i) => ({ op: "add_clip", track: "main", id: "shot" + i, type: "color", color: "black", duration: 1 })),
    { op: "add_clip", track: "overlay", id: "red", type: "color", color: "red", at: 0, duration: 15 },
    { op: "add_clip", track: "overlay", id: "blue", type: "color", color: "blue", at: 15, duration: 2 },
    { op: "add_transition", to: "blue", type: "crossfade", duration: 0.5 },
  ]);
  const sheet = await api.sheet(dir), early = await api.sheet(dir, { times: [14.51] });
  for (const [r, t] of [[sheet, 14.5], [early, 14.51]] as const) {
    const i = r.times.indexOf(t), tile = r.tiles[i];
    const x = (i % 4) * (W + 4) + W / 2, y = Math.floor(i / 4) * (H + 4) + H / 2;
    const pixel = spawnSync("ffmpeg", ["-v", "error", "-i", r.image, "-vf", `format=rgb24,crop=1:1:${x}:${y}`, "-f", "rawvideo", "-"]).stdout;
    check("a red-only tile at " + t + "s cannot cover the crossfade into blue", pixel[0] > 200 && pixel[2] < 40
      && tile && !tile.reason.includes("transition") && r.uncovered.some((u) => u.id === "blue" && u.reason === "transition"),
      { tile, pixel: [...pixel], uncovered: r.uncovered });
  }
}
function tilePixels(image: string, i: number) {
  const crop = `crop=${W}:${H}:${(i % 4) * (W + 4)}:${Math.floor(i / 4) * (H + 4)}`;
  const p = spawnSync("ffmpeg", ["-v", "error", "-i", image, "-vf", crop, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  if (p.status || p.stdout.length !== W * H * 3) throw new Error(`tile decode failed: ${p.stderr}`);
  return p.stdout;
}

for (const type of ["dip_black", "dip_white", "flash"]) for (const fps of [24, 30]) {
  const dir = join(tmp, "sheet-overlay-" + type + fps);
  api.create(dir, { width: W, height: H, fps });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", id: "a", type: "color", color: "red", duration: 2 },
    { op: "add_clip", track: "main", id: "b", type: "color", color: "blue", duration: 2, transition: { type, duration: 1 } },
  ]);
  const r = await api.sheet(dir), i = r.tiles.findIndex((x) => x.reason.includes("transition"));
  const mid = await api.sheet(dir, { times: [1.5] });
  const centre = (p: Buffer) => [...p.subarray((H / 2 * W + W / 2) * 3, (H / 2 * W + W / 2) * 3 + 3)];
  const chosen = centre(tilePixels(r.image, i)), opaque = centre(tilePixels(mid.image, 0));
  await applyLatest(dir, [
    { op: "update_clip", id: "a", set: { duration: 1.5 } },
    { op: "update_clip", id: "b", set: { transition: null, duration: 1.5 } },
  ]);
  const cut = centre(tilePixels((await api.sheet(dir, { times: r.times })).image, i));
  const differs = (p: number[]) => chosen.some((v, j) => Math.abs(v - p[j]) > 10);
  check(`${type} at ${fps} fps shows picture and overlay, not the solid midpoint or a cut`, !r.uncovered.length && differs(opaque) && differs(cut)
    && !mid.tiles[0].reason.includes("transition") && mid.uncovered.some((x) => x.id === "b" && x.reason === "transition"),
    { tile: r.tiles[i], chosen, opaque, cut, mid: mid.tiles[0] });
}
{
  const dir = join(tmp, "sheet-spin");
  api.create(dir, { width: W, height: H, fps: 24 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", id: "a", type: "color", color: "red", duration: 2 },
    { op: "add_clip", track: "main", id: "b", type: "color", color: "green", duration: 2, transition: "spin" },
  ]);
  const r = await api.sheet(dir, { out: join(dir, "spin.png") }), i = r.tiles.findIndex((x) => x.reason.includes("transition"));
  const chosen = tilePixels(r.image, i);
  await applyLatest(dir, [{ op: "update_clip", id: "a", set: { opacity: 0 } }]);
  const incoming = tilePixels((await api.sheet(dir, { times: r.times, out: join(dir, "incoming.png") })).image, i);
  check("spin leaves some of the outgoing shot visible", !r.uncovered.length && !chosen.equals(incoming), r.tiles[i]);
}

// A wash that is almost opaque can still show a side; media, blends and embedded alpha are not judged by the probe's stand-in colour.
{
  const centre = (p: Buffer) => [...p.subarray((H / 2 * W + W / 2) * 3, (H / 2 * W + W / 2) * 3 + 3)];
  const far = (p: number[], q: number[]) => p.some((v, j) => Math.abs(v - q[j]) > 10);
  const media = join(tmp, "sheet-wash-media");
  mkdirSync(media, { recursive: true });
  const png = (name: string, colour: string, alpha = 1) => { const f = join(media, name); ff("-f", "lavfi", "-i", `color=c=${colour}:s=${W}x${H},format=rgba,colorchannelmixer=aa=${alpha}`, "-frames:v", "1", f); return f; };
  const cases: [string, number, object[], (p: number[]) => boolean][] = [
    ["a short dip_white off the frame grid", 24, [
      { op: "add_clip", track: "main", id: "a", type: "color", color: "red", duration: 2.02 },
      { op: "add_clip", track: "main", id: "b", type: "color", color: "blue", duration: 2, transition: { type: "dip_white", duration: 0.3 } },
    ], (p) => far(p, [255, 255, 255])],
    ["brightened media under dip_white", 30, [
      { op: "add_clip", track: "main", id: "a", src: png("red.png", "red"), duration: 2, effects: [{ type: "brightness", amount: 2 }] },
      { op: "add_clip", track: "main", id: "b", src: png("blue.png", "blue"), duration: 2, effects: [{ type: "brightness", amount: 2 }], transition: { type: "dip_white", duration: 0.5 } },
    ], (p) => far(p, [255, 255, 255])],
    ["a difference blend over a yellow canvas under dip_white", 30, [
      { op: "set_settings", background: "#ffff00" },
      { op: "add_clip", track: "main", id: "a", type: "color", color: "white", duration: 2 },
      { op: "add_clip", track: "main", id: "b", type: "color", color: "white", duration: 2, blend: "difference", transition: { type: "dip_white", duration: 0.5 } },
    ], (p) => far(p, [255, 255, 255])],
    ["half-transparent media over a small shot in a circle reveal", 24, [
      { op: "add_clip", track: "main", id: "a", type: "color", color: "red", size: [80, 80], duration: 2 },
      { op: "add_clip", track: "main", id: "b", src: png("half.png", "blue", 0.5), duration: 2, transition: { type: "circle", duration: 0.5 } },
    ], (p) => p[0] > 40 && p[2] > 40],
  ];
  for (const [name, fps, ops, shows] of cases) {
    const dir = join(tmp, "sheet-wash-" + name.replace(/\W+/g, "-"));
    api.create(dir, { width: W, height: H, fps });
    await applyLatest(dir, ops);
    const r = await api.sheet(dir, { out: join(dir, "sheet.png") }), i = r.tiles.findIndex((x) => x.reason.includes("transition"));
    const p = i < 0 ? [] : centre(tilePixels(r.image, i));
    check(`${name}: credited on a tile that shows it`, i >= 0 && !r.uncovered.length && shows(p), { tile: r.tiles[i], p, uncovered: r.uncovered });
  }
}

// A wash only needs to leave some picture: ranking takes the thinnest overlay and never compares colours, so white ink and short H.264 shots under a white wash stay credited.
{
  const centre = (p: Buffer) => [...p.subarray((H / 2 * W + W / 2) * 3, (H / 2 * W + W / 2) * 3 + 3)];
  const media = join(tmp, "sheet-thin-wash");
  mkdirSync(media, { recursive: true });
  const clip = (name: string, colour: string, seconds: number) => { const f = join(media, name); ff("-f", "lavfi", "-i", `color=c=${colour}:s=${W}x${H}:r=24:d=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", f); return f; };
  const cases: [string, number, object[], number, (p: Buffer, solid: Buffer) => boolean][] = [];
  for (const type of ["dip_white", "flash"]) cases.push([`two white titles under ${type}`, 30, [
    { op: "add_clip", track: "text", id: "first", text: "FIRST", at: 0, duration: 2, font_size: 60 },
    { op: "add_clip", track: "text", id: "second", text: "SECOND", at: 2, duration: 2, font_size: 60 },
    { op: "add_transition", to: "second", type, duration: 0.5 },
  ], 1.75, (p, solid) => { let n = 0; for (let i = 0; i < p.length; i++) if (Math.abs(p[i] - solid[i]) > 10) n++; return n > 200; }]);
  cases.push(["a 2.021 s H.264 shot under a 0.3 s dip_white at 24 fps", 24, [
    { op: "add_clip", track: "main", id: "a", src: clip("red.mp4", "red", 2.021), duration: 2.021 },
    { op: "add_clip", track: "main", id: "b", src: clip("blue.mp4", "blue", 2), duration: 2, transition: { type: "dip_white", duration: 0.3 } },
  ], 1.871, (p) => centre(p).some((v) => Math.abs(v - 255) > 10)]);
  for (const [name, fps, ops, solidAt, shows] of cases) {
    const dir = join(tmp, "sheet-thin-" + name.replace(/\W+/g, "-"));
    api.create(dir, { width: W, height: H, fps });
    await applyLatest(dir, ops);
    const r = await api.sheet(dir, { out: join(dir, "sheet.png") }), i = r.tiles.findIndex((x) => x.reason.includes("transition"));
    const solid = tilePixels((await api.sheet(dir, { times: [solidAt], out: join(dir, "solid.png") })).image, 0);
    check(`${name}: credited on a tile that is not solid wash`, i >= 0 && !r.uncovered.length && shows(tilePixels(r.image, i), solid), { tile: r.tiles[i], uncovered: r.uncovered });
  }
}

// One transition per edit. Replay the same tiles without it, keeping labels and JPEG placement identical.
for (const [type, fps] of [["glitch", 30], ["glitch", 24], ["crossfade", 30], ["wipe_left", 30], ["captions", 30], ["slide-title", 30], ["slide-caption", 30], ["slide-padding", 30]] as const) {
  const dir = join(tmp, "sheet-visible-" + type + fps), overflow = type === "crossfade" || type === "wipe_left";
  const cut = type === "crossfade" ? 15 - 1 / fps : 14.99;
  api.create(dir, { width: W, height: H, fps });
  await applyLatest(dir, overflow ? [
    ...Array.from({ length: 64 }, (_, i) => ({ op: "add_clip", track: "main", id: "shot" + i, type: "color", color: "black", duration: 1 })),
    { op: "add_clip", track: "overlay", id: "a", at: 0, type: "color", color: "red", duration: cut },
    { op: "add_clip", track: "overlay", id: "b", at: cut, type: "color", color: "blue", duration: 2 },
    { op: "add_transition", to: "b", type, duration: 0.5 },
  ] : type === "glitch" ? [
    { op: "add_clip", track: "main", id: "a", type: "color", gradient: { colors: ["red", "yellow"], angle: 45 }, duration: 2 },
    { op: "add_clip", track: "main", id: "b", type: "color", gradient: { colors: ["blue", "green"], angle: 135 }, duration: 2, transition: type },
  ] : [
    { op: "add_clip", track: "main", type: "color", color: "navy", duration: 4 },
    { op: "add_clip", track: "text", id: "a", at: 0, text: "Hello", font_size: 32, duration: 2 },
    { op: "add_clip", track: "text", id: "b", at: 2, font_size: type === "slide-padding" ? 40 : 32, duration: 2,
      ...(type === "slide-title" || type === "slide-padding" ? { text: "Blue", position: "bottom" } : { words: [{ text: "Blue", start: 0.3, end: 1.5 }] }) },
    { op: "add_transition", to: "b", type: type === "captions" ? "crossfade" : "slide_up", duration: 0.5 },
  ]);
  const r = await api.sheet(dir), missed = r.uncovered.some((x) => x.id === "b" && x.reason === "transition");
  const credited = r.tiles.filter((x) => x.reason.includes("transition"));
  // When there is no usable frame, audit the inactive instant explicitly too.
  const probe = overflow ? 14.5 : type === "slide-caption" || type === "slide-padding" ? 1.8 : 53 / 30;
  const sample = !credited.length && !overflow ? await api.sheet(dir, { times: [probe] }) : r;
  const tile = credited[0] ?? sample.tiles.find((x) => x.t === probe);
  if (!tile) throw new Error("missing comparison tile");
  const i = sample.tiles.indexOf(tile);
  const before = tilePixels(sample.image, i);
  await applyLatest(dir, type === "glitch" ? [
    { op: "update_clip", id: "a", set: { duration: 1.75 } },
    { op: "update_clip", id: "b", set: { transition: null, duration: 1.75 } },
  ] : [{ op: "update_clip", id: "b", set: { transition: null, ...(overflow ? { start: cut } : type === "captions" ? {} : { start: 2 }) } }]);
  const control = await api.sheet(dir, { times: sample.times }), changed = !before.equals(tilePixels(control.image, i));
  const expectBlend = fps === 24 || type === "captions";
  check(`${type} at ${fps} fps: only a visible transition earns coverage`, expectBlend
    ? changed && !missed && credited.length === 1 && tile.clips.includes("b")
    : !changed && missed && !credited.length && !tile.reason.includes("transition"), { tile, missed, changed });
}
// Replay the hidden frame (and any replacement) without the incoming layer, with identical labels and tile placement.
for (const [type, fps, hidden, incoming] of [
  ["wipe_left", 24, 1.75, { type: "color", color: "blue", x: "100%" }],
  ["slide_left", 30, 1.8, { text: "Blue", font_size: 32, position: "top_right", mask: "circle" }],
  ["crossfade", 30, 53 / 30, { text: "Blue", font_size: 32, position: "top_right", effects: [{ type: "strobe", freq: 3 }] }],
] as const) {
  const dir = join(tmp, "sheet-hidden-" + type);
  api.create(dir, { width: W, height: H, fps });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", type: "color", color: "navy", duration: 4 },
    { op: "add_clip", track: "overlay", id: "a", at: 0, duration: 2, ...(type === "wipe_left" ? { type: "color", color: "red" } : { text: "Hello", font_size: 32 }) },
    { op: "add_clip", track: "overlay", id: "b", at: 2, duration: 2, ...incoming },
    { op: "add_transition", to: "b", type, duration: 0.5 },
  ]);
  const r = await api.sheet(dir), probe = await api.sheet(dir, { times: [hidden] });
  const i = r.tiles.findIndex((x) => x.reason.includes("transition"));
  const missed = r.uncovered.some((x) => x.id === "b" && x.reason === "transition");
  const before = tilePixels(probe.image, 0), chosen = i < 0 ? null : tilePixels(r.image, i);
  await applyLatest(dir, [{ op: "remove_clip", id: "b" }]);
  const identical = before.equals(tilePixels((await api.sheet(dir, { times: [hidden] })).image, 0));
  const changed = chosen && !chosen.equals(tilePixels((await api.sheet(dir, { times: r.times })).image, i));
  check(type + ": a hidden incoming layer cannot cover a transition", identical && !probe.tiles[0].reason.includes("transition")
    && probe.uncovered.some((x) => x.id === "b" && x.reason === "transition")
    && (type === "wipe_left" ? changed && !missed && r.times[i] === 43 / 24 : missed && i < 0),
    { probe: probe.tiles[0], identical, chosen: r.tiles[i], changed, missed });
}
// A stable title is credited only on a frame where its pixels are on canvas; a hidden midpoint looks like no title at all.
for (const [label, keyframes] of [["opacity", { opacity: [[0, 0], [2.5, 0], [3, 1]] }], ["offcanvas", { x: [[0, -400], [3, -400], [3.5, 160]] }]] as const) {
  const dir = join(tmp, "sheet-hidden-text-" + label);
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", type: "color", color: "navy", duration: 4 },
    { op: "add_clip", track: "text", id: "title", at: 0, duration: 4, text: "Title", font_size: 40, keyframes },
  ]);
  const r = await api.sheet(dir), probe = await api.sheet(dir, { times: [2] });
  const i = r.tiles.findIndex((x) => x.clips.includes("title") && x.reason.includes("text"));
  const before = tilePixels(probe.image, 0), chosen = i < 0 ? null : tilePixels(r.image, i);
  await applyLatest(dir, [{ op: "remove_clip", id: "title" }]);
  const hidden = before.equals(tilePixels((await api.sheet(dir, { times: [2] })).image, 0));
  const shown = !!chosen && !chosen.equals(tilePixels((await api.sheet(dir, { times: r.times })).image, i));
  check(label + ": a title is credited only where it draws", hidden && !probe.tiles[0].reason.includes("text") && probe.uncovered.some((x) => x.id === "title")
    && shown && !r.uncovered.length, { probe: probe.tiles[0], hidden, chosen: r.tiles[i], shown, uncovered: r.uncovered });
}
{
  const dir = join(tmp, "sheet-range");
  api.create(dir, { width: W, height: H, fps: 30 });
  await applyLatest(dir, [
    { op: "add_clip", track: "main", id: "before", type: "color", color: "red", duration: 0.05 },
    { op: "add_clip", track: "main", id: "after", type: "color", color: "blue", duration: 1 },
  ]);
  const r: any = await api.render(dir, { out: join(dir, "renders", "short.mp4"), workers: 1, end: 0.05 });
  const pixel = spawnSync("ffmpeg", ["-v", "error", "-i", r.contact_sheet, "-vf", "format=rgb24,crop=1:1:1062:330", "-f", "rawvideo", "-"]).stdout;
  check("a final sheet ending between ticks shows only the two encoded red frames, even on its last tile", r.frames === 2
    && r.tiles.length === 8 && r.tiles.every((x: any, i: number) => x.t === (i < 4 ? 0 : 1 / 30) && x.clips.join() === "before")
    && pixel[0] > 200 && pixel[2] < 40, { r, pixel });
}

const m = join(tmp, "media");
mkdirSync(m);
console.log("media ->", tmp);
ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-shortest", "-pix_fmt", "yuv420p", join(m, "v.mp4"));
ff("-f", "lavfi", "-i", "sine=frequency=220:duration=4", "-ac", "2", join(m, "music.wav"));

const P = join(tmp, "proj");
api.create(P, { width: W, height: H, fps: 24 });
await applyLatest(P, [
  // video in the top-left quarter, text in the middle: the bottom-right corner stays background
  { op: "add_clip", track: "overlay", src: join(m, "v.mp4"), at: 0, duration: 2, size: [120, 90], position: "top_left" },
  { op: "add_clip", track: "text", text: "ALPHA", at: 0, duration: 2, font_size: 48 },
  { op: "add_clip", track: "music", src: join(m, "music.wav"), volume: 0.5, until_end: true },
]);
const p = openProject(P);
const tl = () => p.absolutized(api.openProject(P).load());
const out = (f: string) => join(P, "renders", f);

console.log("hevc");
let r: any = await timed("hevc .mp4", () => renderVideo(tl(), p.root, out("hevc.mp4"), { codec: "hevc", workers: 1 }));
let v = probeJson(out("hevc.mp4")).streams.find((s) => s.codec_type === "video");
check("hevc codec + hvc1 tag", v?.codec_name === "hevc" && v?.codec_tag_string === "hvc1", v && { c: v.codec_name, t: v.codec_tag_string });
check("result codec/alpha", r.codec === "hevc" && r.alpha === false && r.encoder === "libx265" && r.has_audio === true, r);
check("hevc export carries the BT.709 tags", tagsOf(out("hevc.mp4")) === BT709, tagsOf(out("hevc.mp4")));
r = await timed("hevc .mp4, 2 workers", () => renderVideo(tl(), p.root, out("hevc2.mp4"), { codec: "hevc", workers: 2 }));
v = probeJson(out("hevc2.mp4")).streams.find((s) => s.codec_type === "video");
check("hevc concat keeps hvc1 + audio", v?.codec_tag_string === "hvc1" && r.has_audio === true && probeJson(out("hevc2.mp4")).streams.some((s) => s.codec_type === "audio"), v?.codec_tag_string);
check("the file joined from two workers and muxed with audio carries the BT.709 tags", tagsOf(out("hevc2.mp4")) === BT709, tagsOf(out("hevc2.mp4")));
if (process.platform === "darwin") {
  r = await timed("hevc .mov hwEncode", () => renderVideo(tl(), p.root, out("hevc_hw.mov"), { codec: "h265", hwEncode: true, workers: 1 }));
  v = probeJson(out("hevc_hw.mov")).streams.find((s) => s.codec_type === "video");
  check("hevc_videotoolbox .mov (alias h265)", r.encoder === "hevc_videotoolbox" && v?.codec_name === "hevc" && v?.codec_tag_string === "hvc1", { e: r.encoder, t: v?.codec_tag_string });
  check("the hardware hevc export carries the BT.709 tags", tagsOf(out("hevc_hw.mov")) === BT709, tagsOf(out("hevc_hw.mov")));
  r = await timed("h264 .mp4 hwEncode, draft", () => renderVideo(tl(), p.root, out("h264_hw_draft.mp4"), { quality: "draft", hwEncode: true, workers: 1, end: 0.5 }));
  check("the hardware draft h264 export carries the BT.709 tags", r.encoder === "h264_videotoolbox" && tagsOf(out("h264_hw_draft.mp4")) === BT709, { e: r.encoder, t: tagsOf(out("h264_hw_draft.mp4")) });
}

if (process.platform === "darwin") {
  // a VideoToolbox that never answers (a degraded macOS runner): this stand-in hangs every videotoolbox call and hands the rest to the real ffmpeg.
  // VideoToolbox is tried once per process for each use (h264_videotoolbox encode, hwaccel decode of a 2560x1440 source), within a bound; then software
  const vtBin = join(tmp, "vt-hang-bin"), vtLog = join(tmp, "vt-hang.log"), big = join(m, "vt-big.mp4"), VP = join(tmp, "vt-proj"), UP = join(tmp, "vt-unused");
  fakeBin(vtBin, "ffmpeg", 'if (process.argv.slice(2).some((a) => a.includes("videotoolbox"))) { (await import("node:fs")).appendFileSync(' + JSON.stringify(vtLog) + ', process.pid + "\\n"); setInterval(() => {}, 1 << 30); }\nelse ' + passThrough(realBin("ffmpeg")));
  ff("-f", "lavfi", "-i", "testsrc2=size=2560x1440:rate=24:duration=0.5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", big);
  api.create(VP, { width: 320, height: 180, fps: 24 });
  await applyLatest(VP, [{ op: "add_clip", track: "main", src: big, duration: 0.5 }]);
  api.create(UP, { width: 320, height: 180, fps: 24 });
  await applyLatest(UP, [{ op: "import_media", path: big }, { op: "add_clip", track: "text", text: "T", at: 0, duration: 0.5 }]); // the big file is imported, no clip plays it
  const fired = () => existsSync(vtLog) ? readFileSync(vtLog, "utf8").trim().split("\n").length : 0;
  // one fresh process per script, PATH led by the stand-in; it prints one JSON line
  const inProcess = async (body: string) => {
    const t0 = performance.now(), child = spawn(process.execPath, ["--no-install", "-e", "const api = await import(" + JSON.stringify(join(import.meta.dir, "../src/api.ts")) + "), fs = await import(\"node:fs\");\n" + body],
      { cwd: tmp, env: { ...process.env, PATH: vtBin + delimiter + process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    let so = "", se = ""; child.stdout.on("data", (d) => (so += d)); child.stderr.on("data", (d) => (se += d));
    const guard = setTimeout(() => child.kill("SIGKILL"), 90_000); // without the bound these hang for good
    const [code] = await new Promise<[number | null]>((ok) => child.on("close", (c) => ok([c])));
    clearTimeout(guard);
    const res = (() => { try { return JSON.parse(so); } catch { return null; } })();
    return { code, ms: Math.round(performance.now() - t0), res, out: res ? undefined : (so + se).slice(0, 600) };
  };
  const firedJs = "fs.existsSync(" + JSON.stringify(vtLog) + ") ? fs.readFileSync(" + JSON.stringify(vtLog) + ", \"utf8\").trim().split(\"\\n\").length : 0";
  const pick = "(r) => ({ encoder: r.encoder, warnings: r.warnings ?? [], fired: " + firedJs + " })";
  const rr = await inProcess("const pick = " + pick + ", out = [];\n" +
    "out.push(pick(await api.render(" + JSON.stringify(UP) + ", { out: " + JSON.stringify(join(UP, "renders", "u.mp4")) + ", workers: 1, sheet: false })));\n" +
    "for (const k of [1, 2]) out.push(pick(await api.render(" + JSON.stringify(VP) + ", { out: " + JSON.stringify(join(VP, "renders", "vt")) + " + k + \".mp4\", fast: true, workers: 1, sheet: false })));\n" +
    "console.log(JSON.stringify(out));");
  const [unused, first, second] = rr.res ?? [];
  const enc = (x: any) => x?.encoder === "libx264" && x.warnings.some((w: string) => /h264_videotoolbox/.test(w));
  check("a hung VideoToolbox: a render whose only 2560x1440 file is imported but played by no clip tries no VideoToolbox decode", rr.code === 0 && unused?.fired === 0, { unused, rr: rr.res ? undefined : rr });
  check("  a --fast render of a 2560x1440 clip then tries it once for the encoder and once for the decoder, and renders in software with a warning (" + rr.ms + " ms for the three renders)",
    rr.code === 0 && enc(first) && first.warnings.some((w: string) => /test decode/.test(w)) && first.fired === 2 && existsSync(join(VP, "renders", "vt1.mp4")) && rr.ms < 30_000, { first, ms: rr.ms });
  check("  the next --fast render in that process tries nothing again and still says it used software", rr.code === 0 && enc(second) && second.fired === 2 && existsSync(join(VP, "renders", "vt2.mp4")), { second });
  // black-frame review keeps the brightness of a plain clip's frames under a key that names how it was decoded: a decoder that fell back
  // before the key was taken must not leave the second review to decode again
  const before = fired(), rv = await inProcess("const stats1 = {}, stats2 = {};\nawait api.review(" + JSON.stringify(VP) + ", { stats: stats1 });\nawait api.review(" + JSON.stringify(VP) + ", { stats: stats2 });\nconsole.log(JSON.stringify({ stats1, stats2 }));");
  check("  black-frame review in a fresh process: the first review keeps the frames it decoded in software, so the second decodes none",
    rv.code === 0 && rv.res?.stats1.frames > 0 && rv.res?.stats2.frames === 0 && rv.res?.stats2.memo > 0 && fired() - before === 1, { rv: rv.res ?? rv, fired: fired() - before });
  // two renders started together in a fresh process: the encoder and the decoder are each tried once, and the second render waits for those
  // same tries instead of starting its own
  const before2 = fired(), both = await inProcess("const pick = " + pick + ";\nconst out = await Promise.all([1, 2].map((k) => api.render(" + JSON.stringify(VP) +
    ", { out: " + JSON.stringify(join(VP, "renders", "vtp")) + " + k + \".mp4\", fast: true, workers: 1, sheet: false }).then(pick)));\nconsole.log(JSON.stringify(out));");
  check("  two --fast renders started at once in a fresh process share one try each for the encoder and the decoder, and both render in software",
    both.code === 0 && Array.isArray(both.res) && both.res.length === 2 && both.res.every(enc) && fired() - before2 === 2, { both: both.res ?? both, fired: fired() - before2 });
  for (const pid of existsSync(vtLog) ? readFileSync(vtLog, "utf8").trim().split("\n").map(Number) : []) try { process.kill(pid, "SIGKILL"); } catch { /* stopped by the bound */ }
}

console.log("opaque defaults unchanged");
r = await timed("auto .mov", () => renderVideo(tl(), p.root, out("auto.mov"), { workers: 1 }));
v = probeJson(out("auto.mov")).streams.find((s) => s.codec_type === "video");
check("auto .mov = prores 422 HQ, no alpha", r.codec === "prores" && r.alpha === false && v?.profile === "HQ" && !/a/.test(v?.pix_fmt.replace("yuv", "")), v && { p: v.profile, f: v.pix_fmt });
check("the prores export carries the BT.709 tags", tagsOf(out("auto.mov")) === BT709, tagsOf(out("auto.mov")));

console.log("transparent background");
await applyLatest(P, { op: "set_settings", background: "#00000000" });
r = await timed("prores_4444 .mov", () => renderVideo(tl(), p.root, out("alpha.mov"), { codec: "prores_4444", workers: 1 }));
v = probeJson(out("alpha.mov")).streams.find((s) => s.codec_type === "video");
check("prores 4444 with alpha pix_fmt", v?.profile === "4444" && /^yuva/.test(v?.pix_fmt), v && { p: v.profile, f: v.pix_fmt });
check("result alpha on, no warnings", r.alpha === true && r.codec === "prores_4444" && !r.warnings, r);
check("the prores 4444 export with alpha carries the BT.709 tags", tagsOf(out("alpha.mov")) === BT709, tagsOf(out("alpha.mov")));
let f = rgbaFrame(out("alpha.mov"), 1);
check("corner transparent", px(f, W - 6, H - 6)[3] === 0, px(f, W - 6, H - 6));
check("video area opaque", px(f, 30, 30)[3] === 255, px(f, 30, 30));
check("text drawn (some opaque pixel near centre)", maxAlpha(f.subarray((H / 2 - 20) * W * 4, (H / 2 + 20) * W * 4)) === 255);
{ // antialiased white text edges must be straight (unpremultiplied) alpha: bright colour, partial alpha
  const edge: number[] = [];
  for (let y = H / 2 - 30; y < H / 2 + 30; y++) for (let x = 0; x < W; x++) { const [r0, g0, b0, a0] = px(f, x, y); if (a0 > 40 && a0 < 215) edge.push(Math.min(r0, g0, b0)); }
  const avg = edge.reduce((s, x) => s + x, 0) / Math.max(1, edge.length);
  check("text edges are straight alpha (not dark fringes)", edge.length > 10 && avg > 170, { n: edge.length, avg });
}

r = await timed("auto .mov, 3 workers", () => renderVideo(tl(), p.root, out("alpha3.mov"), { workers: 3 }));
f = rgbaFrame(out("alpha3.mov"), 1.6);
v = probeJson(out("alpha3.mov")).streams.find((s) => s.codec_type === "video");
check("auto .mov -> prores_4444 when transparent", r.codec === "prores_4444" && r.alpha === true && r.workers === 3, r);
check("multi-worker concat keeps alpha", /^yuva/.test(v?.pix_fmt) && px(f, W - 6, H - 6)[3] === 0 && px(f, 30, 30)[3] === 255, { f: v?.pix_fmt, c: px(f, W - 6, H - 6) });
check("  and the joined file carries the BT.709 tags", tagsOf(out("alpha3.mov")) === BT709, tagsOf(out("alpha3.mov")));
check("duration 2s with audio", Math.abs(Number(probeJson(out("alpha3.mov")).format.duration) - 2) < 0.06 && probeJson(out("alpha3.mov")).streams.some((s) => s.codec_type === "audio"));

r = await timed("vp9 .webm, 2 workers", () => renderVideo(tl(), p.root, out("alpha.webm"), { workers: 2 }));
v = probeJson(out("alpha.webm")).streams.find((s) => s.codec_type === "video");
f = rgbaFrame(out("alpha.webm"), 1.5, true);
check("vp9 alpha_mode tag", v?.codec_name === "vp9" && (v?.tags?.alpha_mode ?? v?.tags?.ALPHA_MODE) === "1", v?.tags);
check("vp9 decoded alpha", r.alpha === true && px(f, W - 6, H - 6)[3] < 8 && px(f, 30, 30)[3] > 245, { c: px(f, W - 6, H - 6), v: px(f, 30, 30) });
check("the vp9 export with alpha carries the BT.709 tags", tagsOf(out("alpha.webm")) === BT709, tagsOf(out("alpha.webm")));
r = await timed("vp9 .webm, no alpha", () => renderVideo(tl(), p.root, out("plain.webm"), { alpha: false, workers: 1, end: 0.5 }));
check("a plain (no alpha) vp9 export carries the BT.709 tags", r.codec === "vp9" && r.alpha === false && tagsOf(out("plain.webm")) === BT709, { c: r.codec, t: tagsOf(out("plain.webm")) });

r = await timed("h264 .mp4 (alpha dropped)", () => renderVideo(tl(), p.root, out("flat.mp4"), { workers: 1 }));
f = rgbaFrame(out("flat.mp4"), 1);
check("mp4 warns alpha dropped", r.alpha === false && r.codec === "h264" && /alpha dropped/.test(r.warnings?.[0] ?? ""), r.warnings);
check("mp4 composited on black", px(f, W - 6, H - 6).slice(0, 3).every((c) => c < 24) && px(f, W - 6, H - 6)[3] === 255, px(f, W - 6, H - 6));
r = await renderVideo(tl(), p.root, out("flat2.mp4"), { workers: 1, alpha: false, end: 0.5 });
check("alpha:false is silent", r.alpha === false && !r.warnings, r.warnings);
check("the h264 export carries the BT.709 tags", tagsOf(out("flat.mp4")) === BT709, tagsOf(out("flat.mp4")));
r = await renderVideo(tl(), p.root, out("flat.m4v"), { workers: 1, alpha: false, end: 0.5 });
{
  const b = readFileSync(out("flat.m4v")), s = probeJson(out("flat.m4v")).streams.map((x) => x.codec_name).join();
  check(".m4v is an M4V-branded MP4 of H.264 and AAC with its index first, as .mp4 is", r.codec === "h264" && b.subarray(8, 12).toString("latin1") === "M4V " && s === "h264,aac" && b.indexOf("moov") < b.indexOf("mdat"), { codec: r.codec, brand: b.subarray(8, 12).toString("latin1"), s });
}

console.log("colour: the pixels agree with the tags");
{
  const G = join(tmp, "green");
  api.create(G, { width: W, height: H, fps: 10 });
  await applyLatest(G, [{ op: "add_clip", track: "main", type: "color", color: "#00ff00", duration: 0.5 }]);
  const gp = openProject(G), gtl = () => gp.absolutized(openProject(G).load());
  await renderVideo(gtl(), gp.root, join(G, "renders", "green.mp4"), { workers: 1 });
  const c = centreAs709(join(G, "renders", "green.mp4"));
  check("a pure green frame, read with the BT.709 matrix the file is tagged with, is green (the BT.601 matrix made G 216)", c[1] >= 250 && c[0] <= 6 && c[2] <= 6, c);
  await renderVideo(gtl(), gp.root, join(G, "renders", "green.gif"), { workers: 1 });
  const g = Array.from(rgbaFrame(join(G, "renders", "green.gif"), 0).subarray(0, 4)); // a gif is made at half size, and every pixel is the same green
  check("a gif made from the same frame keeps the green", g[1] >= 250 && g[0] <= 6 && g[2] <= 6, g);
}

console.log("gif: only the frames it keeps are drawn, and the result describes the file");
{
  const { Renderer } = await import("../src/render.ts"), { resolve } = await import("../src/model.ts");
  // the source's grey level names its frame: 20 + 6 * N
  const count = join(tmp, "gif-count.mp4");
  ff("-f", "lavfi", "-i", "nullsrc=s=64x48:r=30:d=1.2", "-vf", "geq=lum='20+6*N':cb=128:cr=128", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "1", "-crf", "1", count);
  let made = 0;
  const gifOf = async (fps: number, ops: Record<string, unknown>[], o: Record<string, unknown> = {}) => {
    const G = join(tmp, `gif-${made++}`);
    api.create(G, { width: W, height: H, fps });
    await applyLatest(G, ops as never);
    const gp = openProject(G), timeline = () => gp.absolutized(openProject(G).load()), file = join(G, "renders", "o.gif");
    const drawn: number[] = [], totals: number[] = [], frame = Renderer.prototype.frame;
    Renderer.prototype.frame = function (this: InstanceType<typeof Renderer>, t: number, ...rest: any[]) { drawn.push(t); return frame.call(this, t, ...rest); };
    let res: any;
    try { res = await renderVideo(timeline(), gp.root, file, { workers: 1, progress: (_d, n) => totals.push(n), ...o }); }
    finally { Renderer.prototype.frame = frame; }
    const s = probeJson(file).streams[0], packets = Number(probeValue(file, "stream=nb_read_packets", { countPackets: true })), seconds = Number(probeValue(file, "format=duration")), [num, den] = probeValue(file, "stream=r_frame_rate").split("/").map(Number);
    // fps is the file's frames over its length: ffprobe's avg_frame_rate overstates a gif's (50/3 for 450 frames in 30 s)
    const read = { duration: +seconds.toFixed(3), frames: packets, width: Number(s.width), height: Number(s.height), fps: +(packets / seconds).toFixed(3) };
    const said = { duration: res.duration, frames: res.frames, width: res.width, height: res.height, fps: res.fps };
    return { file, drawn, totals, read, said, res, timeline, rate: num / den, describes: JSON.stringify(read) === JSON.stringify(said) };
  };
  const shot = { op: "add_clip", track: "main", src: count, duration: 1 };
  for (const [fps, frames] of [[30, 15], [60, 15], [25, 15], [29.97, 15], [24, 15], [10, 10]] as const) {
    const g = await gifOf(fps, [shot]);
    check(`a ${fps} fps project's gif draws its ${frames} frames and no more, and the result is what ffprobe reads`, g.drawn.length === frames && g.totals.at(-1) === frames && g.read.frames === frames && g.rate === frames && g.describes && Math.abs(g.read.duration - 1) <= 0.07, { drawn: g.drawn.length, total: g.totals.at(-1), rate: g.rate, said: g.said, read: g.read });
  }
  const part = await gifOf(30, [shot], { start: 0.2, end: 0.8 });
  check("a gif of a range draws the range's frames from its start", part.drawn.length === 9 && part.drawn.every((t, i) => Math.abs(t - (0.2 + i / 15)) < 1e-9) && part.describes, { drawn: part.drawn, said: part.said });
  const G = 160 * 120 * 4;
  const pixels = (file: string) => spawnSync("ffmpeg", ["-v", "error", "-i", file, "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 26 }).stdout as Buffer;
  const got = pixels(part.file), level = (i: number) => got[i * G + (60 * 160 + 80) * 4 + 1];
  const shown = Array.from({ length: 9 }, (_, i) => Math.round((level(i) * 219 / 255 + 16 - 20) / 6));
  check("  and each shows the source frame of its own time", shown.every((n, i) => Math.abs(n - (6 + 2 * i)) <= 1), shown);
  // an effect's timing counts in project frames (which glitch is drawn when): the gif's picture at t is the timeline's picture at t
  const bars = join(tmp, "gif-bars.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1.2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "10", bars);
  const fx = await gifOf(30, [{ op: "add_clip", track: "main", src: bars, duration: 1, id: "v" }, { op: "add_effect", id: "v", type: "glitch" }]);
  const seen = pixels(fx.file), R = new Renderer(resolve(fx.timeline()), 0.5);
  const diffs: number[] = [];
  try {
    for (let i = 0; i < 15; i++) {
      await R.frame(i / 15);
      const want = R.pixels(), have = seen.subarray(i * G, (i + 1) * G);
      let sum = 0;
      for (let p = 0; p < G; p++) sum += Math.abs(want[p] - have[p]);
      diffs.push(+(sum / G).toFixed(1));
    }
  } finally { await R.close(); }
  check(`a gif with a glitch shows the timeline's picture at each of its times (worst mean difference ${Math.max(...diffs)})`, seen.length === 15 * G && Math.max(...diffs) < 12, diffs);
  const two = await gifOf(30, [{ op: "add_clip", track: "main", type: "color", color: "#00ff00", duration: 7 }], { workers: 2 });
  check("a gif drawn by 2 workers keeps its length and describes the file", two.res.workers === 2 && two.totals.at(-1) === 105 && two.read.frames === 105 && two.describes && Math.abs(two.read.duration - 7) <= 0.07, { said: two.said, read: two.read, workers: two.res.workers, total: two.totals.at(-1) });
}

console.log("invalid combos");
const bad = async (label: string, o: any, file: string, code = "bad_codec") => {
  const e = await expectError(() => renderVideo(tl(), p.root, out(file), o));
  check(label, e?.code === code && !!e?.hint, e && { code: e.code, msg: e.message, hint: e.hint });
};
await bad("hevc in .webm", { codec: "hevc" }, "x.webm");
await bad("hevc in .m4v (ffmpeg's M4V muxer has no tag for it)", { codec: "hevc" }, "x.m4v");
await bad("prores_4444 in .mp4", { codec: "prores_4444" }, "x.mp4");
await bad("alpha:true in .mp4", { alpha: true }, "x.mp4");
await bad("alpha:true with vp9 .mkv", { codec: "vp9", alpha: true }, "x.mkv");
await bad("unknown codec", { codec: "av2" }, "x.mp4");
await bad("codec named like a prototype member", { codec: "constructor" }, "x.mp4");
await bad("codec on audio export", { codec: "hevc" }, "x.mp3");
await bad("unknown extension", {}, "x.avi", "bad_format");

console.log("still image (.png / .webp)");
{
  const S = join(tmp, "still");
  api.create(S, { width: W, height: H, fps: 24 });
  await applyLatest(S, [{ op: "set_settings", background: "#00000000" },
    { op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: [100, 100], fill: "#ff0000", at: 0, duration: 1 },
    { op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: [100, 100], fill: "#0000ff", at: 1, duration: 1 }]);
  const so = (f: string) => join(S, "renders", f);
  const sheets = () => ["renders", "previews"].flatMap((d) => (existsSync(join(S, d)) ? readdirSync(join(S, d)).filter((f) => f.endsWith(".sheet.jpg")) : [])); // a still render writes no contact sheet
  const chunks = (f: string) => { const s = readFileSync(f).toString("latin1"); return ["VP8L", "ALPH"].filter((k) => s.includes(k)); };
  const shot = async (f: string, o: any = {}) => ({ r: await api.render(S, { out: so(f), ...o }).catch((e: any) => e) as any, f: so(f) });
  const corner = (f: string, t = 0) => px(rgbaFrame(f, t), 4, 4), centre = (f: string, t = 0) => px(rgbaFrame(f, t), W / 2, H / 2);
  for (const [name, o, chunk] of [["png", {}, null], ["webp default (lossy)", {}, "ALPH"], ["webp quality=high (lossless)", { quality: "high" }, "VP8L"]] as const) {
    const red = (p: number[]) => p[3] === 255 && p.slice(0, 3).every((v, i) => Math.abs(v - (i === 0 ? 255 : 0)) <= (chunk === "ALPH" ? 3 : 0));
    const f = name.startsWith("png") ? "a.png" : name.includes("lossless") ? "hi.webp" : "lo.webp";
    const { r } = await shot(f, o);
    const i = existsSync(so(f)) ? (await api.probe(so(f))) : null;
    check(`${name}: written, kind image, alpha, canvas size`, i?.kind === "image" && i.alpha === true && i.width === W && i.height === H && r.alpha === true && r.width === W && r.height === H, { r, i });
    const v = parseFfmpegVersion(ffmpegVersion());
    // FFmpeg 8.0.x fails on lossy WebP with transparency (7.1 and 9.0 can; ubuntu-latest's apt ffmpeg is 8.0.1 in 2026-11), told as the product tells it:
    // by the version and by the file failing to decode on its own, so an 8.0.x build with the fix takes the plain path
    if (chunk === "ALPH" && v?.[0] === 8 && v[1] === 0 && existsSync(so(f)) && spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", so(f), "-frames:v", "1", "-f", "null", "-"]).status !== 0) {
      // this FFmpeg cannot decode the file back: reading it is the named error instead
      check(`${name}: ${chunk} chunk`, existsSync(so(f)) && chunks(so(f)).join() === chunk, existsSync(so(f)) && chunks(so(f)));
      const dir = join(tmp, `still-in-${f}`);
      api.create(dir, { width: W, height: H, fps: 24 });
      await applyLatest(dir, [{ op: "add_clip", track: "overlay", src: so(f), at: 0, duration: 1 }]);
      const e: any = await api.frame(dir, 0.5, { out: join(dir, "previews", "x.png"), scale: 1 }).catch((x) => x);
      check(`${name}: FFmpeg ${v.join(".")} cannot decode it back: decode_failed naming that FFmpeg, the hint names 9.0 or newer and 7.1 or older`,
        e?.code === "decode_failed" && e.message.includes(v.join(".")) && /9\.0 or newer/.test(e.hint ?? "") && /7\.1 or older/.test(e.hint ?? ""), e && { code: e.code, message: e.message, hint: e.hint });
      continue;
    }
    check(`${name}: transparent corner, opaque centre`, existsSync(so(f)) && corner(so(f))[3] === 0 && red(centre(so(f))), existsSync(so(f)) && { c: corner(so(f)), m: centre(so(f)) });
    if (chunk) check(`${name}: ${chunk} chunk`, existsSync(so(f)) && chunks(so(f)).join() === chunk && (chunk === "VP8L" || !chunks(so(f)).includes("VP8L")), existsSync(so(f)) && chunks(so(f)));
    const dir = join(tmp, `still-in-${f}`);
    api.create(dir, { width: W, height: H, fps: 24 });
    await applyLatest(dir, [{ op: "set_settings", background: "#00ff00" }, { op: "add_clip", track: "overlay", src: so(f), at: 0, duration: 1 }]).catch(() => {});
    const pv = join(dir, "previews", "x.png");
    await api.frame(dir, 0.5, { out: pv, scale: 1 }).catch(() => {});
    check(`${name}: re-imported, the transparent corner shows the background`, existsSync(pv) && px(rgbaFrame(pv, 0), 4, 4).join() === "0,255,0,255" && red(px(rgbaFrame(pv, 0), W / 2, H / 2)), existsSync(pv) && px(rgbaFrame(pv, 0), 4, 4));
  }
  {
    // FFmpeg 8.0.x cannot decode a lossy WebP with transparency: the error names the FFmpeg found and the versions that work. Told by
    // the version and by the file failing on its own, so another build, or a failure elsewhere in the decode, gets the plain error. A stand-in ffmpeg
    // reports the version and fails the decode, and answers the file's own decode (-f null) itself, never with the FFmpeg installed (an 8.0.x one fails it):
    // it fails with FAKE_FILE_FAILS set and succeeds without.
    const real = realBin("ffmpeg"), bin = join(tmp, "ffmpeg8-bin"), D8 = join(tmp, "still-ff8");
    api.create(D8, { width: W, height: H, fps: 24 });
    await applyLatest(D8, [{ op: "add_clip", track: "overlay", src: so("lo.webp"), at: 0, duration: 1 }]);
    fakeBin(bin, "ffmpeg", `const args = process.argv.slice(2), line = args.join(" "), env = process.env, fail = () => { process.stderr.write(env.FAKE_FFMPEG_ERR + "\\n"); process.exitCode = 1; };
if (line.includes("-version")) console.log("ffmpeg version " + env.FAKE_FFMPEG_VERSION + " Copyright");
else if (line.includes("-f null")) { if (env.FAKE_FILE_FAILS) fail(); }
else if (line.includes("lo.webp")) fail();
else ${passThrough(real)}`);
    const decodeWith = (version: string, err = "[dec:webp @ 0x1] Decoding error: Invalid data found when processing input", fileFails = true) => {
      const js = `const api = await import(${JSON.stringify(join(import.meta.dir, "../src/api.ts"))}); try { await api.frame(${JSON.stringify(D8)}, 0.5, { out: ${JSON.stringify(join(tmp, `ff8-${version}.png`))}, scale: 1 }); console.log("{}"); } catch (e) { console.log(JSON.stringify({ code: e.code, message: e.message, hint: e.hint })); }`;
      const r = spawnSync(process.execPath, ["--no-install", "-e", js], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_FFMPEG_VERSION: version, FAKE_FFMPEG_ERR: err, FAKE_FILE_FAILS: fileFails ? "1" : "" } });
      try { return JSON.parse(r.stdout.trim().split("\n").pop()!); } catch { return { stdout: r.stdout, stderr: r.stderr.slice(-500) }; }
    };
    const on8 = decodeWith("8.0.1"), on9 = decodeWith("9.0.2");
    check("a lossy WebP FFmpeg 8.0.x cannot decode: decode_failed naming the FFmpeg found, the hint names 9.0 or newer and 7.1 or older",
      on8.code === "decode_failed" && on8.message?.includes("8.0.1") && /9\.0 or newer/.test(on8.hint ?? "") && /7\.1 or older/.test(on8.hint ?? ""), on8);
    check("  under another FFmpeg the same failure is the plain decode error", on9.code === "decode_failed" && !on9.message?.includes("9.0.2") && !/7\.1/.test(on9.hint ?? ""), on9);
    const lut = decodeWith("8.0.1", "[Parsed_lut3d_0 @ 0x1] 3D LUT is empty", false); // the file alone decodes
    check("  under FFmpeg 8.0.x a failure outside the webp decoder (a filter) is the plain decode error with ffmpeg's message",
      lut.code === "decode_failed" && lut.message?.includes("3D LUT is empty") && !lut.message.includes("8.0.1") && !/7\.1/.test(lut.hint ?? ""), lut);
  }
  const { r: res, f: ff1 } = await shot("shape.png", { start: 0.25 });
  check("result: exactly output/t/width/height/alpha/bytes, bytes = file size, no sheet", JSON.stringify(Object.keys(res).sort()) === JSON.stringify(["alpha", "bytes", "height", "output", "t", "width"])
    && res.output === ff1 && res.t === 0.25 && existsSync(ff1) && res.bytes === statSync(ff1).size && sheets().length === 0, res);
  const at2 = await shot("t2.png", { start: 1.5 });
  check("start picks the frame (red at 0.25, blue at 1.5)", existsSync(ff1) && existsSync(at2.f) && centre(ff1).join() === "255,0,0,255" && centre(at2.f).join() === "0,0,255,255" && at2.r.t === 1.5, { a: existsSync(ff1) && centre(ff1), b: existsSync(at2.f) && centre(at2.f) });
  const flat = await shot("flat.png", { alpha: false });
  check("alpha=false composites on opaque black", flat.r.alpha === false && !flat.r.warnings && existsSync(flat.f) && corner(flat.f).join() === "0,0,0,255" && centre(flat.f).join() === "255,0,0,255", flat.r);
  const half = await shot("half.png", { scale: 0.5 }), draft = await shot("draft.png", { draft: true, scale: 1 });
  check("scale applies; draft caps it at 0.5", half.r.width === W / 2 && half.r.height === H / 2 && draft.r.width === W / 2, { h: half.r, d: draft.r });
  const wide = await shot("wide.png", { alpha: true, quality: "draft" });
  check("alpha=true on a transparent background is silent", wide.r.alpha === true && !wide.r.warnings, wide.r);
  for (const [label, o, code, file] of [["end", { end: 1 }, "bad_value", "e.png"], ["subtitles", { subtitles: true }, "bad_value", "s.webp"], ["codec h264", { codec: "h264" }, "bad_codec", "c.png"],
    ["start = duration", { start: 2 }, "bad_value", "d.png"], ["start past duration", { start: 5 }, "bad_value", "d2.webp"], ["negative start", { start: -1 }, "bad_value", "n.png"]] as const) {
    const { r, f } = await shot(file, o);
    check(`refused: ${label} -> ${code}, no file`, r.code === code && !!r.hint && !existsSync(f) && sheets().length === 0, r instanceof Error ? { msg: r.message } : r);
  }
  const reason = new Error("stop"), ab = so("aborted.png");
  const aborted: any = await api.render(S, { out: ab, signal: AbortSignal.abort(reason) }).catch((e: any) => e);
  check("an already-aborted signal rejects with its reason and writes no file", aborted === reason && !existsSync(ab), aborted);
  const gone: any = await api.render(join(tmp, "no-such-project"), { out: join(tmp, "gone.png"), signal: AbortSignal.abort(reason) }).catch((e: any) => e);
  check("an aborted signal is checked before the project is opened", gone === reason && !existsSync(join(tmp, "gone.png")), gone);
  let polls = 0; // passes the entry check, throws on the next one: the check before the write
  const late = { get aborted() { return polls > 1; }, get reason() { return reason; }, addEventListener() {}, removeEventListener() {}, throwIfAborted() { if (++polls > 1) throw reason; } } as unknown as AbortSignal;
  const lf = so("late.png"), lateRes: any = await api.render(S, { out: lf, signal: late }).catch((e: any) => e);
  check("an abort that lands after the frame is drawn rejects with its reason and writes no file", lateRes === reason && polls === 2 && !existsSync(lf), { polls, r: lateRes });
  const O = join(tmp, "still-opaque");
  api.create(O, { width: W, height: H, fps: 24 });
  await applyLatest(O, [{ op: "set_settings", background: "#ff0000" }, { op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: [100, 100], fill: "#0000ff", at: 0, duration: 1 }]);
  const op = await api.render(O, { out: join(O, "renders", "o.png") }).catch((e: any) => e) as any;
  const opf = join(O, "renders", "o.png");
  check("opaque background: alpha false, no warning, every pixel opaque", op.alpha === false && !op.warnings && existsSync(opf) && corner(opf).join() === "255,0,0,255", op);
  check("opaque background png is still stored as RGBA, so probe reports alpha (pinned)", existsSync(opf) && (await api.probe(opf)).alpha === true);
  const forced = await api.render(O, { out: join(O, "renders", "o2.webp"), alpha: true }).catch((e: any) => e) as any;
  check("alpha=true on an opaque background warns (the video text)", forced.alpha === true && /settings\.background is opaque/.test(forced.warnings?.[0] ?? ""), forced);
}

console.log("timeline without an audible clip: no audio track");
{
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=2", "-pix_fmt", "yuv420p", join(m, "mute.mp4"));
  ff("-f", "lavfi", "-i", "sine=frequency=330:duration=2", "-ac", "2", join(m, "tone.wav"));
  const SP = join(tmp, "mute");
  api.create(SP, { width: W, height: H, fps: 24 });
  await applyLatest(SP, [{ op: "add_clip", track: "main", src: join(m, "mute.mp4"), at: 0, duration: 2 }]);
  const so = (f: string) => join(SP, "renders", f);
  const kinds = (f: string) => probeJson(f).streams.map((s) => s.codec_type).sort().join();
  const mute = (r: any) => r.has_audio === false && r.loudness === undefined && r.warnings?.some((w: string) => /no audible clips/.test(w));
  for (const workers of [1, 2]) {
    const rs: any = await timed(`silent .mp4, ${workers} worker(s)`, () => api.render(SP, { out: so(`mute${workers}.mp4`), workers }));
    check(`silent .mp4, ${workers} worker(s): no audio stream, has_audio false, warned, no loudness`, kinds(so(`mute${workers}.mp4`)) === "video" && mute(rs), { k: kinds(so(`mute${workers}.mp4`)), rs });
    check(`silent .mp4, ${workers} worker(s): the QA of the written file finds nothing`, rs.qa?.ok === true && rs.qa.issues.length === 0, rs.qa);
  }
  {
    const { draftSheet } = await import("../src/render.ts");
    const out = so("one-frame-draft.mp4"), start = 1;
    const rs: any = await api.render(SP, { out, draft: true, start, end: start + 1 / 24, workers: 1 });
    const times = Array.from({ length: 8 }, (_, i) => +(start + (rs.duration * (i + 0.5)) / 8).toFixed(3));
    const expected = await draftSheet(openProject(SP).load(), out, times, start, 1, 24);
    const labelled = await draftSheet(openProject(SP).load(), out, Array(8).fill(start), start, 1, 24);
    check("draft labels match the mapped frame start even for repeated frames", rs.tiles.length === 8
      && rs.tiles.every((x: any) => x.t === start) && readFileSync(rs.contact_sheet).equals(labelled), rs.tiles);
    check("draft keeps output QA and a labelled eight-tile sheet from the encoded range, even when all tiles sample one frame",
      rs.frames === 1 && rs.qa?.ok === true && typeof rs.contact_sheet === "string" && readFileSync(rs.contact_sheet).equals(expected), rs);
  }
  {
    const { draftSheet } = await import("../src/render.ts");
    const C = join(tmp, "draft-cut"), start = 1, fps = 25, cut = start + 1 / fps;
    api.create(C, { width: W, height: H, fps });
    await applyLatest(C, [
      { op: "add_clip", track: "main", type: "color", color: "#ff0000", duration: cut },
      { op: "add_clip", track: "main", type: "color", color: "#0000ff", duration: 1 },
    ]);
    const out = join(C, "renders", "cut.mp4");
    const rs: any = await api.render(C, { out, draft: true, start, end: start + 2 / fps, workers: 1 });
    const sheet = await draftSheet(openProject(C).load(), out, [cut - 0.001, cut], start, rs.frames, fps);
    const rgb = (x: number) => {
      const r = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", `format=rgb24,crop=1:1:${x}:100`, "-f", "rawvideo", "-"], { input: sheet });
      return [...r.stdout];
    };
    const before = rgb(150), at = rgb(454);
    check("draft sheet shows the outgoing picture just before a cut and the incoming picture at the frame boundary",
      before[0] > 200 && before[2] < 40 && at[0] < 40 && at[2] > 200, { before, at });
  }
  { // which contact sheet a draft gets, seen through a stand-in ffmpeg on PATH that logs each call's kind and hands it to the real one:
    // "pick" is the sheet cut from the encoded draft (one select of frame numbers), "qa" the output QA's freezedetect pass
    const bin = join(tmp, "sheet-bin"), log = join(tmp, "sheet-calls.log");
    fakeBin(bin, "ffmpeg", `const fs = await import("node:fs");
const args = process.argv.slice(2), line = args.join(" "), log = ${JSON.stringify(log)};
const kind = line.includes("select='eq(n,") ? "pick" : line.includes("freezedetect") ? "qa" : "other";
fs.appendFileSync(log, kind + "\\n");
if (kind === "pick" && process.env.SHEET_FAIL) process.exit(1);
if (kind === "qa" && process.env.SHEET_QA_WAIT) {
  // the QA pass goes on once the sheet has started, which it can see only when the two run at the same time (bounded at 20 s, then it says so)
  let saw = false;
  for (let i = 0; i < 1000 && !(saw = fs.readFileSync(log, "utf8").includes("pick")); i++) await new Promise((r) => setTimeout(r, 20));
  fs.appendFileSync(log, (saw ? "qa-saw-pick" : "qa-alone") + "\\n");
}
${passThrough(realBin("ffmpeg"))}`);
    const path0 = process.env.PATH;
    const withStub = async (env: Record<string, string>, run: () => Promise<any>) => {
      writeFileSync(log, ""); process.env.PATH = `${bin}${delimiter}${path0}`; Object.assign(process.env, env);
      try { return await run(); } finally { process.env.PATH = path0; for (const k of Object.keys(env)) delete process.env[k]; }
    };
    const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
    const DS = join(tmp, "draft-sheet");
    api.create(DS, { width: W, height: H, fps: 24 });
    await applyLatest(DS, [{ op: "add_clip", track: "main", src: join(m, "mute.mp4"), at: 0, duration: 2 }]);
    const failed: any = await withStub({ SHEET_FAIL: "1" }, () => api.render(DS, { out: join(DS, "renders", "fail.mp4"), draft: true, workers: 1, end: 1 }));
    check("a draft whose sheet cannot be cut from the encoded file reports contact_sheet_error and no sheet (no other sheet in its place)",
      calls().includes("pick") && failed.contact_sheet === undefined && /could not read contact sheet frames/.test(failed.contact_sheet_error ?? "") && failed.qa?.ok === true,
      { calls: calls(), sheet: failed.contact_sheet, err: failed.contact_sheet_error, qa: failed.qa });
    const nosheet: any = await api.render(DS, { out: join(DS, "renders", "nosheet.mp4"), draft: true, workers: 1, end: 1, sheet: false });
    check("a draft with sheet:false still reports the output QA", nosheet.qa?.ok === true && !nosheet.qa_error && nosheet.contact_sheet === undefined, { qa: nosheet.qa, err: nosheet.qa_error });
    const par: any = await withStub({ SHEET_QA_WAIT: "1" }, () => api.render(DS, { out: join(DS, "renders", "par.mp4"), draft: true, workers: 1, end: 1 }));
    check("a draft runs the output QA while its sheet is cut from the encoded file, and reports both",
      calls().includes("qa-saw-pick") && par.qa?.ok === true && typeof par.contact_sheet === "string", { calls: calls(), qa: par.qa, sheet: par.contact_sheet });
    await applyLatest(DS, { op: "set_settings", background: "#00000000" });
    const al: any = await withStub({}, () => api.render(DS, { out: join(DS, "renders", "alpha.webm"), draft: true, workers: 1, end: 1 }));
    check("a draft with alpha gets the timeline sheet, not one cut from the encoded file",
      al.alpha === true && typeof al.contact_sheet === "string" && !calls().includes("pick"), { calls: calls(), alpha: al.alpha, sheet: al.contact_sheet, err: al.contact_sheet_error });
  }
  { // the joined file keeps exact frame times: every frame lasts the same and starts at k / fps (rounded segment timestamps made some ffmpeg builds read 24.012 fps)
    const j = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts,duration:stream=time_base", "-of", "json", so("mute2.mp4")], { encoding: "utf8" }).stdout);
    const [num, den] = j.streams[0].time_base.split("/").map(Number), pts = j.packets.map((p: any) => +p.pts).sort((a: number, b: number) => a - b);
    const durs = [...new Set<number>(j.packets.map((p: any) => +p.duration))];
    check("silent .mp4, 2 workers: every frame lasts 1/24 s and starts on the frame grid", pts.length === 48 && durs.length === 1 && durs[0] * 24 * num === den && pts.every((p: number, k: number) => p * 24 * num === k * den), { tb: j.streams[0].time_base, durs, pts: pts.slice(0, 6) });
  }
  { // two segments that end between milliseconds (73 frames at 24 fps each = 3.041666 s): the join still puts every frame on the grid and keeps all 146.
    // FFmpeg 5.1 placed each segment after the previous one's millisecond-rounded .mov duration (off the grid here; frames lost over 16 segments)
    const OP = join(tmp, "odd-split");
    api.create(OP, { width: W, height: H, fps: 24 });
    await applyLatest(OP, [{ op: "add_clip", track: "main", type: "color", color: "#336699", duration: 146 / 24 }]);
    const out = join(OP, "renders", "odd.mp4"), rs: any = await api.render(OP, { out, workers: 2 });
    const j = JSON.parse(spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts,duration:stream=time_base", "-of", "json", out], { encoding: "utf8" }).stdout);
    const [num, den] = j.streams[0].time_base.split("/").map(Number), pts = j.packets.map((p: any) => +p.pts).sort((a: number, b: number) => a - b);
    check("2 workers over 146 frames (segments ending between milliseconds): all 146 frames, each starting on the frame grid",
      rs.frames === 146 && pts.length === 146 && pts.every((p: number, k: number) => p * 24 * num === k * den), { tb: j.streams[0].time_base, n: pts.length, off: pts.filter((p: number, k: number) => p * 24 * num !== k * den).slice(0, 5) });
  }
  const { outputQa } = await import("../src/analyze.ts");
  const want = { duration: 2, width: W, height: H, fps: 24, has_audio: false };
  const qa = async (w: Partial<typeof want>) => (await outputQa(so("mute1.mp4"), { ...want, ...w }, [], 0)).issues.map((i: any) => i.type).join();
  check("output QA names each stream that differs from what was asked: sound, size, frame rate, length",
    await qa({ has_audio: true }) === "missing_audio" && await qa({ width: W + 2 }) === "size_mismatch" && await qa({ fps: 30 }) === "fps_mismatch" && await qa({ duration: 3 }) === "duration_mismatch",
    [await qa({ has_audio: true }), await qa({ width: W + 2 }), await qa({ fps: 30 }), await qa({ duration: 3 })]);
  {
    // a sound that stops seconds before the picture is a mix that lost its tail; the encoder's delay, the container's rounding and trailing silence (padded: the stream is as long) are not
    const [qw, qh] = [W, H], mk = (name: string, a: string, extra: string[] = []) => { ff("-f", "lavfi", "-i", `testsrc2=size=${qw}x${qh}:rate=24:duration=6`, "-f", "lavfi", "-i", a, "-map", "0:v", "-map", "1:a", "-pix_fmt", "yuv420p", "-c:a", "aac", ...extra, so(name)); return so(name); };
    const q6 = async (f: string, dur = 6) => (await outputQa(f, { duration: dur, width: qw, height: qh, fps: 24, has_audio: true }, [], 0)).issues.map((i: any) => i.type).join();
    const full = mk("qa-full.mp4", "sine=f=330:d=6"), short = mk("qa-short.mp4", "sine=f=330:d=2"), silentTail = mk("qa-tail.mp4", "sine=f=330:d=6", ["-af", "volume=enable='gt(t,2)':volume=0"]);
    const late = mk("qa-late.mp4", "sine=f=330:d=6", ["-af", "adelay=60:all=1"]);
    const res = { full: await q6(full), short: await q6(short), silentTail: await q6(silentTail), late: await q6(late) };
    check("output QA: a 2 s sound under a 6 s picture is audio_short; a full-length sound, a silent tail and a sound that starts 60 ms late are fine", res.short === "audio_short" && !res.full && !res.silentTail && !res.late, res);
  }
  // an output in previews/ and its sheet are capped together: neither evicts the other, the older sheets go
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.001";
  try {
    const pv: any = await api.render(SP, { out: join(SP, "previews", "capped.mp4"), workers: 1, end: 1 });
    const left = readdirSync(join(SP, "previews")).sort();
    check("an output in previews/ under the cap keeps itself and its sheet; older previews go", existsSync(pv.output) && existsSync(pv.contact_sheet ?? "")
      && JSON.stringify(left) === JSON.stringify([basename(pv.contact_sheet), "capped.mp4"].sort()), { left, pv });
  } finally { delete process.env.AGENTCUT_PREVIEWS_MAX_MB; }
  for (const f of ["mute.mov", "mute.webm", "mute.mkv"]) {
    const rs: any = await api.render(SP, { out: so(f), workers: 2, end: 1, sheet: false });
    check(`silent ${f}, joined segments: no audio stream, has_audio false`, kinds(so(f)) === "video" && rs.has_audio === false, { k: kinds(so(f)), rs });
  }
  // a video clip whose footage holds still (a solid colour) is reported with its id; a still image is not footage and is never reported
  ff("-f", "lavfi", "-i", "color=c=0x3366aa:size=320x240:rate=24:duration=4", "-pix_fmt", "yuv420p", join(m, "flat.mp4"));
  const FZ = join(tmp, "frozen");
  api.create(FZ, { width: W, height: H, fps: 24 });
  await applyLatest(FZ, [{ op: "add_clip", track: "main", src: join(m, "mute.mp4"), duration: 1 }, { op: "add_clip", track: "main", src: join(m, "flat.mp4"), duration: 2 }]);
  const fz: any = await api.render(FZ, { out: join(FZ, "renders", "f.mp4"), workers: 1, sheet: false });
  const froze = fz.qa?.issues?.filter((i: any) => i.type === "frozen_picture") ?? [];
  check("output QA: footage that holds still while a video clip plays is frozen_picture with the clip id and its times",
    froze.length === 1 && froze[0].ids.join() === "vid2" && froze[0].t >= 0.9 && froze[0].t <= 1.1 && froze[0].end >= 2.9 && fz.qa.ok === false, fz.qa);
  // a full-frame opaque card above the still footage hides it: nothing plays that can be seen, so nothing is frozen; inside a compound the footage is still checked
  await applyLatest(FZ, [{ op: "add_clip", track: "overlay", type: "color", color: "black", at: 1, duration: 2 }]);
  const cov: any = await api.render(FZ, { out: join(FZ, "renders", "c.mp4"), workers: 1, sheet: false });
  check("output QA: footage hidden under a full-frame opaque card is not frozen_picture", !cov.qa?.issues?.some((i: any) => i.type === "frozen_picture"), cov.qa);
  await applyLatest(FZ, [{ op: "remove_clip", id: "col1" }, { op: "make_compound", ids: ["vid2"] }]);
  const nst: any = await api.render(FZ, { out: join(FZ, "renders", "n.mp4"), workers: 1, sheet: false });
  const nf = nst.qa?.issues?.filter((i: any) => i.type === "frozen_picture") ?? [];
  check("output QA: still footage inside a compound is frozen_picture with the nested clip's id", nf.length === 1 && nf[0].ids.join() === "vid2" && nf[0].t >= 0.9 && nf[0].t <= 1.1, nst.qa);
  const cmp = (await api.info(FZ, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "compound").id;
  await applyLatest(FZ, [{ op: "update_clip", id: cmp, set: { opacity: 0 } }]);
  const zero: any = await api.render(FZ, { out: join(FZ, "renders", "z.mp4"), workers: 1, sheet: false });
  check("output QA: footage in a compound drawn at opacity 0 is not blamed", !zero.qa?.issues?.some((i: any) => i.type === "frozen_picture"), zero.qa);
  const FS = join(tmp, "frozen-same-track");
  api.create(FS, { width: W, height: H, fps: 24 });
  await applyLatest(FS, [{ op: "add_clip", track: "overlay", src: join(m, "flat.mp4"), at: 0, duration: 4 }, { op: "add_clip", track: "overlay", type: "color", color: "black", at: 0, duration: 4 }]);
  const same: any = await api.render(FS, { out: join(FS, "renders", "s.mp4"), workers: 1, sheet: false });
  check("output QA: footage under a later opaque clip of the same track is not blamed", !same.qa?.issues?.some((i: any) => i.type === "frozen_picture"), same.qa);
  await applyLatest(FS, [{ op: "add_effect", id: "col1", type: "letterbox" }]);
  const lbx: any = await api.render(FS, { out: join(FS, "renders", "l.mp4"), workers: 1, sheet: false });
  check("output QA: an opaque cover with an effect that keeps it opaque (letterbox) still hides the footage", !lbx.qa?.issues?.some((i: any) => i.type === "frozen_picture"), lbx.qa);
  await applyLatest(FS, [{ op: "add_effect", id: "col1", type: "blur", start: 2 }]);
  const pre: any = await api.render(FS, { out: join(FS, "renders", "p.mp4"), workers: 1, sheet: false, end: 1.9 });
  check("output QA: before a timed blur starts the cover still hides the footage", !pre.qa?.issues?.some((i: any) => i.type === "frozen_picture"), pre.qa);
  const blr: any = await api.render(FS, { out: join(FS, "renders", "b.mp4"), workers: 1, sheet: false });
  check("output QA: a cover whose blur leaves its edges translucent does not hide the still footage", blr.qa?.issues?.some((i: any) => i.type === "frozen_picture" && i.ids.includes("vid1")), blr.qa);
  const gf: any = await api.render(SP, { out: so("mute.gif"), end: 1 });
  check("gif: no output QA (resampled on purpose)", gf.qa === undefined, gf.qa);
  check("gif: has_audio false, no no-audible-clips warning", gf.has_audio === false && !gf.warnings?.some((w: string) => /audible/.test(w)), gf);
  check("gif: the result names the gif encoder that wrote it", gf.encoder === "gif", gf.encoder);
  const up: any = await api.render(SP, { out: so("upper.GIF"), draft: true, end: 1 });
  check("an upper-case .GIF draft is a gif too: no output QA, no sheet, no sheet error", up.codec === "gif" && up.qa === undefined && !up.qa_error && up.contact_sheet === undefined && !up.contact_sheet_error,
    { codec: up.codec, qa: up.qa, sheet: up.contact_sheet, err: up.contact_sheet_error });
  const hw: any = await api.render(SP, { out: so("mute-hw.mp4"), fast: true, workers: 1, end: 1, sheet: false });
  check("silent hardware-encode path (fast): no audio stream, has_audio false", kinds(so("mute-hw.mp4")) === "video" && hw.has_audio === false, { k: kinds(so("mute-hw.mp4")), hw });
  check("silent .mp4 keeps the faststart layout", (() => { const b = readFileSync(so("mute1.mp4")); return b.indexOf("moov") > 0 && b.indexOf("moov") < b.indexOf("mdat"); })());
  await applyLatest(SP, [{ op: "add_captions", words: [{ text: "one", start: 0, end: 0.5 }, { text: "two", start: 0.5, end: 1 }] }]);
  for (const [f, workers] of [["mute-sub.mp4", 1], ["mute-sub2.mkv", 2], ["mute-sub.m4v", 1]] as const) {
    const rs: any = await api.render(SP, { out: so(f), subtitles: true, workers, end: 1, sheet: false });
    check(`silent ${f} with subtitles: subtitle stream, no audio stream, has_audio false`, kinds(so(f)) === "subtitle,video" && rs.has_audio === false && rs.subtitles?.cues > 0, { k: kinds(so(f)), rs });
  }
  for (const f of ["mute-sub.mp4", "mute-sub.m4v"]) { // the subtitle mux rewrites the file: it keeps the container's faststart layout
    const b = readFileSync(so(f));
    check(`${f} with subtitles keeps its index first (faststart)`, b.indexOf("moov") > 0 && b.indexOf("moov") < b.indexOf("mdat"), { moov: b.indexOf("moov"), mdat: b.indexOf("mdat") });
  }
  await applyLatest(SP, [{ op: "add_clip", track: "music", src: join(m, "tone.wav"), at: 0, duration: 2, volume: 0.01 }]);
  const loud: any = await api.render(SP, { out: so("tone.mp4"), workers: 1 });
  check("a quiet audible clip keeps its track: audio stream, has_audio true, no warning, loudness measured", kinds(so("tone.mp4")) === "audio,video" && loud.has_audio === true && !loud.warnings && loud.loudness?.integrated_lufs != null, { k: kinds(so("tone.mp4")), loud });
}

console.log("text wrap: a word wider than the line breaks into pieces");
{
  const { TextStyle, layout, renderText } = await import("../src/text.ts");
  const st = new TextStyle({ font_size: 40, color: "#ffffff" }, 1, 360);
  const MAX = 300;
  const fits = (t: string) => layout(t, st, MAX).lines.every((l) => l.w <= MAX + 1e-6);
  const cjk = "今日は天気がとても良いので公園へ散歩に行きましょう";
  const long = "supercalifragilisticexpialidocious_and_more_letters_without_a_space";
  check("a CJK sentence with no spaces wraps within maxWidth", layout(cjk, st, MAX).lines.length > 1 && fits(cjk), layout(cjk, st, MAX).lines.map((l) => l.w));
  check("one Latin token wider than the line wraps within maxWidth", layout(long, st, MAX).lines.length > 1 && fits(long), layout(long, st, MAX).lines.map((l) => l.w));
  const L = layout(`a ${long} b`, st, MAX);
  const idxs = L.lines.flatMap((l) => l.words.map((w) => w.i));
  const pieces = L.lines.flatMap((l) => l.words).filter((w) => w.i === 1);
  check("the pieces of one word share one index and the words around it keep theirs", pieces.length > 1 && pieces.map((w) => w.text).join("") === long && idxs.filter((i) => i !== 1).join() === "0,2" && L.count === 3, { idxs, count: L.count });
  const shortWords = "the quick brown fox jumps over the lazy dog again and again";
  const S = layout(shortWords, st, MAX);
  check("text whose words all fit still wraps at the spaces, one word per piece", S.lines.length > 1 && S.lines.map((l) => l.words.map((w) => w.text).join(" ")).join(" ") === shortWords && S.lines.every((l) => l.words.every((w) => !w.more)));
  const white = (cv: any, y0: number, y1: number) => { const d = cv.getContext("2d").getImageData(0, y0, cv.width, y1 - y0).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && d[i] > 200 && d[i + 1] > 200 && d[i + 2] > 200) n++; return n; };
  const red = (cv: any) => { const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) n++; return n; };
  const mixed = [`Hello ${cjk}`, `第一章 ${cjk}`];
  for (const t of mixed) {
    const M = layout(t, st, MAX), w1 = M.lines[0].words.filter((w) => w.i === 1);
    check(`CJK text fills the line it starts on: ${t.slice(0, 5)}…`, w1.length === 1 && w1[0].more === true && M.lines.every((l) => l.w <= MAX + 1e-6)
      && M.lines.flatMap((l) => l.words).filter((w) => w.i === 1).map((w) => w.text).join("") === cjk && M.count === 2, M.lines.map((l) => l.words.map((w) => w.text)));
  }
  // only ASCII whitespace separates words: a Unicode space stays in its word and keeps its width, yet a CJK run may still break there
  const ideo = layout("第一章　はじめに", st, 100000), indent = layout("　はじめに", st, 100000), narrow = layout("第一章　はじめに", st, 200);
  check("an ideographic space stays inside its word (a leading one is kept) and keeps its own width", ideo.count === 1 && ideo.lines[0].words[0].text === "第一章　はじめに" && indent.lines[0].words[0].text === "　はじめに"
    && Math.abs(ideo.lines[0].w - layout("第一章", st, 1e5).lines[0].w - layout("はじめに", st, 1e5).lines[0].w - layout("　", st, 1e5).lines[0].w) < 1e-6, { ideo: ideo.lines[0].words, indent: indent.lines[0].words });
  check("a CJK run still breaks at the ideographic space when it does not fit", narrow.lines.length > 1 && narrow.lines.flatMap((l) => l.words).map((w) => w.text).join("") === "第一章　はじめに" && narrow.lines.every((l) => l.w <= 200 + 1e-6), narrow.lines.map((l) => l.words.map((w) => w.text)));
  const closing = "、。，．・：；？！）」』】〕〉》", opening = "（「『【〔〈《";
  const marked = "今日は天気がとても良いので、公園へ散歩に行きましょう。「楽しい」と彼は言った。（本当に）";
  const bad: unknown[] = [];
  for (let max = 90; max <= 400; max += 7)
    for (const t of [marked, `a ${marked}`]) for (const l of layout(t, st, max).lines) {
      const first = [...l.words[0].text][0], last = [...l.words[l.words.length - 1].text].pop()!;
      if (closing.includes(first) || opening.includes(last)) bad.push({ max, l: l.words.map((w) => w.text) });
    }
  check("kinsoku: no line starts with a closing mark or ends with an opening one", bad.length === 0, { n: bad.length, first: bad.slice(0, 2) });
  const hl = renderText(long, st, MAX, { activeWord: 0, highlightColor: "#ff0000" });
  check("a highlighted word that was broken is marked on every piece", red(hl) > 0 && white(hl, 0, hl.height) === 0, { red: red(hl), white: white(hl, 0, hl.height) });
  const hl2 = renderText(`ab ${long}`, st, MAX, { activeWord: 1, highlightColor: "#ff0000" });
  const first = Math.ceil(layout("ab", st, MAX).glyphH) + 4; // the first line holds only "ab"
  check("only the active word's pieces are marked", white(hl2, 0, first) > 0 && white(hl2, first + 4, hl2.height) === 0, { first, h: hl2.height });
  const ink = (cv: any, y0: number, y1: number, isRed: boolean) => { const d = cv.getContext("2d").getImageData(0, y0, cv.width, y1 - y0).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 60 && d[i] > 150 && (d[i + 1] < 100) === isRed) n++; return n; }; // thin CJK strokes are partly transparent
  const hc = renderText(mixed[1], st, MAX, { activeWord: 1, highlightColor: "#ff0000" });
  const row0 = Math.ceil(layout("第一章", st, MAX).glyphH) + 4;
  check("a highlighted CJK word split over lines is marked on every piece, the word before it is not", ink(hc, 0, row0, false) > 0 && ink(hc, 0, row0, true) > 0 && ink(hc, row0 + 4, hc.height, false) === 0 && ink(hc, row0 + 4, hc.height, true) > 0, { w0: ink(hc, 0, row0, false), w1: ink(hc, row0 + 4, hc.height, false), red1: ink(hc, row0 + 4, hc.height, true) });
  check("a plain frame has no highlight colour", red(renderText(long, st, MAX, { activeWord: null, highlightColor: "#ff0000" })) === 0);
}

console.log("text box: a glyph taller than the font's ascent is not clipped");
{
  const { TextStyle, layout, renderText } = await import("../src/text.ts");
  const st = new TextStyle({ font_size: 600, color: "#ffffff" }, 1, 1080);
  const cv = renderText("😀", st, 1e5), d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
  const rows: number[] = [];
  for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) if (d[(y * cv.width + x) * 4 + 3] > 0) { rows.push(y); break; }
  if (!rows.length) console.log("  - skipped: no emoji font draws the glyph");
  else {
    check("a 600 px emoji has transparent rows above and below its ink (its top was cut flat at row 0)", rows[0] > 0 && rows.at(-1)! < cv.height - 1, { first: rows[0], last: rows.at(-1), height: cv.height });
  }
  check("the line pitch is the font's, so a tall glyph does not change it", layout("😀\nx", st, 1e5).lh === layout("x\nx", st, 1e5).lh, [layout("😀\nx", st, 1e5).lh, layout("x\nx", st, 1e5).lh]);
}

console.log("audio only");
for (const [file, codec] of [["mix.mp3", "mp3"], ["mix.wav", "pcm_s16le"], ["mix.m4a", "aac"], ["mix.flac", "flac"], ["mix.aac", "aac"]]) {
  r = await timed(file, () => renderVideo(tl(), p.root, out(file), {}));
  const pr = probeJson(out(file));
  const a = pr.streams.find((s) => s.codec_type === "audio");
  // raw ADTS has no length in its header (ffprobe guesses one from the bitrate): count its 1024-sample frames
  const d = file.endsWith(".aac") ? +probeValue(out(file), "stream=nb_read_packets", { stream: "a:0", countPackets: true }) * 1024 / Number(a?.sample_rate)
    : Number(pr.format.duration ?? a?.duration);
  check(`${file}: audio only, ${codec}, 2s`, r.audio_only === true && r.codec === codec && !pr.streams.some((s) => s.codec_type === "video")
    && a?.codec_name === codec && Math.abs(d - 2) < 0.1 && r.size_bytes > 1000, { r, d, c: a?.codec_name });
}
r = await renderVideo(tl(), p.root, out("part.mp3"), { start: 0.5, end: 1.5 });
check("audio range 1s", Math.abs(Number(probeJson(out("part.mp3")).format.duration) - 1) < 0.1 && r.duration === 1, r);

console.log("alpha in vp8/vp9 webm sources");
{
  // half-transparent green source: over a red background the red channel must show through
  const alphaSrc = (name: string, codec: string, pix = "yuva420p") =>
    ff("-f", "lavfi", "-i", `color=c=0x00ff00@0.5:s=${W}x${H}:r=24:d=1,format=${pix}`, "-c:v", codec, "-pix_fmt", pix, "-auto-alt-ref", "0", join(m, name));
  alphaSrc("a9.webm", "libvpx-vp9");
  alphaSrc("a8.webm", "libvpx");
  alphaSrc("opaque9.webm", "libvpx-vp9", "yuv420p");
  for (const [f, codec] of [["a9.webm", "vp9"], ["a8.webm", "vp8"]]) {
    const i = (await api.probe(join(m, f)));
    check(`probe: alpha ${codec} webm is alpha`, i.codec === codec && i.alpha === true, i);
  }
  check("probe: opaque vp9 webm is not alpha", (await api.probe(join(m, "opaque9.webm"))).alpha === false);
  { // a file replaced by one of another size whose mtime was set back to the old value is probed again
    const f = join(m, "swap.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=1", "-pix_fmt", "yuv420p", f);
    const sec = Math.floor(Date.now() / 1000) - 60; // a whole second: every file system stores it exactly, so the replacement gets the very same mtime back
    utimesSync(f, sec, sec);
    const was = statSync(f), old = (await api.probe(f));
    ff("-f", "lavfi", "-i", "testsrc2=size=96x96:rate=30:duration=2", "-pix_fmt", "yuv420p", f);
    utimesSync(f, sec, sec);
    const now = statSync(f), fresh = (await api.probe(f));
    check("probe: a replacement of another size with the old mtime is probed again", now.mtimeMs === was.mtimeMs && now.size !== was.size && old.width === 64 && fresh.width === 96, { old: old.width, fresh: fresh.width });
  }
  const over = async (src: string, name: string) => {
    const dir = join(tmp, name);
    api.create(dir, { width: W, height: H, fps: 24 });
    await applyLatest(dir, [{ op: "set_settings", background: "#ff0000" }, { op: "add_clip", track: "overlay", src, at: 0, duration: 1 }]);
    return dir;
  };
  const framePx = async (dir: string, name: string) => {
    const img = join(dir, "previews", `${name}.png`);
    await api.frame(dir, 0.5, { out: img, scale: 1 });
    return px(rgbaFrame(img, 0), 40, 40);
  };
  for (const [f, codec] of [["a9.webm", "vp9"], ["a8.webm", "vp8"]]) {
    const c = await framePx(await over(join(m, f), `over-${codec}`), codec);
    check(`${codec} alpha webm composites over red (preview)`, c[0] > 100 && c[1] > 100 && c[1] < 160, c);
  }
  { // render, then import the render, then composite it over red
    const dir = join(tmp, "rt");
    api.create(dir, { width: W, height: H, fps: 24 });
    await applyLatest(dir, [{ op: "set_settings", background: "#00000000" },
      { op: "add_clip", track: "overlay", src: join(m, "v.mp4"), at: 0, duration: 1, size: [120, 90], position: "top_left" }]);
    const rt = join(dir, "renders", "rt.webm");
    await renderVideo(api.openProject(dir).absolutized(api.openProject(dir).load()), api.openProject(dir).root, rt, { workers: 1 });
    check("round trip: render is flagged alpha on import", (await api.probe(rt)).alpha === true, (await api.probe(rt)));
    const over2 = await over(rt, "rt-over");
    const c = await framePx(over2, "rt");
    const corner = px(rgbaFrame(join(over2, "previews", "rt.png"), 0), W - 6, H - 6);
    check("round trip: transparent area shows the red background", corner[0] > 240 && corner[1] < 16 && corner[2] < 16, corner);
    check("round trip: opaque video area is not red", !(c[0] > 240 && c[1] < 16 && c[2] < 16), c);
  }
  { // an ffmpeg without the libvpx decoders: the alpha source fails closed
    const real = realBin("ffmpeg");
    const bin = join(tmp, "nolibvpx");
    fakeBin(bin, "ffmpeg", `const a = process.argv.slice(2);
if (a[1] === "-decoders") {
  const r = (await import("node:child_process")).spawnSync(${JSON.stringify(real)}, a, { encoding: "utf8" });
  process.stdout.write(r.stdout.split("\\n").filter((l) => !l.includes("libvpx")).join("\\n")); process.exit(0);
}
${passThrough(real)}`);
    const code = `const {FrameSource}=await import(${JSON.stringify(join(import.meta.dir, "../src/media.ts"))});` +
      `const o={kind:"video",srcW:64,srcH:64,rate:24,fit:"fill",box:[64,64],facts:${JSON.stringify({ ...VIDEO_FACTS, format: "matroska,webm" })}};const t=(x)=>{try{new FrameSource({path:"a.webm",...o,...x});return "ok"}catch(e){return e.code+"|"+e.hint}};` +
      `console.log(JSON.stringify([t({codec:"vp9",alpha:true}),t({codec:"vp8",alpha:true}),t({codec:"vp9",alpha:false}),t({codec:"h264",alpha:true}),t({codec:"constructor",alpha:true})]))`;
    const c = spawnSync(process.execPath, ["--no-install", "-e", code], { cwd: tmp, encoding: "utf8",
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: tmp, AGENTCUT_HOME: join(tmp, "home"), AGENTCUT_CACHE: join(tmp, "cache") } });
    const [a9, a8, op, h2, inherited] = JSON.parse(c.stdout || "[]");
    const hint = (x: string) => x.slice(x.indexOf("|") + 1);
    check("no libvpx decoder: alpha vp9 fails with missing_dependency and a hint naming libvpx-vp9",
      a9?.startsWith("missing_dependency|") && hint(a9).includes("libvpx-vp9"), { a9, err: c.stderr.slice(0, 300) });
    check("no libvpx decoder: alpha vp8 fails with missing_dependency and a hint naming libvpx",
      a8?.startsWith("missing_dependency|") && hint(a8).includes("libvpx") && !hint(a8).includes("libvpx-vp9"), { a8 });
    check("no libvpx decoder: opaque sources are unaffected", op === "ok" && h2 === "ok", { op, h2 });
    check("an inherited object key is not a codec", inherited === "ok", { inherited });
    { // a failed `-decoders` listing is not kept: the first alpha source fails closed, the next one works once the listing succeeds
      const flaky = join(tmp, "flaky");
      const tried = JSON.stringify(join(flaky, "tried"));
      fakeBin(flaky, "ffmpeg", `const fs = await import("node:fs");
if (process.argv[3] === "-decoders" && !fs.existsSync(${tried})) { fs.writeFileSync(${tried}, ""); process.exit(1); }
${passThrough(real)}`);
      const two = code.replace(/console\.log\(JSON\.stringify\(\[.*$/, `console.log(JSON.stringify([t({codec:"vp9",alpha:true}),t({codec:"vp9",alpha:true})]))`);
      const f = spawnSync(process.execPath, ["--no-install", "-e", two], { cwd: tmp, encoding: "utf8",
        env: { PATH: `${flaky}${delimiter}${process.env.PATH}`, HOME: tmp, AGENTCUT_HOME: join(tmp, "home"), AGENTCUT_CACHE: join(tmp, "cache") } });
      const [first, second] = JSON.parse(f.stdout || "[]");
      check("a failed decoder listing is not cached", first?.startsWith("missing_dependency|") && second === "ok", { first, second, err: f.stderr.slice(0, 300) });
    }
  }
}

console.log("ffmpeg reads only local files and pipes");
{
  // the listener runs in a child process: this process blocks in spawnSync while ffmpeg runs
  const lis = spawn(process.execPath, ["--no-install", "-e",
    `const n=require("node:net");let c=0;const s=n.createServer(k=>{c++;k.destroy()});` +
    `s.listen(0,"127.0.0.1",()=>console.log(s.address().port));process.stdin.on("data",()=>console.log(c))`], { cwd: tmp, stdio: ["pipe", "pipe", "ignore"] });
  console.log(`  listener pid ${lis.pid}`);
  try {
    const lines: string[] = []; let wake: (() => void) | null = null;
    let buf = "";
    lis.stdout!.on("data", (d) => { buf += d; const p = buf.split("\n"); buf = p.pop()!; lines.push(...p); wake?.(); });
    const nextLine = async () => {
      const t = Date.now();
      while (!lines.length) {
        if (Date.now() - t > 10_000) throw new Error("listener child gave no line in 10 s");
        await new Promise<void>((r) => { wake = r; setTimeout(r, 200); });
      }
      return lines.shift()!;
    };
    const port = Number(await nextLine());
    const requests = async () => { lis.stdin!.write("\n"); return Number(await nextLine()); };
    const url = `tcp://127.0.0.1:${port}/a.wav`;
    const { beats, loudness } = await import("../src/analyze.ts");
    const { FrameSource, probe: probeMedia } = await import("../src/media.ts");
    const refused = async (f: () => unknown) => { try { await f(); return false; } catch { return true; } };
    // probe is the only ffprobe caller: it checks the path exists first, so a URL never reaches ffprobe
    check("probe of a URL stops at not_found", (await (async () => { try { (await probeMedia(url)); return "opened"; } catch (e: any) { return e.code; } })()) === "not_found");

    check("beats refuses a non-file source", await refused(() => beats(url)));
    await loudness(url);
    const fs = new FrameSource({ path: url, kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], facts: VIDEO_FACTS });
    check("decode refuses a non-file source", (await fs.readAt(0).catch((e) => e.code)) === "decode_failed");
    fs.close();
    const opened = await requests();
    check("a non-file source is never opened", opened === 0, opened);
    // a playlist that names a network URL: probe and decode both refuse it
    const list = join(m, "net.m3u8");
    writeFileSync(list, `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nhttp://127.0.0.1:${port}/seg.ts\n#EXT-X-ENDLIST\n`);
    check("probe refuses a playlist that names a network URL", await refused(async () => (await probeMedia(list))));
    const dec = new FrameSource({ path: list, kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], facts: VIDEO_FACTS });
    check("decode refuses a playlist that names a network URL", (await dec.readAt(0).catch((e) => e.code)) === "decode_failed");
    dec.close();
    const total = await requests();
    check("no request reached the listener", total === 0, total);
  } finally {
    lis.kill();
  }
}

console.log("font given by file path");
{
  const FD = "/System/Library/Fonts/Supplemental";
  const srcA = join(FD, "Apple Chancery.ttf"), srcB = join(FD, "Andale Mono.ttf");
  if (!existsSync(srcA) || !existsSync(srcB)) console.log("  - skipped: no system .ttf to copy");
  else {
    const fa = join(tmp, "fontsA"), fb = join(tmp, "fontsB");
    mkdirSync(fa); mkdirSync(fb);
    writeFileSync(join(fa, "Brand.ttf"), readFileSync(srcA));
    writeFileSync(join(fb, "Brand.ttf"), readFileSync(srcB));
    const { resolveFont, refreshFonts } = await import("../src/fonts.ts");
    const a = resolveFont(join(fa, "Brand.ttf")), b = resolveFont(join(fb, "Brand.ttf"));
    check("same-named font files get different families", a.family !== b.family, { a: a.family, b: b.family });
    check("weight '700' (string) is 700", resolveFont("Arial", "700").weight === 700 && resolveFont("Arial", "bold").weight === 700);
    const before = resolveFont("Arial");
    refreshFonts();
    check("refreshFonts drops resolved fonts", resolveFont("Arial") !== before);
    // validation runs before Skia loads (CLI frame/sheet/review, 1-worker render): the preview must still use the file
    const pf = (name: string) => {
      const d = join(tmp, name);
      api.create(d, { width: 320, height: 120, fps: 24 });
      return d;
    };
    const fileP = pf("fontp"), refP = pf("fontref");
    await applyLatest(fileP, { op: "add_clip", track: "text", text: "Hamburg", at: 0, duration: 1, font_size: 60, font: join(fa, "Brand.ttf") });
    await applyLatest(refP, { op: "add_clip", track: "text", text: "Hamburg", at: 0, duration: 1, font_size: 60, font: "Arial", weight: 400 });
    const childJs = join(tmp, "frame-child.ts");
    writeFileSync(childJs, `import { writeFileSync } from "node:fs";
const api = await import(${JSON.stringify(join(import.meta.dir, "../src/api.ts"))});
const r = await api.frameImage(process.argv[2], 0);
writeFileSync(process.argv[3], r.data);\n`);
    const shot = (proj: string, o: string) => spawnSync(process.execPath, ["--no-install", childJs, proj, o], { encoding: "utf8" });
    // the first run of a project writes the family cache that its later runs validate against (the cache is keyed by the project's fonts dir)
    shot(refP, join(tmp, "font-ref.png")); const rb = shot(refP, join(tmp, "font-ref.png"));
    shot(fileP, join(tmp, "font-file.png")); const ra = shot(fileP, join(tmp, "font-file.png"));
    check("frame children ran", ra.status === 0 && rb.status === 0, { a: ra.stderr?.slice(0, 300), b: rb.stderr?.slice(0, 300) });
    check("a frame drawn after validation uses the file font, not the fallback",
      ra.status === 0 && rb.status === 0 && !readFileSync(join(tmp, "font-file.png")).equals(readFileSync(join(tmp, "font-ref.png"))));
  }
}

console.log("an encoder killed by a signal ends the frame loop");
{
  const { encodeFrames } = await import("../src/encode.ts"), { ChildProcess } = await import("node:child_process");
  const proto = ChildProcess.prototype as any, spawned = proto.spawn, px = Buffer.alloc(64 * 64 * 4);
  let enc: any, drawn = 0;
  proto.spawn = function (o: any) { if (o.args?.includes("rawvideo")) enc = this; return spawned.call(this, o); };
  const r: any = { fps: 24, W: 64, H: 64, close: async () => {}, pixels: () => px, frame: async () => {
    if (++drawn === 5) { const gone = new Promise((ok) => enc.once("exit", ok)); enc.kill("SIGKILL"); await gone; }
  } };
  let code = "done";
  try { await encodeFrames(r, 0, 0, 200, ["-c:v", "libx264"], join(tmp, "killed.mp4")); }
  catch (e: any) { code = e.code ?? e.message; }
  finally { proto.spawn = spawned; }
  check("an encoder killed by a signal: encode_failed, and no frame is drawn after it is gone", code === "encode_failed" && drawn === 5, { code, drawn });
}

console.log("CJK text: an installed CJK font fills in, and glyphs no font has are reported");
{
  const { loadCanvas, C } = await import("../src/canvas.ts");
  await loadCanvas();
  const NONE = "\u{10FFFD}"; // a private-use code point in plane 16: no font maps it
  const CJK_RE = /^(Hiragino Sans|Heiti|Noto Sans CJK|Microsoft YaHei|Yu Gothic|Apple SD Gothic Neo|Malgun Gothic)/;
  const families = (C().GlobalFonts.families as { family: string }[]).map((f) => f.family);
  const cjkFont = families.find((f) => CJK_RE.test(f));
  {
    // a long session draws many distinct characters: what the coverage probe remembers stays bounded (unbounded it was ~0.2 KB per character). The heap is the
    // process's, so one before/after reading cannot tell a leak from what is not collected yet: a leak grows it round after round of new characters, so the
    // median round is judged: one odd reading does not fail it, and one round between two steps of a growing map does not pass it
    const { resolveFont, missingChars } = await import("../src/fonts.ts"), fam = resolveFont(undefined).family;
    const heap = () => { Bun.gc(true); return process.memoryUsage().heapUsed; };
    const probe = (from: number, n: number) => { for (let c = from; c < from + n; c += 500) missingChars(fam, String.fromCodePoint(...Array.from({ length: 500 }, (_, i) => c + i))); };
    probe(0x4e00, 2000);
    const grew: number[] = [];
    for (let r = 0, h = heap(); r < 3; r++) {
      probe(0x20000 + r * 40000, 40000);
      const now = heap();
      grew.push((now - h) / 2 ** 20); h = now;
    }
    check(`the glyph coverage memo stays bounded: 3 rounds of 40000 new characters grow the heap ${grew.map((g) => g.toFixed(1)).join(", ")} MB (the median under 2)`, [...grew].sort((a, b) => a - b)[1] < 2, grew);
  }
  {
    // symbols that an emoji font and a CJK font both have, and no other font of the stack: they keep the colour emoji glyph, drawn as the emoji font alone draws them
    const { resolveFont, cssFont, missingChars } = await import("../src/fonts.ts");
    const f = resolveFont(undefined), emoji = f.stack.find((s) => /Emoji/.test(s));
    const cv = C().createCanvas(80, 80), cx = cv.getContext("2d");
    const ink = (font: string, ch: string) => { cx.clearRect(0, 0, 80, 80); cx.font = font; cx.fillText(ch, 8, 60); return Buffer.from(cx.getImageData(0, 0, 80, 80).data.buffer); };
    const beforeEmoji = f.stack.slice(0, f.stack.indexOf(emoji ?? "")).filter((s) => !CJK_RE.test(s));
    const syms = [..."▶➡⬇☎"].filter((ch) => emoji && cjkFont && !missingChars(emoji, ch) && beforeEmoji.every((s) => missingChars(s, ch)));
    const { firstCovering } = await import("../src/fonts.ts");
    const bold = ["Arial Bold", "Helvetica Neue Bold", "Segoe UI Bold", "Noto Sans Bold", "DejaVu Sans Bold"];
    check("a preset font is chosen the same for text with symbols, emoji or CJK as for plain text", firstCovering(bold, "▶️ Watch ➡️ 🔥 你好") === firstCovering(bold, "Watch") && firstCovering(bold, "Watch") !== undefined, [firstCovering(bold, "▶️ Watch ➡️ 🔥 你好"), firstCovering(bold, "Watch")]);
    if (!syms.length) console.log("  - skipped: no emoji font or no symbol only the emoji and CJK fonts have");
    else check("symbols the emoji font has keep their colour glyph with a CJK font installed", syms.every((ch) => ink(cssFont(f, 48), ch).equals(ink(`400 48px "${emoji}"`, ch))), syms);
  }
  const D = join(tmp, "cjk");
  api.create(D, { width: 320, height: 120, fps: 24 });
  await applyLatest(D, [{ op: "add_clip", track: "text", id: "t", text: NONE, at: 0, duration: 1, font_size: 60 }]);
  const draw = async (text: string) => { await applyLatest(D, [{ op: "update_clip", id: "t", set: { text } }]); return Buffer.from((await api.frameImage(D, 0, { scale: 1, format: "png" })).data); };
  if (!cjkFont) console.log("  - skipped: no CJK font installed");
  else {
    const none = await draw(NONE);
    const T1 = "你好，世界！今天我们一起做视频。日本語のテキストも、한국어 텍스트도";
    const boxes: string[] = [];
    for (const ch of new Set([...T1])) if (ch.trim() && !/[\x20-\x7e]/.test(ch) && (await draw(ch)).equals(none)) boxes.push(ch);
    check("every Chinese, Japanese and Korean character of the sample draws a glyph with the default font (none looks like a missing glyph)", boxes.length === 0, boxes);
  }
  await applyLatest(D, [{ op: "update_clip", id: "t", set: { text: `Hello ${NONE} there` } }, { op: "add_clip", track: "text", id: "e", text: "👨‍👩‍👧 family 🇻🇳 flag 1️⃣ keycap 👍🏽 tone ❤️ heart", at: 1, duration: 1 }]);
  const v = spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), "validate", "-p", D], { encoding: "utf8" }); // a fresh process: Skia is not loaded when it starts
  const vj = JSON.parse(v.stdout);
  check("validate in a fresh process warns, naming the character no font has", vj.warnings === 1 && vj.issues[0].level === "warning" && vj.issues[0].message.includes(NONE) && vj.issues[0].path.includes("<t>"), vj);
  const ij = JSON.parse(spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), "info", "-p", D], { encoding: "utf8" }).stdout);
  check("info in a fresh process counts the same warnings as validate", ij.warnings === vj.warnings && ij.errors === vj.errors, { info: [ij.errors, ij.warnings], validate: [vj.errors, vj.warnings] });
  check("an emoji sequence, a flag, a keycap, a skin tone and a heart give no warning", !vj.issues.some((i: any) => i.path.includes("<e>")), vj);

  // when Skia is loaded for the font checks: a child process validates and reads info, and says whether it loaded Skia (no test-only export: canvasLoaded is the module's own)
  const gateJs = join(tmp, "gate-child.ts");
  writeFileSync(gateJs, `const api = await import(${JSON.stringify(join(import.meta.dir, "../src/api.ts"))});
const { canvasLoaded } = await import(${JSON.stringify(join(import.meta.dir, "../src/canvas.ts"))});
const v = await api.validate(process.argv[2]), i = await api.info(process.argv[2]);
console.log(JSON.stringify({ valid: v.valid, errors: v.errors, warnings: v.warnings, issues: v.issues, infoErrors: i.errors, infoWarnings: i.warnings, loaded: canvasLoaded() }));\n`);
  const gate = (proj: string, cache: string) => JSON.parse(spawnSync(process.execPath, ["--no-install", gateJs, proj], { encoding: "utf8", env: { ...process.env, AGENTCUT_CACHE: cache } }).stdout);
  const U = join(tmp, "gate-unknown-font");
  api.create(U, { width: 320, height: 120, fps: 24 });
  await applyLatest(U, [{ op: "add_clip", track: "text", text: "Hello", at: 0, duration: 1, font: "NoSuchFontXyz" }], { allowInvalid: true });
  const cold = gate(U, join(tmp, "gate-cache")), warm = gate(U, join(tmp, "gate-cache"));
  check("empty cache, ASCII text, unknown font: validate and info both report it (Skia is loaded to learn the families)", cold.valid === false && cold.errors === 1 && cold.infoErrors === 1 && /not found/.test(cold.issues[0].message) && cold.loaded === true, cold);
  check("warm cache: the same answer, and Skia is not loaded", warm.valid === false && warm.errors === 1 && warm.infoErrors === 1 && warm.issues[0].message === cold.issues[0].message && warm.loaded === false, warm);
  const FILE = "/System/Library/Fonts/Supplemental/Andale Mono.ttf";
  if (!existsSync(FILE)) console.log("  - skipped: no system .ttf for the font-file row");
  else {
    const F = join(tmp, "gate-font-file");
    api.create(F, { width: 320, height: 120, fps: 24 });
    await applyLatest(F, [{ op: "add_clip", track: "text", text: "Hello", at: 0, duration: 1, font: FILE }]);
    gate(F, join(tmp, "gate-cache-file")); // the family cache is kept per project (its fonts folder is part of the key): the first run writes it
    const without = gate(F, join(tmp, "gate-cache-file")), withSkia = await api.validate(F);
    check("ASCII text in a font file: validate gives the same issues without Skia as with it", without.loaded === false && without.valid === true && JSON.stringify(without.issues) === JSON.stringify(withSkia.issues) && without.errors === withSkia.errors && without.warnings === withSkia.warnings, { without, withSkia });
  }
}

console.log("decode and render failures");
{
  const { FrameSource } = await import("../src/media.ts");
  const code = (pr: Promise<unknown>) => pr.then(() => "ok", (e) => e?.code);
  // A-19: a decoder that ends early or fails becomes decode_failed instead of a held or zero frame
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=1", "-pix_fmt", "yuv420p", join(m, "short.ts"));
  const short = async (srcDuration?: number) => new FrameSource({ path: join(m, "short.ts"), kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], srcDuration, facts: (await api.probe(join(m, "short.ts"))) });
  const a = (await short(3));
  await a.readAt(0.5);
  check("a source that ends well inside its probed length is decode_failed, not a held frame", (await code(a.readAt(2))) === "decode_failed");
  a.close();
  const b = (await short(1.2));
  await b.readAt(0.5);
  check("past the probed length the last frame is still held", (await b.readAt(2)).length === 64 * 64 * 4);
  const z = (await short(3));
  check("a fresh source that ends with no frame well inside its probed length is decode_failed, not a zero frame", (await code(z.readAt(2))) === "decode_failed");
  z.close();
  // a fresh source (preview, still, sheet tile, later render segment) read past the end holds the last frame, like the streamed one
  const fresh = (await short()), held = await fresh.readAt(5).catch(() => Buffer.alloc(0));
  check("a fresh source read past the end returns the held last frame", held.length === 64 * 64 * 4 && held.some((x) => x !== 0) && held.equals(await b.readAt(2)), held.length);
  fresh.close();
  // an H.264 ts read after a seek prints decoder text about frames it decodes ahead of the first slot (they miss their references): that is no failure of the clip
  const ts264 = join(m, "h264.ts");
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=4", "-c:v", "libx264", "-preset", "veryfast", "-g", "12", "-bf", "2", "-x264-params", "open-gop=0", "-pix_fmt", "yuv420p", "-f", "mpegts", ts264);
  const h264 = async (path: string, srcIn: number) => new FrameSource({ path, kind: "video", srcW: 64, srcH: 64, rate: 25, fit: "fill", box: [64, 64], srcIn, srcDuration: 4, facts: (await api.probe(path)) });
  const streamed = (await h264(ts264, 0));
  for (let k = 0; k <= 108; k++) await streamed.readAt(k / 25);
  const heldTs = await streamed.readAt(4.4);
  streamed.close();
  for (const srcIn of [0, 3]) {
    const f = (await h264(ts264, srcIn)), got = await f.readAt((4.4 - srcIn)).catch((e) => e?.code); f.close();
    check(`a fresh H.264 ts read past the end (in ${srcIn}) holds the last frame the stream shows`, Buffer.isBuffer(got) && got.equals(heldTs), Buffer.isBuffer(got) ? got.length : got);
  }
  // a source that gives no frame well inside its probed length still fails (a ts cut after its first packets, read from a seek), and keeps the decoder's text in the message;
  // text from a frame that is shown (40 packets overwritten after the first second) fails no read: a stream from the file's start prints it, one that starts after the damage does not, and both hold the same last frame
  const tsBytes = readFileSync(ts264), packets = Math.floor(tsBytes.length / 188);
  writeFileSync(join(m, "h264-head.ts"), tsBytes.subarray(0, 188 * 12));
  const broken = Buffer.from(tsBytes);
  for (let i = 150; i < 190 && i < packets; i++) broken.fill(0x55, i * 188 + 8, i * 188 + 188); // which packets make the decoder print is a property of this stream: the row checks that it did
  writeFileSync(join(m, "h264-damaged.ts"), broken);
  const noFrame = (await h264(join(m, "h264-head.ts"), 1.5)), noFrameErr: any = await noFrame.readAt(0).catch((x) => x); noFrame.close();
  check("a plain clip whose ts gives no frame inside its probed length is decode_failed, with the decoder's text kept in the message", noFrameErr?.code === "decode_failed" && /the source ended after 0 frames at 1\.50s: [\s\S]*\[h264/.test(noFrameErr.message), noFrameErr?.message ?? "no error");
  const damagedText = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", join(m, "h264-damaged.ts"), "-f", "null", "-"], { encoding: "utf8" }).stderr;
  const damaged = (await h264(join(m, "h264-damaged.ts"), 0)), fromStart: any = await (async () => { for (let k = 0; k <= 108; k++) await damaged.readAt(k / 25); return damaged.readAt(4.32); })().catch((x) => x); damaged.close();
  const later = (await h264(join(m, "h264-damaged.ts"), 2)), fromLater: any = await later.readAt(2.32).catch((x) => x); later.close();
  check("a ts damaged in a shown frame holds the same last frame whether its stream starts at 0 or after the damage", /\[h264/.test(damagedText) && Buffer.isBuffer(fromStart) && Buffer.isBuffer(fromLater) && fromStart.equals(fromLater),
    [damagedText.slice(0, 120), fromStart?.code ?? fromStart?.length, fromLater?.code ?? fromLater?.length]);
  // a loop clip repeats the probed length (2 s here): a source that ends well inside it fails as a plain clip's does, within the plain clip's allowance it is read
  for (const [name, secs] of [["loop-short", 1], ["loop-near", 1.7]] as const) ff("-f", "lavfi", "-i", `testsrc2=size=64x64:rate=30:duration=${secs}`, "-pix_fmt", "yuv420p", join(m, `${name}.mp4`));
  const looped = async (name: string, srcIn: number) => new FrameSource({ path: join(m, `${name}.mp4`), kind: "video", srcW: 64, srcH: 64, rate: 30, fit: "fill", box: [64, 64], srcIn, srcDuration: 2, loop: true, facts: (await api.probe(join(m, `${name}.mp4`))) });
  const short1 = (await looped("loop-short", 0)), shortErr: any = await short1.readAt(0).catch((x) => x); short1.close(); // the check reads at D - 0.5 - 1/r whatever the in-point: one in-point runs the same branch as any
  check("a loop source that ends well inside its probed length is decode_failed, naming the recorded length, with the relink, remux and loop false hint",
    shortErr?.code === "decode_failed" && /the project records 2\.00s of picture/.test(shortErr.message) && /relink_asset/.test(shortErr.hint) && /remux/.test(shortErr.hint) && /loop false/.test(shortErr.hint), shortErr?.message ?? "no error");
  // a source whose frame interval (1 s) is above the allowance: its last frame starts before the check's point, and the loop must still read across the wrap
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=1:duration=4", "-pix_fmt", "yuv420p", join(m, "loop-slow.mp4"));
  const slowInfo = (await api.probe(join(m, "loop-slow.mp4"))), slow = new FrameSource({ path: join(m, "loop-slow.mp4"), kind: "video", srcW: 64, srcH: 64, srcFps: slowInfo.fps, rate: 30, fit: "fill", box: [64, 64], srcDuration: slowInfo.video_duration ?? slowInfo.duration, loop: true, facts: slowInfo });
  const slowWrap = await slow.readAt(4.5).catch((x) => x?.code); slow.close();
  check("a 1 fps loop source is read across the wrap, not refused by the length check", Buffer.isBuffer(slowWrap), slowWrap);
  const near = (await looped("loop-near", 0)), nearFrame = await near.readAt(0).catch((x) => x?.code); near.close();
  check("a loop source short by less than the allowance of a plain clip (0.5 s) is read", Buffer.isBuffer(nearFrame), nearFrame);
  // a freeze at or past the video's end holds its last frame, as a playing clip does (the seek of a still lands past the last frame's interval)
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=2", "-pix_fmt", "yuv420p", join(m, "endclip.mp4"));
  const frz = async (srcIn: number, srcDuration = 2, mode: { loop?: boolean; reverse?: boolean } = {}) => new FrameSource({ path: join(m, "endclip.mp4"), kind: "video", srcW: 64, srcH: 64, rate: 30, fit: "fill", box: [64, 64], srcDuration, freeze: true, srcIn, facts: (await api.probe(join(m, "endclip.mp4"))), ...mode });
  const lastPlayed = new FrameSource({ path: join(m, "endclip.mp4"), kind: "video", srcW: 64, srcH: 64, rate: 30, fit: "fill", box: [64, 64], srcDuration: 2, facts: (await api.probe(join(m, "endclip.mp4"))) });
  const tailRef = await lastPlayed.readAt(5);
  const inside = (await frz(1.0)), insideFrame = await inside.readAt(0);
  check("a freeze well inside the source still holds the frame at its in-point", insideFrame.length === 64 * 64 * 4 && !insideFrame.equals(tailRef));
  for (const at of [2, 2.2, 6]) {
    const fz = (await frz(at));
    const got = await fz.readAt(0).catch((e) => e?.code);
    check(`a freeze with in ${at} (source 2 s) holds the source's last frame`, Buffer.isBuffer(got) && got.equals(tailRef), Buffer.isBuffer(got) ? got.length : got);
    fz.close();
  }
  for (const [name, mode, at] of [["reverse", { reverse: true }, 2], ["reverse", { reverse: true }, 6]] as const) {
    const fz = (await frz(at, 2, mode));
    const got = await fz.readAt(0).catch((e) => e?.code);
    check(`a frozen ${name} clip with in ${at} (source 2 s) holds the source's last frame`, Buffer.isBuffer(got) && got.equals(tailRef), Buffer.isBuffer(got) ? got.length : got);
    fz.close();
  }
  { // a looping clip's in past the source length wraps into it (freeze_frame in the second pass), and holds the frame that was playing, not the last one
    const wrapped = (await frz(2.5, 2, { loop: true })), base = (await frz(0.5)), w = await wrapped.readAt(0).catch((e) => e?.code), b = await base.readAt(0);
    check("a frozen loop clip with in 2.5 (source 2 s) holds the frame at 0.5 s, not the last frame", Buffer.isBuffer(w) && w.equals(b) && !w.equals(tailRef), Buffer.isBuffer(w) ? w.length : w);
    wrapped.close(); base.close();
    const L = join(tmp, "freeze-loop"), P = join(tmp, "freeze-plain");
    for (const [d, op, at] of [[L, { loop: true, duration: 4 }, 2.5], [P, {}, 0.5]] as const) {
      api.create(d, { width: 64, height: 64, fps: 30 });
      await applyLatest(d, [{ op: "add_clip", track: "main", src: join(m, "endclip.mp4"), ...op }, { op: "freeze_frame", id: "vid1", at, duration: 1 }]);
    }
    const fl = await api.frameImage(L, 2.7, { scale: 1 }).catch((e: any) => e), fp = await api.frameImage(P, 0.7, { scale: 1 }).catch((e: any) => e);
    check("freeze_frame in the second pass of a looping clip holds the frame that was playing", fl?.data?.length > 100 && fp?.data?.length > 100 && Buffer.from(fl.data).equals(Buffer.from(fp.data)), fl?.code ?? fp?.code);
  }
  const cutOf = async (mode: { loop?: boolean; reverse?: boolean }) => new FrameSource({ path: join(m, "short.ts"), kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], srcDuration: 1.6, freeze: true, srcIn: 1, facts: (await api.probe(join(m, "short.ts"))), ...mode });
  const cut = (await cutOf({}));
  check("a freeze in a source that ends well inside its probed length is decode_failed, not a held frame", (await code(cut.readAt(0))) === "decode_failed");
  for (const mode of [{ loop: true }, { reverse: true }]) {
    const c = (await cutOf(mode));
    check(`a frozen ${Object.keys(mode)[0]} clip in a source that ends well inside its probed length is decode_failed`, (await code(c.readAt(0))) === "decode_failed");
    c.close();
  }
  for (const x of [inside, lastPlayed, cut]) x.close();
  {
    const F = join(tmp, "freeze-end");
    api.create(F, { width: 64, height: 64, fps: 30 });
    await applyLatest(F, [{ op: "add_clip", track: "main", src: join(m, "endclip.mp4") }, { op: "freeze_frame", id: "vid1", at: "end", duration: 1 }]);
    const fr = await api.frameImage(F, 2.5, { scale: 1 }).catch((e: any) => e);
    check("freeze_frame at the end of a clip that runs to the end of its file renders", fr?.data?.length > 100, fr?.code ?? fr?.message);
  }
  {
    // matroska and webm give no per-stream length: the picture's end comes from the stream's own tag (when it starts with the container) or its packets, and a file written to a pipe has no length anywhere
    const pic = ["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=2"], sine = (d: number) => ["-f", "lavfi", "-i", `sine=frequency=440:duration=${d}`];
    const VP9 = ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"], MKV = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"], WEBM = [...VP9, "-c:a", "libopus"];
    const made = async (name: string, args: string[]) => { ff(...args, join(m, name)); return (await api.probe(join(m, name))); };
    const piped = async (name: string, args: string[], format = "webm") => { writeFileSync(join(m, name), spawnSync("ffmpeg", ["-v", "error", "-y", ...args, "-f", format, "-"], { maxBuffer: 1 << 26 }).stdout); return (await api.probe(join(m, name))); };
    const is = (x: number | undefined, want: number) => x !== undefined && Math.abs(x - want) < 0.03; // AAC priming (1024/44100 s) and Opus padding shift the container clock.
    const longer = [(await made("mk-long.mkv", [...pic, ...sine(2.5), ...MKV])), (await made("mk-long.webm", [...pic, ...sine(2.5), ...WEBM]))];
    check("an mkv and a webm whose sound outlasts the picture record the picture's length and the container's", longer.every((i) => is(i.video_duration, 2) && i.duration > 2.4), longer.map((i) => [i.video_duration, i.duration]));
    const shorter = [(await made("mk-short.mkv", [...pic, ...sine(1.5), ...MKV])), (await made("mk-short.webm", [...pic, ...sine(1.5), ...WEBM]))];
    check("an mkv and a webm whose sound is shorter record no picture length: the container's is the picture's", shorter.every((i) => i.video_duration === undefined && is(i.duration, 2)), shorter.map((i) => [i.video_duration, i.duration]));
    const late = (await made("mk-late.mkv", ["-itsoffset", "1", ...pic, ...sine(3.5), ...MKV])); // the stream's tag is an end time here, not a length: the picture ends at 3 s
    check("an mkv whose picture starts 1 s late and ends before its sound records where the picture ends on the container's clock", is(late.video_start, 1) && is(late.video_duration, 3) && late.duration > 3.4, late);
    const shifted = (await made("mk-shift.mkv", [...pic, ...sine(2.5), ...MKV, "-output_ts_offset", "1.4"])); // every stream starts at 1.4 s on the file's own clock: an end-time tag would read 3.4
    check("an mkv whose streams all start at 1.4 s, with sound longer, records the picture's length, not its end on the file's clock", is(shifted.container_start, 1.4) && is(shifted.video_start, 0) && is(shifted.video_duration, 2) && Math.abs(shifted.duration - 2.5) < 0.05, shifted); // the AAC track adds its priming (23 ms) to the 2.5 s of sound
    // matroska, ogg, nut and asf report the end on the file's clock as the length; the file's length is that less the container's start
    const offset = ["-output_ts_offset", "1.4"], shiftedWebm = (await made("mk-shift.webm", [...pic, ...sine(2.5), ...WEBM, ...offset]));
    const shiftedAudio = [(await made("ao-shift.mkv", [...sine(2.5), "-c:a", "libopus", ...offset])), (await made("ao-shift.ogg", [...sine(2.5), "-c:a", "libopus", ...offset])),
      (await made("ao-shift.nut", [...sine(2.5), "-c:a", "pcm_s16le", ...offset])), (await made("ao-shift.wma", [...sine(2.5), "-c:a", "wmav2", ...offset]))];
    check("a webm, an audio-only mkv, ogg, nut and asf whose streams all start at 1.4 s record the length of the sound (2.5 s), not its end on the file's clock",
      is(shiftedWebm.duration, 2.5) && is(shiftedWebm.video_duration, 2) && shiftedAudio.every((i) => i.kind === "audio" && Math.abs(i.duration - 2.5) < 0.05), [shiftedWebm.duration, shiftedWebm.video_duration, ...shiftedAudio.map((i) => i.duration)]);
    // a stream that starts before 0 on the file's clock (a cut, an edit list): the end on the clock is that much shorter than the length
    const early = ["-output_ts_offset", "-0.5", "-avoid_negative_ts", "disabled"], earlySound = (await made("ao-early.mka", [...sine(2.5), "-c:a", "libopus", ...early])), earlyOgg = (await made("ao-early.ogg", [...sine(2.5), "-c:a", "libopus", ...early]));
    const earlyMkv = (await made("mk-early.mkv", [...pic, "-itsoffset", "-0.5", ...sine(2.5), ...MKV.slice(0, 4), "-c:a", "libopus", "-avoid_negative_ts", "disabled"])); // the sound starts at -0.5 s, the picture at 0 s
    check("an mka and an ogg whose sound starts at -0.5 s, and an mkv whose sound does, record the 2.5 s of sound, not its end on the file's clock",
      [earlySound, earlyOgg, earlyMkv].every((i) => Math.abs(i.duration - 2.5) < 0.05) && is(earlyMkv.container_start, -0.5) && is(earlyMkv.video_start, 0.5), [earlySound.duration, earlyOgg.duration, earlyMkv]);
    // the matroska demuxer gives no time to a block before 0: a picture that starts at -0.5 s has unstamped first packets
    const refused = async (name: string, args: string[]) => { try { return (await made(name, args)); } catch (e: any) { return { code: e.code, message: e.message, hint: e.hint }; } };
    const unstamped = [(await refused("mk-unstamped.mkv", [...pic, ...sine(2.5), ...MKV.slice(0, 4), "-c:a", "libopus", ...early])), (await refused("mk-unstamped-pic.mkv", [...pic, ...MKV.slice(0, 4), ...early]))];
    check("an mkv whose first picture packets carry no timestamp, with sound and without, is refused when probed", unstamped.every((i) => i.code === "bad_media"), unstamped);
    const longPcm = (await made("avi-long-pcm.avi", [...pic, ...sine(3), "-c:v", "mpeg4", "-c:a", "pcm_s16le"]));
    check("an avi whose uncompressed sound outlasts its picture records the sound's length and the picture's", is(longPcm.duration, 3) && is(longPcm.video_duration, 2), longPcm);
    // a file cut off mid-write keeps its header's planned length (3 s), which is not recorded: the record is where its packets end, the picture's at 1.52 s and the sound's at 1.49 s, both under the 2.27 s of this sound that 200000 bytes can hold (88200 bytes/s)
    writeFileSync(join(m, "avi-cut-pcm.avi"), readFileSync(join(m, "avi-long-pcm.avi")).subarray(0, 200000));
    const cutPcm = (await api.probe(join(m, "avi-cut-pcm.avi")));
    check("an avi cut off mid-write records the sound its packets hold, not the length its header plans", cutPcm.duration > 1.2 && cutPcm.duration < 200000 / 88200, cutPcm);
    // every picture packet counts, the one the cut falls in included (a loop's stream wraps after its frame). A file with no sound records the picture's end as its length, whatever the bytes hold: half of a 2 s picture
    ff(...pic, "-c:v", "mpeg4", join(m, "avi-pic.avi"));
    writeFileSync(join(m, "avi-cut-pic.avi"), readFileSync(join(m, "avi-pic.avi")).subarray(0, statSync(join(m, "avi-pic.avi")).size >> 1));
    const cutPic = (await api.probe(join(m, "avi-cut-pic.avi"))), cutPackets = +probeValue(join(m, "avi-cut-pic.avi"), "stream=nb_read_packets", { stream: "v:0", countPackets: true });
    check("an avi cut off mid-write records the picture its packets hold, the cut-off last one included, not a share of the length its header plans", is(cutPic.duration, cutPackets / 25), { ...cutPic, cutPackets });
    // a clip past a cut avi's picture holds its last frame, as validate says: the stream from the clip's start, which decodes the cut-off packet, holds the frame a fresh read there (a preview, a later render segment) shows
    const cutSrc = async (f: string) => { const facts = (await api.probe(join(m, f))); return new FrameSource({ path: join(m, f), kind: "video", srcW: 64, srcH: 64, rate: 25, fit: "fill", box: [64, 64], srcDuration: facts.video_duration ?? facts.duration, facts }); };
    const pastCut = await Promise.all(["avi-cut-pic.avi", "avi-cut-pcm.avi"].map(async (f) => {
      const at = (await api.probe(join(m, f))).duration + 0.4, played = (await cutSrc(f)), fresh = (await cutSrc(f));
      const streamed: any = await (async () => { for (let k = 0; k <= Math.round(at * 25); k++) await played.readAt(k / 25); return played.readAt(at); })().catch((x) => x), held: any = await fresh.readAt(at).catch((x) => x);
      played.close(); fresh.close();
      return (Buffer.isBuffer(streamed) && Buffer.isBuffer(held) && streamed.equals(held)) || [f, streamed?.code ?? "frame", held?.code ?? "frame"];
    }));
    check("a clip read past a cut avi's picture, with sound and without, holds the frame a fresh read there shows", pastCut.every((x) => x === true), pastCut);
    const mad = (a: Buffer, b: Buffer) => { let s = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) s += Math.abs(a[i] - b[i]); return s / (a.length * 0.75); };
    { // one worker streams the whole clip: the render holds the frame the preview shows past the end (64x64 at draft quality; the encode's loss stays well under the step to the frame before)
      const CH = join(tmp, "cut-hold"), out = join(CH, "renders", "w1.mp4");
      api.create(CH, { width: 64, height: 64, fps: 25 });
      await applyLatest(CH, [{ op: "add_clip", track: "main", src: join(m, "avi-cut-pic.avi"), duration: 2 }]);
      const rendered: any = await api.render(CH, { out, workers: 1, quality: "draft", sheet: false }).catch((e: any) => e);
      const rgba = (args: string[], input?: Buffer) => spawnSync("ffmpeg", ["-v", "error", "-nostdin", ...args, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { input, maxBuffer: 1 << 26 }).stdout as Buffer;
      const preview = async (t: number) => rgba(["-i", "-"], Buffer.from((await api.frameImage(CH, t, { scale: 1 })).data));
      const raw = rendered?.code ? Buffer.alloc(0) : rgba(["-i", out]), fb = 64 * 64 * 4, last = raw.subarray(raw.length - fb);
      const held = await preview(1.96), before = await preview(cutPic.duration - 0.08); // the picture's last slot but one
      const d = raw.length === 50 * fb ? [mad(last, held), mad(last, before)] : [];
      check("a 2 s clip of a cut avi rendered by one worker holds the frame the preview shows past the picture's end", !rendered?.code && d.length === 2 && d[0] < d[1] / 1.5, rendered?.code ? [rendered.code, rendered.message] : { frames: raw.length / fb, d });
    }
    const pipedAvi = (await piped("pipe-pcm.avi", [...pic, ...sine(3), "-c:v", "mpeg4", "-c:a", "pcm_s16le"], "avi"));
    check("an avi written to a pipe records the lengths its packets hold, not its header's placeholders", is(pipedAvi.duration, 3) && is(pipedAvi.video_duration, 2), pipedAvi);
    // flv and avi files where a seek near the picture's start does not land (h264 and mpeg4 holding frames back, sorenson with its sound ahead of the picture): slot 0 is the file's first picture, and slot 17 streamed from 0 is slot 17 read fresh (a read that seeks)
    const nearStart = await Promise.all(([["ns-h264-aac.flv", [...pic, ...sine(2), ...MKV]], ["ns-h264.avi", [...pic, ...MKV.slice(0, 4)]], ["ns-flv1-mp3.flv", [...pic, ...sine(2), "-c:v", "flv", "-c:a", "libmp3lame"]],
      ["ns-mpeg4.avi", [...pic, "-c:v", "mpeg4", "-bf", "2"]]] as const).map(async ([f, args]) => {
      ff(...args, join(m, f));
      const first = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", join(m, f), "-map", "0:V:0", "-frames:v", "1", "-vf", "scale=64:64:flags=bicubic,format=rgba", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 26 }).stdout as Buffer;
      const fresh = (await cutSrc(f)), streamed = (await cutSrc(f)), late = (await cutSrc(f));
      const at0: any = await fresh.readAt(0).catch((e) => e), f17: any = await late.readAt(17 / 25).catch((e) => e);
      let s17: any;
      for (let k = 0; k <= 17 && !(s17 instanceof Error); k++) s17 = await streamed.readAt(k / 25).catch((e) => e);
      for (const x of [fresh, streamed, late]) x.close();
      const why = (x: any) => x?.code ?? x?.message ?? "frame";
      const d0 = Buffer.isBuffer(at0) && first.length > 0 && first.length === at0.length ? mad(at0, first) : -1, frames = Buffer.isBuffer(s17) && Buffer.isBuffer(f17);
      return (d0 >= 0 && d0 < 1 && frames && s17.equals(f17)) || [f, Buffer.isBuffer(at0) ? { d0, first: first.length } : why(at0), frames ? mad(s17, f17) : [why(s17), why(f17)]];
    }));
    check("an flv or avi whose seek near the picture's start does not land shows its first picture at slot 0, and the same slot 17 streamed from 0 as read fresh", nearStart.every((x) => x === true), nearStart);
    // an mkv, a webm, an mp4 and a mov (header in front) cut short (a copy or download that stopped) keep the length their header plans (2 s), which is not recorded: the record is where their packets end
    const cutOff = async (name: string, args: string[], share: number) => {
      ff(...args, join(m, name));
      const whole = readFileSync(join(m, name)), cut = join(m, `cut-${name}`);
      writeFileSync(cut, whole.subarray(0, Math.floor(whole.length * share)));
      const packets = +probeValue(cut, "stream=nb_read_packets", { stream: "v:0", countPackets: true });
      return { ...(await api.probe(cut)), packets };
    };
    const H264 = [...MKV.slice(0, 4), "-bf", "0"], FAST = ["-movflags", "+faststart"]; // no B-frames: the packets a cut leaves are the first frames, so their count is the picture's length
    const cutPics = [(await cutOff("half-pic.mkv", [...pic, ...H264], 0.5)), (await cutOff("half-pic.webm", [...pic, ...VP9], 0.5)), (await cutOff("half-pic.mp4", [...pic, ...H264, ...FAST], 0.5)), (await cutOff("half-pic.mov", [...pic, ...H264, ...FAST], 0.5))];
    check("an mkv, a webm, an mp4 and a mov cut short record the picture their packets hold, not the length their header plans", cutPics.every((i) => is(i.duration, i.packets / 25)), cutPics.map((i) => [i.duration, i.packets]));
    // with sound: at this cut the picture is the longer stream, so the record is still where its packets end
    const cutSound = [(await cutOff("half-snd.mkv", [...pic, ...sine(2), ...H264, "-c:a", "aac"], 0.57)), (await cutOff("half-snd.mp4", [...pic, ...sine(2), ...H264, "-c:a", "aac", ...FAST], 0.57))];
    check("an mkv and an mp4 with sound cut short record where their packets end", cutSound.every((i) => i.has_audio && is(i.duration, i.packets / 25)), cutSound.map((i) => [i.duration, i.packets]));
    // a picture in an image codec has no length left either: its packets, not the missing length, tell a video from a still
    const cutMjpeg = (await cutOff("half-mjpeg.mkv", [...pic, "-c:v", "mjpeg", "-pix_fmt", "yuvj420p"], 0.5));
    check("an mjpeg mkv cut short records a video of its packets' length, not an image", cutMjpeg.kind === "video" && is(cutMjpeg.duration, cutMjpeg.packets / 25), [cutMjpeg.kind, cutMjpeg.duration, cutMjpeg.packets]);
    // nor does one written to a pipe or live (a webcam's mjpeg saved as it streams); a one-frame one is still a still
    const MJ = ["-c:v", "mjpeg", "-pix_fmt", "yuvj420p"], pipedPics = [(await piped("pipe-mjpeg.mkv", [...pic, ...MJ], "matroska")), (await piped("pipe-png.mkv", [...pic, "-c:v", "png"], "matroska")),
      (await piped("pipe.mjpeg", [...pic, ...MJ], "mjpeg")), (await piped("pipe-mjpeg-aac.mkv", [...pic, ...sine(2), ...MJ, "-c:a", "aac"], "matroska"))], pipedOne = (await piped("pipe-one.mkv", [...pic, "-frames:v", "1", ...MJ], "matroska"));
    // FFmpeg before 8 starts an mkv's AAC at its priming packet (container_start -0.023 s, decoded as sound), so the length counts it; 8 and later skip it (container_start 0).
    // The last AAC packet's padding (20 ms here) counts on either: a pipe has no place to write the true end before FFmpeg 9.
    check("an mjpeg and a png mkv, a raw mjpeg stream and an mjpeg mkv with sound written to a pipe record a video of their packets' length, and a one-frame one an image",
      pipedPics.every((i) => i.kind === "video" && is(i.duration, 2 - i.container_start)) && pipedOne.kind === "image", [...pipedPics, pipedOne].map((i) => [i.kind, i.duration, i.container_start]));
    // a file that records no length, where ffprobe guesses one from the bitrate (4.09 s for this mjpeg mkv, 0.28 s short for this aac): its packets give the length
    const guessed = [(await piped("pipe-mjpeg-pcm.mkv", [...pic, ...sine(3), ...MJ, "-c:a", "pcm_s16le"], "matroska")), (await piped("pipe-vp9-pcm.mkv", [...pic, ...sine(2), ...VP9, "-c:a", "pcm_s16le"], "matroska"))];
    check("an mjpeg and a vp9 mkv with uncompressed sound written to a pipe record the lengths their packets hold, not a guess from the bitrate",
      is(guessed[0].duration, 3) && is(guessed[0].video_duration, 2) && is(guessed[1].duration, 2), guessed.map((i) => [i.duration, i.video_duration]));
    const rawAac = (await made("raw-20s.aac", [...sine(20), "-c:a", "aac"])), aacPackets = +probeValue(join(m, "raw-20s.aac"), "stream=nb_read_packets", { stream: "a:0", countPackets: true });
    check("a raw aac stream records the length its packets hold, not a guess from the bitrate", is(rawAac.duration, (aacPackets * 1024) / rawAac.sample_rate), [rawAac.duration, aacPackets]); // an aac packet holds 1024 samples
    { // a default clip of an mkv cut short plays to where its packets end, so one worker renders it whole
      const CM = join(tmp, "cut-mkv"), out = join(CM, "renders", "w1.mp4");
      api.create(CM, { width: 64, height: 64, fps: 25 });
      await applyLatest(CM, [{ op: "add_clip", track: "main", src: join(m, "cut-half-snd.mkv") }]);
      const rendered: any = await api.render(CM, { out, workers: 1, quality: "draft", sheet: false }).catch((e: any) => e);
      check("a default clip of an mkv cut short renders with one worker", !rendered?.code && is(rendered.duration, cutSound[0].duration), rendered?.code ? [rendered.code, rendered.message] : rendered.duration);
    }
    // mov/mp4 report their length, not an end: the same offset must leave the length alone (a wrong subtraction would give about 1.1 s)
    const shiftedMp4 = (await made("mp4-shift.mp4", ["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=2.5", ...sine(2.5), ...MKV, ...offset]));
    check("an mp4 whose streams all start at 1.4 s records its length (2.5 s), the container's start is not taken from it", Math.abs(shiftedMp4.duration - 2.5) < 0.05 && Math.abs(shiftedMp4.container_start - 1.4) < 0.05, shiftedMp4);
    const live = [(await piped("pipe-video.webm", [...pic, ...VP9])), (await piped("pipe-sound.webm", [...pic, ...sine(2.5), ...WEBM])), (await piped("pipe-audio.webm", [...sine(1), "-c:a", "libopus"]))];
    check("a webm written to a pipe records the length its packets show: the picture's, the longer sound's with the picture's apart, an audio-only file's",
      is(live[0].duration, 2) && live[0].video_duration === undefined && live[1].duration > 2.4 && is(live[1].video_duration, 2) && live[2].kind === "audio" && is(live[2].duration, 1), live.map((i) => [i.kind, i.duration, i.video_duration]));
  }
  // audio longer than video: srcDuration is the picture's length (the asset's video_duration), not the container's
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-pix_fmt", "yuv420p", join(m, "longaudio.mp4"));
  const la = new FrameSource({ path: join(m, "longaudio.mp4"), kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], srcDuration: 1, facts: (await api.probe(join(m, "longaudio.mp4"))) });
  await la.readAt(0.5);
  check("a video clip that runs past its picture holds the last frame while the sound goes on", (await code(la.readAt(2))) === "ok");
  // a fresh source (later render segment, preview) read past the picture's end of the same file holds the picture's last frame
  const la2 = new FrameSource({ path: join(m, "longaudio.mp4"), kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], srcDuration: 1, facts: (await api.probe(join(m, "longaudio.mp4"))) });
  const lh = await la2.readAt(2).catch(() => Buffer.alloc(0));
  check("a fresh read past the video's end of a file with longer audio holds the last frame", lh.length === 64 * 64 * 4 && lh.some((x) => x !== 0), lh.length);
  la2.close();
  la.close();
  {
    // a looped clip of a file with longer sound wraps at the picture's length, not the container's
    ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-pix_fmt", "yuv420p", join(m, "loop-al.mp4"));
    const LP = join(tmp, "loop-al");
    api.create(LP, { width: 64, height: 64, fps: 24 });
    await applyLatest(LP, [{ op: "add_clip", track: "main", src: join(m, "loop-al.mp4"), loop: true, duration: 12 }]);
    const at = async (t: number) => Buffer.from((await api.frameImage(LP, t, { scale: 1 })).data);
    const [f05, f29, f35, f95] = [await at(0.5), await at(2.9), await at(3.5), await at(9.5)];
    check("a looped video clip of a file with longer sound wraps at the picture's length (3.5 s and 9.5 s show the picture of 0.5 s), so no cycle holds a frozen frame", f35.equals(f05) && f95.equals(f05) && !f35.equals(f29), [f05.length, f29.length]);
  }
  {
    // a looping clip over a file with a keyframe at 1 s (every frame carries its number): a render shows the file's frames in order across three wraps, and the second worker's segment (it starts inside a pass) shows the same
    const W2 = 160, H2 = 120, numbered = `color=c=gray:s=${W2}x${H2}:r=25:d=2,format=yuv420p,geq=lum='if(lt(Y,${H2 >> 3}),255*bitand(floor(N/pow(2,floor(X/10))),1),128)':cb=128:cr=128`;
    ff("-f", "lavfi", "-i", numbered, "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-g", "25", "-x264-params", "keyint=25:min-keyint=25:scenecut=0", join(m, "loop-kf.mp4"));
    const LK = join(tmp, "loop-kf");
    api.create(LK, { width: W2, height: H2, fps: 25 });
    await applyLatest(LK, [{ op: "add_clip", track: "main", src: join(m, "loop-kf.mp4"), at: 0, in: 1.5, duration: 5.2, loop: true }]);
    const shown = async (workers: number) => {
      const out = join(tmp, `loop-kf-${workers}.mp4`);
      await api.render(LK, { out, workers, sheet: false });
      const raw = spawnSync("ffmpeg", ["-v", "error", "-i", out, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 28 }).stdout, fb = W2 * H2 * 4;
      return Array.from({ length: Math.floor(raw.length / fb) }, (_, k) => { let n = 0; for (let i = 0; i < 16; i++) if (raw[k * fb + (Math.floor(H2 / 16) * W2 + i * 10 + 5) * 4] > 128) n |= 1 << i; return n; });
    };
    const one = await shown(1), two = await shown(2), want = Array.from({ length: 130 }, (_, k) => (37 + k) % 50); // in 1.5 = frame 37.5: the older frame at the tie
    check("a render of a looping clip over a file with a keyframe inside shows the file's frames across three wraps, with one worker and with two", one.length === 130 && JSON.stringify(one) === JSON.stringify(want) && JSON.stringify(two) === JSON.stringify(one), { one, two });
  }
  {
    // a record without video_duration (written by hand) on a 2 s picture with 4 s of sound: the early end is decode_failed, and its hint names the action that works
    ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-pix_fmt", "yuv420p", join(m, "p2s4.mp4"));
    const H = join(tmp, "hint-early");
    api.create(H, { width: 64, height: 64, fps: 24 });
    await applyLatest(H, [{ op: "add_clip", track: "main", src: join(m, "p2s4.mp4"), duration: 4, id: "v" }]);
    const pj = JSON.parse(readFileSync(join(H, "project.json"), "utf8"));
    const aid = Object.keys(pj.assets)[0], had = pj.assets[aid].video_duration;
    delete pj.assets[aid].video_duration;
    writeFileSync(join(H, "project.json"), JSON.stringify(pj, null, 2));
    const early: any = await api.frameImage(H, 3, { scale: 1 }).catch((e: any) => e);
    check("a source that ends early names relink_asset with the same path, trim_clip's alternative, and not re-import", early.code === "decode_failed" && /relink_asset/.test(early.hint) && /same path/.test(early.hint) && !/re-import/.test(early.hint), { had, code: early.code, hint: early.hint });
    await applyLatest(H, [{ op: "relink_asset", id: aid, path: join(m, "p2s4.mp4") }]);
    const after: any = await api.frameImage(H, 3, { scale: 1 }).catch((e: any) => e);
    check("relink_asset with the same path records the picture's length, and the frame past it is then held", after?.data?.length > 100, after?.code ?? after?.message);
  }
  // N3/N4: the picture's last frame is decoded once per source, however often a jump past the end repeats, and nothing asks ffprobe
  {
    const bin = join(tmp, "shim-bin"), log = join(tmp, "shim.log");
    for (const tool of ["ffmpeg", "ffprobe"])
      fakeBin(bin, tool, `(await import("node:fs")).appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(tool)} + " " + process.argv.slice(2).join(" ") + "\\n");
${passThrough(realBin(tool))}`);
    const PATH1 = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${PATH1}`;
    const rs = new FrameSource({ path: join(m, "longaudio.mp4"), kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], srcDuration: 1, facts: (await api.probe(join(m, "longaudio.mp4"))) });
    const first = await rs.readAt(2.6).catch(() => Buffer.alloc(0));
    await rs.readAt(0.5);
    const again = await rs.readAt(2.6).catch(() => Buffer.alloc(0));
    process.env.PATH = PATH1;
    rs.close();
    const lines = readFileSync(log, "utf8").split("\n");
    check("a back-seek and a second jump past the end decodes the picture's last frame once and asks ffprobe nothing",
      lines.filter((l) => l.startsWith("ffprobe ")).length === 0 && lines.filter((l) => l.startsWith("ffmpeg ") && l.includes("-ss 0.666667 ")).length === 1 /* the tail: slot 22 of a 1 s picture at 24 fps, less the 0.25 s pre-roll */ && first.length === 64 * 64 * 4 && again.equals(first), lines);
  }
  b.close();
  const sk = new FrameSource({ path: join(m, "v.mp4"), kind: "video", srcW: W, srcH: H, rate: 24, fit: "fill", box: [W, H], facts: (await api.probe(join(m, "v.mp4"))) });
  await sk.readAt(0);
  const PATH0 = process.env.PATH;
  process.env.PATH = join(tmp, "no-such-bin"); // the re-seek cannot start ffmpeg
  const seek = await code(sk.readAt(2.5));
  process.env.PATH = PATH0;
  check("a decoder that fails to start on a re-seek is decode_failed, not a held frame", seek === "decode_failed", seek);
  sk.close();

  // A-26: a worker's EditError reaches the caller with its code and no stack trace
  const Q = join(tmp, "projq");
  api.create(Q, { width: W, height: H, fps: 24 });
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=3", "-pix_fmt", "yuv420p", join(m, "bad.mp4")); // no audio stream: only the decode can fail
  await applyLatest(Q, [{ op: "add_clip", track: "overlay", src: join(m, "bad.mp4"), at: 0, duration: 2 }]);
  writeFileSync(join(m, "bad.mp4"), "not media at all");
  const qp = openProject(Q), qtl = () => qp.absolutized(openProject(Q).load());
  const one = await expectError(() => renderVideo(qtl(), qp.root, join(Q, "renders", "w1.mp4"), { workers: 1 }));
  const two = await expectError(() => renderVideo(qtl(), qp.root, join(Q, "renders", "w2.mp4"), { workers: 2 }));
  check("one worker keeps the decode error code", one?.code === "decode_failed", one?.code);
  check("several workers keep the decode error code", two?.code === "decode_failed", two?.code);
  check("a worker error carries no stack frames", !!two && !/\n\s+at /.test(two.message), two?.message);

  // 1 vs several workers: a segment that starts inside the held region gives the same frames
  const H1 = join(tmp, "projh");
  api.create(H1, { width: W, height: H, fps: 24 });
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=1", "-pix_fmt", "yuv420p", join(m, "onesec.mp4"));
  await applyLatest(H1, [{ op: "add_clip", track: "overlay", src: join(m, "onesec.mp4"), at: 0, duration: 2 }]);
  const hp = openProject(H1), htl = () => hp.absolutized(openProject(H1).load());
  const h1 = await expectError(() => renderVideo(htl(), hp.root, join(H1, "renders", "h1.mp4"), { workers: 1 }));
  const h2 = await expectError(() => renderVideo(htl(), hp.root, join(H1, "renders", "h2.mp4"), { workers: 2 }));
  check("one and two workers both render a clip held past its source", h1 === null && h2 === null, { h1: h1?.message, h2: h2?.message });
  if (h1 === null && h2 === null) {
    const f1 = rgbaFrame(join(H1, "renders", "h1.mp4"), 1.5), f2 = rgbaFrame(join(H1, "renders", "h2.mp4"), 1.5);
    let d = 0; for (let i = 0; i < f1.length; i++) d += Math.abs(f1[i] - f2[i]);
    check("the held frame is the same for one and two workers", f1.length === f2.length && d / f1.length < 2, d / f1.length);
  }

  // A-26 on the compiled path: the binary starts a worker as `cli __segment <job>`; its EditError is one E line on stdout
  {
    const job = join(tmp, "seg-job.json");
    writeFileSync(job, JSON.stringify({ tl: qtl(), scale: 1, fontDirs: [], t0: 0, i0: 0, i1: 24, v: ["-c:v", "libx264", "-pix_fmt", "yuv420p"], out: join(tmp, "seg-out.mkv") }));
    const sg = spawnSync(process.execPath, ["--no-install", "--no-env-file", `--config=${join(import.meta.dir, "../scripts/bunfig.empty.toml")}`, CLI_TS, "__segment", job], { encoding: "utf8" });
    const eLine = sg.stdout.split("\n").find((l) => l.startsWith("E "));
    check("the __segment entry reports an EditError as an E line with its code", sg.status === 1 && JSON.parse(eLine?.slice(2) ?? "{}").code === "decode_failed", { s: sg.status, o: sg.stdout.slice(0, 200), e: sg.stderr.slice(0, 200) });
  }

  // A-39: bounds
  for (const workers of [0, 2.5, -1, Number.NaN]) {
    const e = await expectError(() => renderVideo(tl(), p.root, out("bw.mp4"), { workers, end: 0.5 }));
    check(`workers ${workers} is refused`, e?.code === "bad_value", e?.code);
  }
  for (const scale of [0, -1, 5]) check(`frame scale ${scale} is refused`, (await code(api.frameImage(P, 0, { scale }))) === "bad_value");
  check("a still render refuses scale 5", (await code(api.render(P, { out: join(tmp, "s5.png"), scale: 5 }))) === "bad_value");
  check("sheet count above the tile cap is refused", (await code(api.sheet(P, { count: 65, tileWidth: 32 }))) === "bad_value");
  check("sheet count 2.5 is refused", (await code(api.sheet(P, { count: 2.5, tileWidth: 32 }))) === "bad_value");
  check("sheet times below 0 are refused", (await code(api.sheet(P, { times: [0, -1], tileWidth: 32 }))) === "bad_value" && (await code(api.sheet(P, { times: "-0.5", tileWidth: 32 }))) === "bad_value");
  check("sheet times above the tile cap are refused", (await code(api.sheet(P, { times: Array.from({ length: 65 }, () => 0), tileWidth: 32 }))) === "bad_value");

  // A-52: a failed tile stops the other renderers; a throwing progress callback is the render's error; dead renders' parts are swept
  const R = await import("../src/render.ts");
  const orig = R.Renderer.prototype.frame;
  let calls = 0;
  R.Renderer.prototype.frame = async function (this: any, ...args: any[]) {
    if (++calls === 1) throw Object.assign(new Error("tile boom"), { code: "decode_failed" });
    await sleep(30);
    return (orig as any).apply(this, args);
  } as any;
  let sheetErr: any;
  try { await api.sheet(P, { times: [0, 0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4], tileWidth: 32 }); } catch (e) { sheetErr = e; }
  await sleep(400); // renderers that were not stopped would still be calling frame()
  R.Renderer.prototype.frame = orig;
  check("a failed tile reports its own error", sheetErr?.code === "decode_failed", sheetErr?.message);
  check("a failed tile stops the other renderers after their current tile", calls <= 4, calls);
  let progressCalls = 0;
  const pe = await expectError(() => renderVideo(tl(), p.root, out("pg.mp4"), { workers: 2, end: 1, progress: () => { progressCalls++; throw new Error("progress boom"); } }));
  check("a throwing progress callback fails the render with its own error", pe?.message === "progress boom", pe?.message);
  check("a progress callback that threw is not called again", progressCalls === 1, progressCalls);

  const dir = join(tmp, "sweep"); mkdirSync(dir);
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const stale = join(dir, `o.part-${dead}-${HOST_TAG}-0123456789ab.mp4`), liveP = join(dir, `o.part-${process.pid}-${HOST_TAG}-0123456789ab.mp4`);
  const otherName = join(dir, `x.part-${dead}-${HOST_TAG}-0123456789ab.mp4`), odd = join(dir, `o.part-${dead}-${HOST_TAG}-xyz.mp4`), target = join(tmp, "sweep-target.mp4"), link = join(dir, `o.part-${dead}-${HOST_TAG}-ba9876543210.mp4`);
  const otherHost = join(dir, `o.part-${dead}-${HOST_TAG === "00000000" ? "11111111" : "00000000"}-0123456789ab.mp4`), untagged = join(dir, `o.part-${dead}-0123456789ab.mp4`);
  for (const f of [stale, liveP, otherName, odd, target, otherHost, untagged]) writeFileSync(f, "x");
  symlinkSync(target, link);
  await renderVideo(tl(), p.root, join(dir, "o.mp4"), { workers: 1, end: 0.5 });
  check("a dead render's part file of this host beside the output is swept", !existsSync(stale));
  check("a part file of another host, and one with no host tag, stay although their pid is dead", existsSync(otherHost) && existsSync(untagged), readdirSync(dir));
  check("a live render's part file, another output's part file, an odd name, a link and its target stay",
    [liveP, otherName, odd, target].every((f) => existsSync(f)) && lstatSync(link).isSymbolicLink(), readdirSync(dir));

  { // the subtitle sidecar a killed mux left beside the output: its name is derived from what embedSubtitles really uses
    const sdir = join(tmp, "sweep-sub"), bin = join(tmp, "fakebin-sub"), rec = join(tmp, "mux-args.txt"), video = join(sdir, "s.mp4");
    mkdirSync(sdir);
    fakeBin(bin, "ffmpeg", `(await import("node:fs")).writeFileSync(${JSON.stringify(rec)}, process.argv.slice(2).join("\\n") + "\\n"); process.exit(1);`);
    const { embedSubtitles } = await import("../src/subtitles.ts"), pathNow = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${pathNow}`;
    try { await embedSubtitles(video, [{ start: 0, end: 1, text: "x", clip: "c" }]); } catch { /* the stand-in fails the mux */ } finally { process.env.PATH = pathNow; }
    const args = readFileSync(rec, "utf8").trim().split("\n"), sidecar = basename(args[args.lastIndexOf("-i") + 1]);
    const other = HOST_TAG === "00000000" ? "11111111" : "00000000";
    const gone = join(sdir, sidecar.replace(`part-${process.pid}-`, `part-${dead}-`));
    const keep = [gone.replace(`-${HOST_TAG}-`, `-${other}-`), gone.replace(`-${HOST_TAG}-`, "-")];
    for (const f of [gone, ...keep]) writeFileSync(f, "x");
    await renderVideo(tl(), p.root, video, { workers: 1, end: 0.5 });
    check("a dead mux's subtitle sidecar of this host beside the output is swept by the next render", gone !== keep[0] && !existsSync(gone), { sidecar, left: readdirSync(sdir) });
    check("a sidecar-shaped file of another host, and one with no host tag, stay", keep.every((f) => existsSync(f)), readdirSync(sdir));
  }

  const bw = workerFailure('E {"message":"m","code":"c","hint":"h"}', 0), bad = workerFailure("E not json", 3);
  check("a worker's E line keeps its message, code and hint", bw.message === "m" && bw.code === "c" && bw.hint === "h", bw);
  check("an unreadable E line is a render_failed error that names the line", bad.code === "render_failed" && bad.message.includes("E not json") && bad.message.includes("worker 3"), bad);
  // A-29 / N5: a render does not depend on the worker count. prores is intra-only, so equal pixels give equal decoded frames.
  const { createHash } = await import("node:crypto");
  const frameHashes = (f: string) => {
    const raw = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 29 }).stdout as Buffer;
    const size = W * H * 4;
    return Array.from({ length: Math.floor(raw.length / size) }, (_, i) => createHash("sha1").update(raw.subarray(i * size, (i + 1) * size)).digest("hex"));
  };
  const differ = (a: string[], b: string[]) => a.length !== b.length ? [-1] : a.flatMap((h, i) => (h === b[i] ? [] : [i]));
  const renderTwice = async (dir: string, workers: number[]) => {
    const pr = openProject(dir), full = () => pr.absolutized(openProject(dir).load()), hashes: string[][] = [];
    for (const [i, w] of workers.entries()) {
      const f = join(dir, "renders", `det${i}.mov`);
      const e = await expectError(() => renderVideo(full(), pr.root, f, { workers: w, codec: "prores" }));
      if (e) throw e;
      hashes.push(frameHashes(f));
    }
    return hashes;
  };
  // 30 fps sources on a 24 fps timeline: a clip crossing the segment boundary, and a crossfade across it (boundary 1.75 s, fade 1.5-2.0 s)
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=3", "-pix_fmt", "yuv420p", join(m, "a30.mp4"));
  ff("-f", "lavfi", "-i", "testsrc=size=64x64:rate=30:duration=3", "-pix_fmt", "yuv420p", join(m, "b30.mp4"));
  const D = join(tmp, "projd");
  api.create(D, { width: W, height: H, fps: 24 });
  await applyLatest(D, [
    { op: "add_clip", track: "main", src: join(m, "a30.mp4"), duration: 2 },
    { op: "add_clip", track: "main", src: join(m, "b30.mp4"), duration: 2, transition: { type: "crossfade", duration: 0.5 } },
  ]);
  const [d1, d1b, d2] = await renderTwice(D, [1, 1, 2]);
  check("a clip and a crossfade across the segment boundary render 84 frames", d1.length === 84 && d2.length === 84, [d1.length, d2.length]);
  check("two one-worker renders have identical frames", differ(d1, d1b).length === 0, differ(d1, d1b));
  check("one and two workers render identical frames across a segment boundary and a transition", differ(d1, d2).length === 0, differ(d1, d2));
  // N5: a 1 s 30 fps source held for 3 s; the second segment (from 1.5 s) starts inside the held region
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=1", "-pix_fmt", "yuv420p", join(m, "s30.mp4"));
  const G = join(tmp, "projg");
  api.create(G, { width: W, height: H, fps: 24 });
  await applyLatest(G, [{ op: "add_clip", track: "overlay", src: join(m, "s30.mp4"), at: 0, duration: 3 }]);
  const [g1, g2] = await renderTwice(G, [1, 2]);
  check("a held frame of a 30 fps source on a 24 fps timeline is the same for one and two workers", g1.length === 72 && differ(g1, g2).length === 0, [g1.length, g2.length, differ(g1, g2)]);


  // A-27: a layer that has ended keeps no canvas
  const C = join(tmp, "projc");
  api.create(C, { width: W, height: H, fps: 24 });
  await applyLatest(C, Array.from({ length: 6 }, (_, i) => ({ op: "add_clip", track: "overlay", src: join(m, "v.mp4"), at: i * 0.5, duration: 0.5, scale: 0.9 })));
  const cp = openProject(C);
  await api.frameImage(C, 0); // loads Skia
  const rend = new R.Renderer(structuredClone(cp.absolutized(openProject(C).load())), 1);
  let most = 0;
  for (let i = 0; i < 6; i++) { await rend.frame(i * 0.5 + 0.25); most = Math.max(most, (rend as any).layerCanvases.size); }
  await rend.frame(2.9);
  const during = (rend as any).layerCanvases.size;
  rend.close();
  check("finished layers release their canvases while rendering", during <= 2 && most <= 2, { during, most });
  check("closing the renderer releases every layer canvas", (rend as any).layerCanvases.size === 0);
}

console.log("colour: a source with no matrix tag is read as BT.709 when it is HD");
{
  const { FrameSource, MATTE_FACTS } = await import("../src/media.ts");
  // flat green, converted to YUV with the named matrix, then the tags are set or cleared: "none" writes no tag, "709" and "601" write the set that goes with that matrix
  const SET = { none: "colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown", "709": "colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv", "601": "colorspace=smpte170m:color_primaries=smpte170m:color_trc=smpte170m:range=tv", "2020": "colorspace=bt2020nc:color_primaries=bt2020:color_trc=bt709:range=tv", dci: "colorspace=bt709:color_primaries=bt709:color_trc=smpte428:range=tv", "2020none": "colorspace=unknown:color_primaries=bt2020:color_trc=bt709:range=tv" };
  const mk = (name: string, size: string, matrix: "bt709" | "bt601" | "bt2020", tags: keyof typeof SET, colour = "00ff00") => {
    const f = join(m, `${name}.mp4`);
    ff("-f", "lavfi", "-i", `color=c=0x${colour}:s=${size}:r=24:d=1,format=rgba`, "-vf", `scale=out_color_matrix=${matrix}:out_range=tv,setparams=${SET[tags]},format=yuv420p`, "-c:v", "libx264", f);
    return f;
  };
  const hd709 = mk("hd709-untagged", "1280x720", "bt709", "none"), sd601 = mk("sd601-untagged", "640x360", "bt601", "none");
  const hd709t = mk("hd709-tagged", "1280x720", "bt709", "709"), hd601t = mk("hd601-tagged", "1280x720", "bt601", "601"), hd601 = mk("hd601-untagged", "1280x720", "bt601", "none");
  const hd2020t = mk("hd2020-tagged", "1280x720", "bt2020", "2020"), hdDci = mk("hd-dci", "1280x720", "bt709", "dci");
  const tagsRecorded = await Promise.all([hd709, sd601, hd709t, hd601t, hd2020t, hdDci].map(async (f) => `${(await api.probe(f)).color_space} ${(await api.probe(f)).color_primaries}/${(await api.probe(f)).color_transfer}`));
  check("the probe records the stream's own matrix, primaries and transfer tags, and one fixed word for each it has not",
    tagsRecorded.join() === "unknown unknown/unknown,unknown unknown/unknown,bt709 bt709/bt709,smpte170m smpte170m/smpte170m,bt2020nc bt2020/bt709,bt709 bt709/smpte428", tagsRecorded);
  // a matrix the FFmpeg scaler cannot convert to RGB is refused when the file is probed: the tag is written into the stream directly, since the encoder cannot make a picture with it
  const refusedTag = join(m, "matrix-bt2020c.mp4");
  ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=64x64:r=24:d=1,format=yuv420p", "-c:v", "libx264", "-bsf:v", "h264_metadata=matrix_coefficients=10", refusedTag);
  const refusedProbe = (await (async () => { try { (await api.probe(refusedTag)); return "accepted"; } catch (e: any) { return `${e.code}: ${e.message}`; } })());
  check("a file whose matrix tag the pipeline cannot convert (bt2020c) is refused when probed, naming the matrix", /^bad_media: .*bt2020c/.test(refusedProbe), refusedProbe);
  // a render names a source whose colours are not converted in its warnings (the export is tagged BT.709); a BT.709 source, and a BT.2020 one that is converted, add nothing
  const warnsOf = async (name: string, src: string) => {
    const D = join(tmp, `warn-${name}`);
    api.create(D, { width: W, height: H, fps: 10 });
    await applyLatest(D, [{ op: "import_media", path: src, id: name }, { op: "add_clip", track: "main", asset: name, duration: 0.5 }]);
    const dp = openProject(D);
    return [((await renderVideo(dp.absolutized(dp.load()), dp.root, join(D, "renders", "o.mp4"), { workers: 1 })) as any).warnings as string[],
      ((await api.render(D, { out: join(D, "renders", "o.png"), sheet: false })) as any).warnings as string[] | undefined ?? []];
  };
  const [[warn709, still709], [warnDci, stillDci], [warn2020, still2020]] = [await warnsOf("ctl", hd709t), await warnsOf("dci", hdDci), await warnsOf("wide", hd2020t)];
  check("a render of a source with an unconverted transfer warns once, naming the asset; the BT.709 control and a converted BT.2020 source get no such warning",
    warnDci.length === warn709.length + 1 && warnDci.filter((w) => w.includes("'dci'")).length === 1 && !warn709.some((w) => w.includes("'ctl'")) && !warn2020.some((w) => w.includes("'wide'")), { warn709, warnDci, warn2020 });
  check("so does a still render of it (.png), and the control's and the converted source's stills get none",
    stillDci.filter((w) => w.includes("'dci'")).length === 1 && still709.length === 0 && still2020.length === 0, { still709, stillDci, still2020 });
  const centre = async (f: string, facts: Record<string, unknown> = {}) => {
    const info = (await api.probe(f)), src = new FrameSource({ path: f, kind: "video", srcW: info.width, srcH: info.height, rate: 24, fit: "fill", box: [64, 64], facts: { ...info, ...facts } as any });
    try { const b = await src.readAt(0), o = (32 * 64 + 32) * 4; return [b[o], b[o + 1], b[o + 2]]; } finally { src.close(); }
  };
  const green = (c: number[]) => c[1] >= 250 && c[0] <= 6 && c[2] <= 6;
  const sd709 = mk("sd709-untagged", "640x360", "bt709", "none");
  const got = { hd709: await centre(hd709), sd601: await centre(sd601), hd709t: await centre(hd709t), hd601t: await centre(hd601t), hd601: await centre(hd601), hd601set: await centre(hd601, { color_space: "smpte170m" }),
    hd709set: await centre(hd709, { color_space: "bt709" }), sd709: await centre(sd709), sd709set: await centre(sd709, { color_space: "bt709" }), tagSame: await centre(hd709t, { color_space: "bt709" }) };
  check("an untagged HD source made with the BT.709 matrix renders green (read as BT.601 it gave R 20, B 9)", green(got.hd709), got.hd709);
  check("an untagged SD source made with the BT.601 matrix still renders green", green(got.sd601), got.sd601);
  check("a source tagged BT.709 renders green, and an HD source tagged BT.601 keeps its own tag (the rule never overrides a tag)", green(got.hd709t) && green(got.hd601t), { t709: got.hd709t, t601: got.hd601t });
  check("an untagged HD source made with BT.601 is read as BT.709 (G 216), and the asset naming smpte170m reads it as BT.601 (green)", got.hd601[1] > 205 && got.hd601[1] < 225 && green(got.hd601set), { rule: got.hd601, byHand: got.hd601set });
  check("the asset naming bt709 reads an untagged HD file and an untagged SD file as BT.709 (green); the SD file with no name is still read as BT.601 (R 20, B 9)",
    green(got.hd709set) && green(got.sd709set) && got.sd709[0] >= 12 && got.sd709[2] >= 5, { hd: got.hd709set, sd: got.sd709set, sdUnnamed: got.sd709 });
  check("the asset naming the tag a file already has changes nothing", green(got.tagSame), got.tagSame);
  // every matrix name an asset accepts is one a frame can be read with
  const { COLOR_SPACES } = await import("../src/model.ts"), tiny = mk("tiny709", "64x64", "bt709", "709");
  const unreadable: string[] = [];
  for (const name of COLOR_SPACES) await centre(tiny, { color_space: name }).catch((e) => unreadable.push(`${name}: ${String(e?.message ?? e).slice(0, 80)}`));
  check("every matrix name in the accepted list decodes a frame", unreadable.length === 0, unreadable);
  // an untagged matrix with BT.2020 primaries and an SDR curve is read as bt2020nc: a mid-saturation picture comes back the same as with the matrix tagged (read as BT.709 it was 8 off in one channel)
  const [wideTagged, wideUntagged] = [mk("wide-mid-tagged", "1280x720", "bt2020", "2020", "c03030"), mk("wide-mid-untagged", "1280x720", "bt2020", "2020none", "c03030")];
  const [pxTagged, pxUntagged] = [await centre(wideTagged), await centre(wideUntagged)];
  check("an untagged matrix with BT.2020 primaries and an SDR curve is read as bt2020nc (within 3 per channel of the same picture tagged bt2020nc)", (await api.probe(wideUntagged)).color_space === "unknown" && pxTagged.every((v, i) => Math.abs(v - pxUntagged[i]) <= 3), { untaggedMatrix: (await api.probe(wideUntagged)).color_space, pxTagged, pxUntagged });
  // which matrix a picture is read with, from the decode chain (pixelKey), so no decode runs: the asset's own name; else BT.709 for HD (a short side from 720 or a long side from 1280); else none
  const read = (w: number, h: number, color_space = "unknown", extra: object = {}) =>
    /setparams=colorspace=([a-z0-9-]+)/.exec(new FrameSource({ path: hd709, kind: "video", srcW: w, srcH: h, rate: 24, fit: "fill", box: [64, 64], facts: { ...VIDEO_FACTS, color_space } as any, ...extra }).pixelKey)?.[1];
  const sizes: [number, number, string | undefined][] = [[1279, 719, undefined], [1280, 719, "bt709"], [1279, 720, "bt709"], [719, 1279, undefined], [719, 1280, "bt709"], [720, 1279, "bt709"], [480, 854, undefined], [720, 1280, "bt709"],
    [640, 360, undefined], [1920, 1080, "bt709"], [1280, 544, "bt709"]];
  const wrong = sizes.filter(([w, h, want]) => read(w, h) !== want);
  check("an unnamed picture is read as BT.709 when it is HD: a short side of 720 or more, or a long side of 1280 or more, in either orientation", wrong.length === 0, wrong);
  check("a name on the asset is the matrix at any size ('reserved' counts as no name); an image is never read by it",
    read(1920, 1080, "bt470bg") === "bt470bg" && read(640, 360, "bt709") === "bt709" && read(1920, 1080, "reserved") === "bt709" && read(640, 360, "reserved") === undefined
    && read(1920, 1080, "unknown", { kind: "image" }) === undefined && read(1920, 1080, "bt709", { kind: "image" }) === undefined);
  check("a background-removal matte is read as its writer made it (BT.601), at any size",
    /setparams=colorspace=smpte170m/.test(new FrameSource({ path: hd709, kind: "video", srcW: 1920, srcH: 1080, rate: 24, fit: "fill", box: [64, 64], facts: MATTE_FACTS }).pixelKey));
  const refusal = (color_space: string) => { try { new FrameSource({ path: hd709, kind: "video", srcW: 64, srcH: 64, rate: 24, fit: "fill", box: [64, 64], facts: { ...VIDEO_FACTS, color_space } as any }); return "built"; } catch (e: any) { return e.code; } };
  check("a name outside the list never reaches the decode chain: the source is refused", ["bt.709", "709", "", "bt709,format=gray", "BT709"].every((n) => refusal(n) === "bad_media"), ["bt.709", "709", "", "bt709,format=gray", "BT709"].map(refusal));
  // RGB and palette pictures bypass YUV matrix tagging even at HD sizes.
  const gifHd = join(m, "hd.gif");
  ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=1280x720:r=5:d=0.4,format=rgb24", "-frames:v", "2", gifHd);
  const gifInfo = (await api.probe(gifHd)), gifPx = await centre(gifHd).catch((e) => String(e?.message ?? e).slice(0, 200));
  check("an HD gif (probe: kind video, color_space recorded as given) decodes through FrameSource to the colour drawn", gifInfo.kind === "video" && Array.isArray(gifPx) && green(gifPx), { kind: gifInfo.kind, color_space: gifInfo.color_space, gifPx });
  const rgbHd = join(m, "hd-rgb.nut");
  ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=1280x720:r=5:d=0.4,format=rgb24", "-c:v", "rawvideo", "-pix_fmt", "rgb24", rgbHd);
  const rgbInfo = await api.probe(rgbHd), rgbPx = await centre(rgbHd), namedRgbPx = await centre(rgbHd, { color_space: "bt709" });
  check("an HD RGB source records its pixel format and preserves green with or without a matrix name", rgbInfo.pix_fmt === "rgb24" && green(rgbPx) && green(namedRgbPx), { rgbInfo, rgbPx, namedRgbPx });
  const multi = join(m, "rgb-first-yuv-default.mov");
  ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=1280x720:r=5:d=0.4,format=rgb24", "-f", "lavfi", "-i", "color=c=red:s=1280x720:r=5:d=0.4", "-map", "0:v", "-map", "1:v", "-c:v:0", "png", "-c:v:1", "libx264", "-pix_fmt:v:1", "yuv420p", "-disposition:v:0", "0", "-disposition:v:1", "default", multi);
  const multiStreams = probeJson(multi).streams.filter((s) => s.codec_type === "video"), multiInfo = await api.probe(multi), multiPx = await centre(multi);
  check("two-stream fixture has RGB first and a different default HD YUV stream", multiStreams.length === 2 && multiStreams[0].pix_fmt === "rgb24" && !multiStreams[0].disposition.default && multiStreams[1].pix_fmt === "yuv420p" && multiStreams[1].disposition.default === 1 && !multiStreams[1].color_space, multiStreams.map((s) => ({ pix_fmt: s.pix_fmt, default: s.disposition.default, color_space: s.color_space })));
  check("FrameSource decodes the first non-cover-art video stream whose metadata probe records, not the default stream", multiInfo.pix_fmt === "rgb24" && multiInfo.width === multiStreams[0].width && multiInfo.height === multiStreams[0].height && multiInfo.color_space === multiStreams[0].color_space && green(multiPx), { multiInfo, multiPx });
  const matrixOf = (pix_fmt: string, color_space = "unknown") => /setparams=colorspace=/.test(new FrameSource({ path: rgbHd, kind: "video", srcW: 1280, srcH: 720, rate: 24, fit: "fill", box: [64, 64], facts: { ...VIDEO_FACTS, pix_fmt, color_space } }).pixelKey);
  check("non-YUV formats never acquire a YUV matrix, named or inferred", ["rgb24", "rgba", "pal8", "gbrp", "gray", "xyz12le"].every((fmt) => !matrixOf(fmt) && !matrixOf(fmt, "bt709")));
  check("planar and packed YUV formats retain matrix selection", ["yuv420p", "yuva444p10le", "nv12", "p010le", "yuyv422", "ayuv64le"].every((fmt) => matrixOf(fmt)));

  // PQ, HLG and BT.2020 with an SDR curve are converted to BT.709 before anything else: flat patches of known colour are authored into each
  // (SDR RGB -> linear light -> BT.2020 primaries -> the curve, from the published formulas; 8-bit signal in a 10-bit 4:4:4 ProRes file).
  // BT.2020 with an SDR curve comes back as the colour it was made from. PQ and HLG come back as BT.2100's HLG display mapping for a 203-nit SDR display
  // gives them, computed here from the published formulas, not from the code under test: HLG's display-adaptive OOTF (system gamma 1.2 + 0.42 log10(203/1000))
  // on the luminance, PQ rolled into 1000 nit by the BT.2390 EETF (nothing below 600 nit moves) and then mapped as 1000-nit HLG; then BT.709 primaries and gamma 2.4.
  const PATCHES = [[0xc0, 0x30, 0x30], [0x30, 0xa0, 0x60], [0x30, 0x50, 0xe0], [0x80, 0x80, 0x80], [0xff, 0xff, 0xff], [0x20, 0x20, 0x20]];
  const TO2020 = [[0.627404, 0.329283, 0.043313], [0.069097, 0.919540, 0.011362], [0.016391, 0.088013, 0.895595]]; // linear BT.709 to BT.2020 (BT.2087)
  const TO709 = [[1.660491, -0.587641, -0.07285], [-0.12455, 1.1329, -0.008349], [-0.018151, -0.100579, 1.11873]];
  const mul = (m: number[][], v: number[]) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]), Y2020 = [0.2627, 0.678, 0.0593];
  const pqInv = (nit: number) => { const y = (nit / 10000) ** 0.1593017578125; return ((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y)) ** 78.84375; };
  const hlgOetf = (e: number) => (e <= 1 / 12 ? Math.sqrt(3 * e) : 0.17883277 * Math.log(12 * e - 0.28466892) + 0.55991073);
  const TRC = { pq: "smpte2084", hlg: "arib-std-b67", sdr: "bt709" };
  /** the signal of linear BT.2020 light, where 1 is WHITE nit (an HLG camera puts 1000 nit at its peak: BT.2100's 1000-nit OOTF, inverted) */
  const encode = (kind: keyof typeof TRC, lin: number[], white = 203) => {
    if (kind === "sdr") return lin.map((v) => v ** (1 / 2.4));
    const nit = lin.map((v) => v * white);
    if (kind === "pq") return nit.map(pqInv);
    const k = 1000 * (Math.max(mul([Y2020], nit)[0], 1e-9) / 1000) ** (0.2 / 1.2);
    return nit.map((n) => hlgOetf(n / k));
  };
  const signal = (kind: keyof typeof TRC, rgb: number[]) => encode(kind, mul(TO2020, rgb.map((v) => (v / 255) ** 2.4)));
  /** what a 203-nit SDR display shows for linear BT.2020 light of WHITE nit at 1 (both PQ and HLG land on HLG at 1000 nit, so one formula serves) */
  const gamma = 1.2 + 0.42 * Math.log10(203 / 1000);
  const shown = (lin: number[], white = 203) => {
    const nit = lin.map((v) => v * white), y = mul([Y2020], nit)[0] / 1000;
    return mul(TO709, nit.map((v) => (v / 1000) * y ** ((gamma - 1.2) / 1.2))).map((v) => Math.round(Math.min(Math.max(v, 0), 1) ** (1 / 2.4) * 255));
  };
  const expected = (kind: keyof typeof TRC) => PATCHES.map((p) => (kind === "sdr" ? p : shown(mul(TO2020, p.map((v) => (v / 255) ** 2.4))))) as number[][];
  const author = (name: string, colours: number[][]) => {
    const f = join(m, name + ".mov"), box = colours.map((s, i) => `drawbox=x=${i * 16}:y=0:w=16:h=32:c=0x${s.map((v) => Math.round(Math.min(Math.max(v, 0), 1) * 255).toString(16).padStart(2, "0")).join("")}:t=fill`).join(",");
    return (trc: string) => { ff("-f", "lavfi", "-i", `color=c=black:s=${colours.length * 16}x32:r=24:d=1,format=gbrp,${box}`, "-vf", `scale=out_color_matrix=bt2020:out_range=tv,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=${trc}:range=tv,format=yuv444p10le`, "-c:v", "prores_ks", "-profile:v", "4", f); return f; };
  };
  const authored = (kind: keyof typeof TRC) => author(`patches-${kind}`, PATCHES.map((p) => signal(kind, p)))(TRC[kind]);
  const bandsOf = async (f: string, facts: Record<string, unknown> = {}) => {
    const info = await api.probe(f), w = info.width, n = w / 16;
    const src = new FrameSource({ path: f, kind: "video", srcW: w, srcH: 32, rate: 24, fit: "fill", box: [w, 32], facts: { ...info, ...facts } as any });
    try { const b = await src.readAt(0); return Array.from({ length: n }, (_, i) => [0, 1, 2].map((c) => b[(16 * w + i * 16 + 8) * 4 + c])); } finally { src.close(); }
  };
  const off = (got: number[][], want: number[][]) => Math.max(...got.flatMap((p, i) => p.map((v, c) => Math.abs(v - want[i][c]))));
  const files = { pq: authored("pq"), hlg: authored("hlg"), sdr: authored("sdr") };
  check("the probe records PQ, HLG and BT.2020 primaries as the file tags them", `${(await api.probe(files.pq)).color_primaries}/${(await api.probe(files.pq)).color_transfer}` === "bt2020/smpte2084"
    && `${(await api.probe(files.hlg)).color_primaries}/${(await api.probe(files.hlg)).color_transfer}` === "bt2020/arib-std-b67" && `${(await api.probe(files.sdr)).color_primaries}/${(await api.probe(files.sdr)).color_transfer}` === "bt2020/bt709");
  for (const [kind, what] of [["pq", "PQ"], ["hlg", "HLG"], ["sdr", "BT.2020 with an SDR curve"]] as const) {
    const want = expected(kind), got = await bandsOf(files[kind]), raw = await bandsOf(files[kind], { color_primaries: "unknown", color_transfer: "unknown" });
    check(`a ${what} source is read as ${kind === "sdr" ? "the BT.709 colours it was made from" : "BT.2100's 203-nit display mapping of its colours"} (within 6 per channel); with its tags unknown it is not (the same file, off by tens)`,
      off(got, want) <= 6 && off(raw, want) > 20, { got, want, off: off(got, want), unconverted: off(raw, want) });
  }
  // a still that carries the same tags (a PNG with cICP, as an AVIF or HEIC carries them) is converted the same way, and warned about the same way
  {
    const still = join(m, "patches-pq.png"), dci = join(m, "dci-still.png");
    ff("-i", files.pq, "-frames:v", "1", "-vf", "scale=in_color_matrix=bt2020:in_range=tv:out_range=pc,format=rgb48be,setparams=colorspace=gbr:color_primaries=bt2020:color_trc=smpte2084:range=pc", still);
    ff("-f", "lavfi", "-i", "color=c=0x30a060:s=32x32:d=1", "-frames:v", "1", "-vf", "setparams=colorspace=gbr:color_primaries=bt709:color_trc=smpte428:range=pc,format=rgb24", dci);
    const info = await api.probe(still), w = info.width, n = w / 16;
    const src = new FrameSource({ path: still, kind: "image", srcW: w, srcH: 32, rate: 24, fit: "fill", box: [w, 32], facts: info as any });
    let got: number[][];
    try { const b = await src.readAt(0); got = Array.from({ length: n }, (_, i) => [0, 1, 2].map((c) => b[(16 * w + i * 16 + 8) * 4 + c])); } finally { src.close(); }
    const video = await bandsOf(files.pq);
    check("a PQ still is probed with its tags and drawn as the PQ video of the same signal is (within 3 per channel), BT.2100's display mapping (within 6)",
      info.kind === "image" && info.color_transfer === "smpte2084" && info.color_primaries === "bt2020" && off(got, video) <= 3 && off(got, expected("pq")) <= 6, { tags: [info.color_primaries, info.color_transfer], got, video, want: expected("pq") });
    const S = join(tmp, "still-colour");
    api.create(S, { width: 64, height: 64, fps: 24 });
    await applyLatest(S, [{ op: "add_clip", track: "main", src: still, duration: 1 }, { op: "add_clip", track: "main", src: dci, duration: 1 }]);
    const issues = ((await api.validate(S)) as any).issues.filter((i: any) => i.level === "warning" && /\$\.assets\.[^.]+\.colou?r_/.test(i.path)).map((i: any) => i.path);
    check("a still with a transfer AgentCut does not convert (smpte428) is warned about on its color_transfer, as a video is; the PQ still is not", issues.length === 1 && /color_transfer$/.test(issues[0]), issues);
  }
  // highlights: a white and a saturated orange at 203, 300, 500, 1000 nit (and PQ beyond, to 4000): each step is brighter than the one below it and
  // none clips to a plateau below white (an orange brighter than white is scaled down whole, so its red reaches 255 and holds there); the orange keeps
  // its hue (its green and blue stay the same fraction of its red, in linear light) all the way up
  const LADDER = { hlg: [203, 300, 500, 1000], pq: [203, 300, 500, 1000, 2000, 4000] }, ORANGE = [1, 0.5, 0.2];
  for (const kind of ["hlg", "pq"] as const) {
    const steps = LADDER[kind], lights = [...steps.map((n) => [mul(TO2020, [1, 1, 1]), n] as const), ...steps.map((n) => [mul(TO2020, ORANGE), n] as const)];
    const f = author(`ladder-${kind}`, lights.map(([lin, n]) => encode(kind, lin, n)))(TRC[kind]), got = await bandsOf(f);
    const white = got.slice(0, steps.length).map((p) => p[1]), orange = got.slice(steps.length), ratios = orange.map((p) => [p[1] / p[0], p[2] / p[0]].map((r) => +((r ** 2.4).toFixed(3))));
    const rising = white.every((v, i) => i === 0 || v > white[i - 1]) && orange.every((p, i) => i === 0 || p[0] > orange[i - 1][0] || orange[i - 1][0] === 255);
    const hue = ratios.every(([g, b]) => Math.abs(g - ORANGE[1]) <= 0.06 && Math.abs(b - ORANGE[2]) <= 0.04);
    check(`  ${kind.toUpperCase()} highlights from 203 to ${steps.at(-1)} nit rise step by step with no plateau below white, and a saturated orange keeps its hue`,
      rising && white.at(-2)! < 255 && hue, { white, orange, ratios });
  }
  const keyOf = (color_space: string, color_primaries: string, color_transfer: string) =>
    new FrameSource({ path: hd709, kind: "video", srcW: 1920, srcH: 1080, rate: 24, fit: "fill", box: [64, 64], facts: { ...VIDEO_FACTS, color_space, color_primaries, color_transfer } as any }).pixelKey;
  const keys = [keyOf("bt2020nc", "bt2020", "smpte2084"), keyOf("bt2020nc", "bt2020", "arib-std-b67"), keyOf("bt2020nc", "bt2020", "bt709"), keyOf("bt2020nc", "bt709", "smpte2084"), keyOf("bt2020nc", "unknown", "unknown")];
  check("the pixel key follows the conversion: PQ, HLG, BT.2020 with an SDR curve and PQ on BT.709 primaries differ from each other and from an unconverted source; PQ and HLG with no primaries tag are read as BT.2020; an SDR BT.709 source and an untagged one share a key",
    new Set(keys).size === 5 && keyOf("bt2020nc", "unknown", "smpte2084") === keys[0] && keyOf("bt2020nc", "unknown", "arib-std-b67") === keys[1] && keyOf("bt709", "bt709", "bt709") === keyOf("bt709", "unknown", "unknown"), keys.map((k) => k.length));
  // PQ and HLG convert through a LUT generated into the user cache (never the project), named by the sha256 of its text: the pixel key names that file, so a
  // changed curve is another key; a file there whose bytes do not hash to its name (damaged, or put there by anything else) is written again before it is read
  const { lutFile, lutSha, lutText, conversionStamp } = await import("../src/hdr-lut.ts");
  const hlgLut = lutFile("hlg+2020"), luts = join(tmp, "cache", "luts");
  check("  a PQ or HLG conversion reads its LUT from the user cache's luts folder, named by its sha256, and the pixel key names it; BT.2020 SDR reads none",
    hlgLut === join(luts, `${lutSha("hlg+2020")}.cube`) && readFileSync(hlgLut, "utf8") === lutText("hlg+2020") && keys[1].includes(lutSha("hlg+2020")!) && keys[0].includes(lutSha("pq+2020")!)
    && !keys[2].includes("lut3d") && readdirSync(luts).every((n) => /^[0-9a-f]{64}\.cube$/.test(n)), { hlgLut, files: readdirSync(luts) });
  writeFileSync(hlgLut, "LUT_3D_SIZE 2\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n");
  const { lutFile: freshLutFile } = await import(`../src/hdr-lut.ts?fresh=${Date.now()}`); // a new process: nothing remembered about the file
  check("  a LUT file whose bytes do not hash to its name is written again before it is read", freshLutFile("hlg+2020") === hlgLut && readFileSync(hlgLut, "utf8") === lutText("hlg+2020"));
  // the same process: the file it already trusted is replaced by one that is valid-looking but another curve (black), the same size or not: it is checked again before it is read
  const black = lutText("hlg+2020").replace(/^[-0-9.e]+ [-0-9.e]+ [-0-9.e]+$/gm, "0 0 0");
  writeFileSync(hlgLut, black);
  check("  a LUT file replaced during this process by a valid-looking black one is written again before the next read (a stat per use, bytes read only after a change)", lutFile("hlg+2020") === hlgLut && readFileSync(hlgLut, "utf8") === lutText("hlg+2020"));
  const t0 = performance.now(); for (let i = 0; i < 2000; i++) lutFile("hlg+2020");
  check("  and an unchanged file costs a stat, not a hash: 2000 uses in " + (performance.now() - t0).toFixed(0) + " ms", performance.now() - t0 < 500);
  const stamp = (t: string, still: object = {}) => conversionStamp({ a: { kind: "video", color_primaries: "bt2020", color_transfer: t }, b: { kind: "image", ...still } });
  check("  the HDR LUTs a timeline's assets convert through are named for the cache names that hold converted pixels (a Play, a darkness memo); SDR and untagged images name none, a PQ-tagged still names its LUT",
    stamp("arib-std-b67").includes(lutSha("hlg+2020")!.slice(0, 16)) && stamp("smpte2084").includes(lutSha("pq+2020")!.slice(0, 16)) && stamp("bt709") === "" && stamp("unknown") === ""
    && stamp("bt709", { color_primaries: "bt2020", color_transfer: "smpte2084" }) === `pq+2020:${lutSha("pq+2020")!.slice(0, 16)}`);
}

console.log("an interactive read (quick Play, a drag) converts HDR and grades after the resize where that is safe, and only then");
{
  const { FrameSource, MATTE_FACTS } = await import("../src/media.ts");
  // a 1280x720 frame of smooth colour ramps (a fixed seed: unseeded, the ramps differ per run) and a skin tone patch, graded with a look that is a per-pixel colour map
  const ramp = join(m, "ramp720.mp4");
  ff("-f", "lavfi", "-i", "gradients=s=1280x720:r=24:d=1:c0=0x203040:c1=0xe0b090:c2=0x30a060:c3=0xc04030:n=4:seed=1,drawbox=x=520:y=280:w=240:h=160:c=0xd9a184:t=fill", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12", ramp);
  const facts = await api.probe(ramp), teal = { look: "teal_orange" };
  const src = (o: Record<string, unknown>) => new FrameSource({ path: ramp, kind: "video", srcW: 1280, srcH: 720, srcFps: 24, rate: 24, fit: "fill", box: [320, 180], facts, ...o } as any);
  const chain = (o: Record<string, unknown>) => (JSON.parse(src(o).pixelKey)[0] as string[]).join(",");
  const exact = chain({ color: teal }), quick = chain({ color: teal, interactive: true });
  check("an interactive read of a graded SDR video made smaller grades after the resize, kept YUV 4:4:4; the exact read grades first",
    /colorbalance.*scale=320:180/.test(exact) && /scale=320:180:flags=bicubic,format=yuv444p,colorbalance=/.test(quick) && exact !== quick, { exact, quick });
  const same = (label: string, o: Record<string, unknown>) => [label, chain(o) === chain({ ...o, interactive: true })] as const;
  const kept = [
    same("no grade", {}), same("a clip filter (blur)", { color: teal, filters: [{ type: "blur", radius: 4 }] }), same("a LUT", { color: teal, filters: [{ type: "lut", path: join(m, "x.cube") }] }),
    same("alpha", { color: teal, alpha: true }), same("a background-removal matte", { color: teal, facts: MATTE_FACTS }),
    same("a resize that does not make it smaller", { color: teal, box: [1280, 720] }), same("an image", { color: teal, kind: "image" }),
  ].filter(([, ok]) => !ok).map(([l]) => l);
  check("  and nothing else is read differently for an interactive caller: no grade, a clip filter, a LUT, alpha, a matte, no shrink, an image", kept.length === 0, kept);
  // HDR: the same file read as HLG. Its conversion is a per-pixel colour map too, so a picture made smaller converts after the resize; the scaler goes straight to the
  // conversion's 16-bit RGB, so the chroma is not halved first. The exact read converts first, and so does an interactive one with a clip filter, alpha or no shrink
  const hlg = { ...facts, color_space: "bt2020nc", color_primaries: "bt2020", color_transfer: "arib-std-b67" };
  const hdrExact = chain({ facts: hlg }), hdrQuick = chain({ facts: hlg, interactive: true }), hdrGraded = chain({ facts: hlg, color: teal, interactive: true });
  check("  an interactive read of an HDR video made smaller converts after the resize (and grades after that); the exact read converts first",
    /lut3d=.*scale=320:180/.test(hdrExact) && /scale=320:180:flags=bicubic,format=gbrp16le,lut3d=/.test(hdrQuick) && /scale=320:180:flags=bicubic,format=gbrp16le,lut3d=[^,]*,colorbalance=/.test(hdrGraded)
    && [{ filters: [{ type: "blur", radius: 4 }] }, { alpha: true }, { box: [1280, 720] }].every((o) => chain({ facts: hlg, ...o }) === chain({ facts: hlg, ...o, interactive: true })), { hdrExact, hdrQuick, hdrGraded });
  const pixels = async (o: Record<string, unknown>) => { const s = src(o); try { return await s.readAt(0.5); } finally { s.close(); } };
  const [a, b] = [await pixels({ color: teal }), await pixels({ color: teal, interactive: true })];
  // the patch is 130..190 x 70..110 at this size: its edge (4 px either side) is where a resize before or after the grade differs most
  let smooth = 0, edge = 0, sum = 0, n = 0;
  for (let y = 0; y < 180; y++) for (let x = 0; x < 320; x++) for (let c = 0; c < 3; c++) {
    const i = (y * 320 + x) * 4 + c, d = Math.abs(a[i] - b[i]), nearEdge = x >= 126 && x <= 194 && y >= 66 && y <= 114 && !(x >= 134 && x <= 186 && y >= 74 && y <= 106);
    if (nearEdge) edge = Math.max(edge, d); else smooth = Math.max(smooth, d);
    sum += d; n++;
  }
  check("  its pixels are within 8 of 255 of the exact read's on the ramps and inside the skin tone, within 24 at the patch's hard edge, mean under 1",
    a.length === b.length && a.length === 320 * 180 * 4 && smooth <= 8 && edge <= 24 && sum / n < 1, { smooth, edge, mean: sum / n });
  const [ha, hb] = [await pixels({ facts: hlg, color: teal }), await pixels({ facts: hlg, color: teal, interactive: true })];
  let hSmooth = 0, hEdge = 0, hSum = 0;
  for (let y = 0; y < 180; y++) for (let x = 0; x < 320; x++) for (let c = 0; c < 3; c++) {
    const i = (y * 320 + x) * 4 + c, d = Math.abs(ha[i] - hb[i]), nearEdge = x >= 126 && x <= 194 && y >= 66 && y <= 114 && !(x >= 134 && x <= 186 && y >= 74 && y <= 106);
    if (nearEdge) hEdge = Math.max(hEdge, d); else hSmooth = Math.max(hSmooth, d);
    hSum += d;
  }
  check("  and an HDR one converted after the resize is within 8 of 255 of the exact read on the ramps and the skin tone, within 24 at the hard edge, mean under 1",
    ha.length === hb.length && hSmooth <= 8 && hEdge <= 24 && hSum / n < 1, { smooth: hSmooth, edge: hEdge, mean: hSum / n });
}

console.log("an interactive read of a large source reads its proxy once it is built, and shows the same source frame at every slot");
{
  const { FrameSource, MATTE_FACTS } = await import("../src/media.ts");
  const { proxyBuilding, stopProxyBuild, PROXY_MAX_SECONDS } = await import("../src/proxy.ts");
  const proxies = join(tmp, "cache", "proxies"), list = () => (existsSync(proxies) ? readdirSync(proxies).sort() : []);
  // every frame a flat grey of its own (frame n: luma 20 + 6n): the slot's level names the source frame it shows. Made small and scaled up: a large source is what is proxied
  const big = (name: string, extra: string[] = [], vf = "") => {
    const f = join(m, name);
    ff("-f", "lavfi", "-i", "nullsrc=s=64x36:r=30:d=1.2", "-vf", `geq=lum='20+6*N':cb=128:cr=128,scale=2560:1440${vf}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "30", "-crf", "18", ...extra, f);
    return f;
  };
  const files = { cfr: big("big-cfr.mp4"), offset: big("big-offset.mp4", ["-output_ts_offset", "1.3"]), vfr: big("big-vfr.mkv", ["-fps_mode", "vfr"], ",setpts='N/30/TB+if(gte(N\\,10)\\,0.05\\,0)/TB'") };
  const rot = join(m, "big-rot.mp4");
  ff("-display_rotation", "90", "-i", files.cfr, "-c", "copy", rot);
  const src = async (path: string, o: Record<string, unknown> = {}) => { const f = await api.probe(path); return new FrameSource({ path, kind: "video", srcW: f.width, srcH: f.height, srcFps: f.fps, rate: 30, fit: "fill", box: [480, 270], srcDuration: f.video_duration ?? f.duration, codec: f.codec, alpha: f.alpha, facts: f, ...o } as any); };
  const keyOf = async (path: string, o: Record<string, unknown> = {}) => { const s = await src(path, o); try { return JSON.parse(s.pixelKey).at(-1) as string | null; } finally { await s.close(); } };
  /** the source frame a read shows, from its grey (full-range RGB of TV-range luma) */
  const frameOf = (b: Buffer) => { let s = 0; for (let i = 0; i < b.length; i += 4) s += b[i + 1]; return Math.round(((s / (b.length / 4)) * 219 / 255 + 16 - 20) / 6); };
  const frames = async (path: string, us: number[], o: Record<string, unknown>, identify = frameOf) => { const s = await src(path, o); try { const out: number[] = []; for (const u of us) out.push(identify(await s.readAt(u))); return out; } finally { await s.close(); } };
  const first = await keyOf(files.cfr, { interactive: true }), building = proxyBuilding();
  check("a first interactive read of a large source reads the source and starts its proxy's build; an exact read starts none", first === null && !!building && (await keyOf(files.cfr)) === null, first);
  await building;
  const ready = list();
  check("  the proxy is one file in the user cache's proxies folder, and the next interactive read of the source reads it (its pixel key names it); the exact read does not",
    ready.length === 1 && /^[0-9a-f]{40}\.mp4$/.test(ready[0]) && (await keyOf(files.cfr, { interactive: true })) === join(proxies, ready[0]) && (await keyOf(files.cfr)) === null, ready);
  const us = [0, 0.1, 7 / 30, 0.5, 0.6, 1.1, 1.3, 0.2]; // forward, a jump, past the end, back
  const rows: Record<string, unknown>[] = [];
  for (const [name, path, o] of [["cfr", files.cfr, {}], ["cfr in 0.37", files.cfr, { srcIn: 0.37 }], ["cfr crop", files.cfr, { crop: { left: 0.1, top: 0.2 } }], ["offset start", files.offset, {}], ["vfr", files.vfr, {}], ["rotated", rot, {}],
    ["loop", files.cfr, { loop: true, srcIn: 0.8 }], ["reverse", files.cfr, { reverse: true, segLen: 1 }]] as const) {
    if ((await keyOf(path, { ...o, interactive: true })) === null) await proxyBuilding();
    const proxied = (await keyOf(path, { ...o, interactive: true })) !== null;
    rows.push({ name, proxied, exact: await frames(path, us, o), quick: await frames(path, us, { ...o, interactive: true }) });
  }
  check("  each slot shows the source frame the exact read shows: in-point, crop, a container that starts late, variable rate, a rotated source, loop and reverse",
    rows.every((r) => r.proxied && JSON.stringify(r.exact) === JSON.stringify(r.quick)), rows);
  // sound from 0 s, the picture from 0.4 s (the container starts with the sound): the proxy keeps only the picture, so its own start is the picture's
  const late = join(m, "big-late-picture.mp4");
  ff("-f", "lavfi", "-i", "sine=f=440:d=2", "-itsoffset", "0.4", "-i", files.cfr, "-map", "0:a", "-map", "1:v", "-c:v", "copy", "-c:a", "aac", "-shortest", late);
  const lateFacts = await api.probe(late);
  if ((await keyOf(late, { interactive: true })) === null) await proxyBuilding();
  const fresh = async (path: string, o: Record<string, unknown>) => { const out: number[] = []; for (const u of us) out.push((await frames(path, [u], o))[0]); return out; }; // each slot a new read: a seek, not a read forward
  const lateRow = { proxied: (await keyOf(late, { interactive: true })) !== null, video_start: lateFacts.video_start, exact: await frames(late, us, {}), quick: await frames(late, us, { interactive: true }),
    exactSought: await fresh(late, {}), quickSought: await fresh(late, { interactive: true }) };
  check("  a source whose sound starts before its picture: the proxy shows the source frame the exact read shows at every slot, read on or sought to",
    lateFacts.video_start > 0.3 && lateRow.proxied && JSON.stringify(lateRow.exact) === JSON.stringify(lateRow.quick) && JSON.stringify(lateRow.exactSought) === JSON.stringify(lateRow.quickSought)
    && JSON.stringify(lateRow.exact) === JSON.stringify(lateRow.exactSought), lateRow);
  // the geometry: a detailed picture, cropped off-centre and rotated, is drawn where the exact read draws it (a crop in the wrong pixels, or a rotation applied twice, is off by tens)
  const detail = join(m, "big-detail.mp4"), detailRot = join(m, "big-detail-rot.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=s=2560x1440:r=30:d=0.5", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "18", detail);
  ff("-display_rotation", "90", "-i", detail, "-c", "copy", detailRot);
  const geo: Record<string, number> = {};
  for (const [name, path, o] of [["crop", detail, { crop: { left: 0.3, top: 0.1, right: 0.05 } }], ["rotated + crop", detailRot, { crop: { left: 0.1, bottom: 0.25 }, box: [270, 480] }]] as const) {
    if ((await keyOf(path, { ...o, interactive: true })) === null) await proxyBuilding();
    const read = async (q: Record<string, unknown>) => { const s = await src(path, q); try { return Buffer.from(await s.readAt(0.2)); } finally { await s.close(); } };
    const [a, b] = [await read(o), await read({ ...o, interactive: true })];
    let d = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) d += Math.abs(a[i] - b[i]);
    geo[name] = (await keyOf(path, { ...o, interactive: true })) !== null && a.length === b.length ? d / (a.length * 0.75) : Infinity;
  }
  check("  a cropped and a rotated source are drawn from the proxy where the exact read draws them (mean difference under 4 of 255)", Object.values(geo).every((v) => v < 4), geo);
  const kept = [
    ["an alpha source", { alpha: true }], ["a clip filter", { filters: [{ type: "blur", radius: 4 }] }], ["a matte", { facts: MATTE_FACTS }],
    ["a picture larger than the proxy", { box: [1280, 720] }],
    ["a small source", { srcW: 1280, srcH: 720 }], [`a picture longer than ${PROXY_MAX_SECONDS} s`, { srcDuration: PROXY_MAX_SECONDS + 1 }],
  ] as const;
  const used: string[] = [];
  for (const [label, o] of kept) if ((await keyOf(files.cfr, { ...o, interactive: true })) !== null) used.push(label);
  check("  an alpha source, a clip filter, a matte, a picture larger than the proxy, a small source and a long one are read from the source", used.length === 0 && !proxyBuilding(), used);

  // real codecs, not stand-in facts: an HEVC and a ProRes 422 source are proxied and show the exact read's frame at every slot; a real PQ HEVC is proxied
  // with its conversion to BT.709 applied, and a ProRes 4444 with alpha is read from the source
  const enc = (name: string, args: string[]) => { const f = join(m, name); ff("-i", files.cfr, ...args, f); return f; };
  const real = { hevc: enc("big-hevc.mp4", ["-c:v", "libx265", "-x265-params", "log-level=error", "-crf", "18", "-tag:v", "hvc1", "-pix_fmt", "yuv420p"]),
    prores: enc("big-prores.mov", ["-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le"]) };
  const codecRows: Record<string, unknown>[] = [];
  for (const [name, path] of Object.entries(real)) {
    if ((await keyOf(path, { interactive: true })) === null) await proxyBuilding();
    codecRows.push({ name, codec: (await api.probe(path)).codec, proxied: (await keyOf(path, { interactive: true })) !== null, exact: await frames(path, us, {}), quick: await frames(path, us, { interactive: true }) });
  }
  check("  a real HEVC and ProRes 422 source: proxied, and each slot shows the source frame the exact read shows",
    codecRows.every((r) => r.proxied && JSON.stringify(r.exact) === JSON.stringify(r.quick)), codecRows);
  const pq = enc("big-pq.mp4", ["-c:v", "libx265", "-x265-params", "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc", "-crf", "18", "-tag:v", "hvc1", "-pix_fmt", "yuv420p10le"]);
  const alphaSrc = join(m, "big-alpha.mov");
  ff("-f", "lavfi", "-i", "color=c=red@0.5:s=2560x1440:r=30:d=0.5,format=yuva444p10le", "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", alphaSrc);
  {
    const f = await api.probe(alphaSrc);
    const key = await keyOf(alphaSrc, { interactive: true }), building = proxyBuilding();
    await building; // a wrong build would leave a file for the rows after this one to count
    check("  a ProRes 4444 with alpha is read from the source: no proxy used or built", f.alpha === true && key === null && !building, { alpha: f.alpha, key, building: !!building });
  }
  const proxyDiff = async (path: string) => {
    const read = async (interactive: boolean) => { const s = await src(path, { interactive }); try { return Buffer.from(await s.readAt(0.2)); } finally { await s.close(); } };
    const [a, b] = [await read(false), await read(true)];
    let d = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) d += Math.abs(a[i] - b[i]);
    return a.length === b.length ? d / (a.length * 0.75) : Infinity;
  };
  {
    const pf = await api.probe(pq);
    if ((await keyOf(pq, { interactive: true })) === null) await proxyBuilding();
    const pqKey = await keyOf(pq, { interactive: true });
    const hlg = { facts: { ...pf, color_transfer: "arib-std-b67" } };
    if ((await keyOf(pq, { ...hlg, interactive: true })) === null) await proxyBuilding();
    const hlgKey = await keyOf(pq, { ...hlg, interactive: true });
    const row = { transfer: pf.color_transfer, pqKey, hlgKey, exactKey: await keyOf(pq), diff: await proxyDiff(pq) };
    check("  a real PQ HEVC: an interactive read draws from a proxy converted to BT.709 (mean difference to the exact read under 4 of 255), another conversion is another proxy, the exact read opens none",
      row.transfer === "smpte2084" && row.pqKey !== null && row.hlgKey !== null && row.pqKey !== row.hlgKey && row.exactKey === null && row.diff < 4, row);
  }
  {
    // Set tags before encoding: a bitstream filter alone leaves the MOV without a colr atom for FFmpeg 8 to probe.
    const prores = (file: string, trc: string) => ff("-f", "lavfi", "-i", `testsrc2=s=1920x1080:r=30:d=0.5,format=yuv422p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=${trc}`, "-c:v", "prores_ks", "-profile:v", "3", file);
    const pr = join(m, "hd-hlg.mov");
    prores(pr, "arib-std-b67");
    const f = await api.probe(pr);
    if ((await keyOf(pr, { interactive: true })) === null) await proxyBuilding();
    const key = await keyOf(pr, { interactive: true });
    const row = { codec: f.codec, transfer: f.color_transfer, primaries: f.color_primaries, tags: key && tagsOf(key), exactKey: await keyOf(pr), diff: await proxyDiff(pr) };
    check("  a 1080p HLG ProRes reads its BT.709 proxy as SDR (mean difference to the exact read under 4 of 255); the exact read opens none",
      row.codec === "prores" && row.transfer === "arib-std-b67" && row.primaries === "bt2020" && row.tags === BT709 && row.exactKey === null && row.diff < 4, row);
    const wide = join(m, "hd-wide.mov");
    prores(wide, "bt709");
    const wf = await api.probe(wide), wideKey = await keyOf(wide, { interactive: true }), building = proxyBuilding();
    await building;
    check("  a 1080p ProRes with BT.2020 primaries but SDR transfer uses no LUT: no proxy used or built",
      wf.color_primaries === "bt2020" && wf.color_transfer === "bt709" && wideKey === null && !building,
      { primaries: wf.color_primaries, transfer: wf.color_transfer, wideKey, building: !!building });
  }
  {
    const hd = join(m, "hd-pq.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=0.5", "-c:v", "libx265", "-x265-params", "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc", "-crf", "18", "-tag:v", "hvc1", "-pix_fmt", "yuv420p10le", hd);
    if ((await keyOf(hd, { interactive: true })) === null) await proxyBuilding();
    const row = { key: await keyOf(hd, { interactive: true }), h264: await keyOf(hd, { interactive: true, codec: "h264" }), diff: await proxyDiff(hd) };
    check("  a coloured 1080p PQ HEVC is read from its converted proxy (colours within 4 of 255 of the exact read); a 1080p converted H.264 is not proxied",
      row.key !== null && row.h264 === null && row.diff < 4, row);
  }

  { // 1080p SDR: a long-GOP H.264 or HEVC source is proxied (its seeks decode from a keyframe up to seconds back) and shows the exact read's frame at every slot; an intra-only ProRes is not
    // Six black/white bars spell the frame number. A few levels of YUV-to-RGB rounding can change a grey ramp's ID, not a bit.
    const hd = (name: string, args: string[]) => { const f = join(m, name); ff("-f", "lavfi", "-i", "nullsrc=s=60x36:r=30:d=1.2", "-vf", "geq=lum='32+180*mod(floor(N/pow(2,floor(X/10))),2)':cb=128:cr=128,scale=1920:1080", ...args, f); return f; };
    const id = (b: Buffer) => {
      let n = 0;
      for (let bit = 0; bit < 6; bit++) if (b[(135 * 480 + bit * 80 + 40) * 4 + 1] > 128) n |= 1 << bit;
      return n;
    };
    const expected = us.map((t) => Math.min(35, Math.round(t * 30)));
    const rows: Record<string, unknown>[] = [];
    for (const [name, path] of [["h264", hd("hd-h264.mp4", ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "30", "-crf", "18"])], ["hevc", hd("hd-hevc.mp4", ["-pix_fmt", "yuv420p", "-c:v", "libx265", "-x265-params", "log-level=error", "-crf", "18", "-tag:v", "hvc1"])]] as const) {
      if ((await keyOf(path, { interactive: true })) === null) await proxyBuilding();
      rows.push({ name, proxied: (await keyOf(path, { interactive: true })) !== null, exact: await frames(path, us, {}, id), quick: await frames(path, us, { interactive: true }, id) });
    }
    const pr = hd("hd-prores.mov", ["-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le"]), prKey = await keyOf(pr, { interactive: true }), prBuilding = proxyBuilding();
    await prBuilding;
    check("  a 1080p SDR H.264 and HEVC are proxied and show the exact read's frame at every slot; a 1080p ProRes is read from the source",
      rows.every((r) => r.proxied && JSON.stringify(r.exact) === JSON.stringify(expected) && JSON.stringify(r.exact) === JSON.stringify(r.quick)) && prKey === null && !prBuilding, { rows, prKey, prBuilding: !!prBuilding });
  }

  // a source rewritten in place (its path, size, mtime and inode kept): the proxy of its old bytes is not read for it, and a new one shows its new frames
  const swapped = big("big-swap.mp4"), next = readFileSync(big("big-swap-next.mp4", [], ",negate")), sec = Math.floor(Date.now() / 1000) - 60;
  const size = Math.max(statSync(swapped).size, next.length), padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc(size - b.length)]); // zeros after the last box: one size for both
  writeFileSync(swapped, padded(readFileSync(swapped))); utimesSync(swapped, sec, sec);
  if ((await keyOf(swapped, { interactive: true })) === null) await proxyBuilding();
  const oldProxy = await keyOf(swapped, { interactive: true }), oldFrame = (await frames(swapped, [0.5], { interactive: true }))[0], was = await rewriteInPlace(swapped, () => writeFileSync(swapped, padded(next)), sec);
  const now0 = statSync(swapped), same = now0.size === was.size && now0.mtimeMs === was.mtimeMs && now0.ino === was.ino;
  const fresh0 = await keyOf(swapped, { interactive: true }); await proxyBuilding();
  const newProxy = await keyOf(swapped, { interactive: true }), swapRow = { same, oldProxy, fresh0, newProxy, oldFrame, exact: (await frames(swapped, [0.5], {}))[0], quick: (await frames(swapped, [0.5], { interactive: true }))[0] };
  check("  a source rewritten in place with its size, mtime and inode kept: its old proxy is not read, a new one is built and shows the frame the exact read shows",
    same && oldProxy !== null && fresh0 === null && newProxy !== null && newProxy !== oldProxy && swapRow.quick === swapRow.exact && swapRow.exact !== oldFrame, swapRow);

  // abort: a stopped build leaves no file, and the next read builds it again
  const built = list(), other = big("big-other.mp4", [], ",hue=h=30");
  await keyOf(other, { interactive: true });
  await stopProxyBuild();
  const stopped = list();
  await keyOf(other, { interactive: true }); await proxyBuilding();
  check("  a stopped build leaves no file behind, and the next interactive read builds it again", JSON.stringify(stopped) === JSON.stringify(built) && list().length === built.length + 1 && list().every((n) => !n.includes(".part-"))
    && (await keyOf(other, { interactive: true })) !== null, { built, stopped, now: list() });
  // the cap: over it, the least recently used proxies no open read holds go (another process's, and this one's once their reads closed); the one just built and those an open read holds stay
  const stale = join(proxies, `${"0".repeat(40)}.mp4`);
  writeFileSync(stale, Buffer.alloc(4096)); utimesSync(stale, new Date(0), new Date(0));
  const holder = await src(files.cfr, { interactive: true }), held = basename(JSON.parse(holder.pixelKey).at(-1));
  await holder.readAt(0.2); // its decoder reads the proxy, and a later seek opens it again
  const closed = list().filter((n) => n !== basename(stale) && n !== held);
  process.env.AGENTCUT_PROXY_MAX_MB = "0.001";
  await keyOf(big("big-third.mp4", [], ",negate"), { interactive: true }); await proxyBuilding();
  delete process.env.AGENTCUT_PROXY_MAX_MB;
  const now = list(), after = frameOf(await holder.readAt(1.0));
  await holder.close();
  check("  over the cap a new build evicts the proxies no open read holds (also ones read earlier and closed), keeps the one an open read holds (it seeks on), and is kept itself",
    closed.length > 0 && !now.includes(basename(stale)) && closed.every((n) => !now.includes(n)) && now.includes(held) && now.length === 2 && after === 30, { closed, held, now, after });
}

console.log("image files: the picture FFmpeg composes (EXIF orientation, HEIC and AVIF tile grids, alpha pairs)");
{
  const { FrameSource } = await import("../src/media.ts");
  // a JPEG whose EXIF Orientation is 6 (shown turned 90 degrees clockwise): an APP1 segment put right after SOI, as a phone writes it
  const oriented = (src: string, dst: string, o: number) => {
    const b = readFileSync(src), tiff = Buffer.alloc(26);
    tiff.write("MM\0*", 0, "latin1"); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(o, 18); tiff.writeUInt32BE(0, 22);
    const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]), len = Buffer.alloc(2);
    len.writeUInt16BE(app1.length + 2);
    writeFileSync(dst, Buffer.concat([b.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, app1, b.subarray(2)]));
  };
  const at = (b: Buffer, w: number, x: number, y: number) => Array.from(b.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));
  const near = (p: number[], q: number[], tol = 40) => p.every((v, i) => Math.abs(v - q[i]) <= tol);
  const read = async (f: string, box: [number, number]) => {
    const i: any = await api.probe(f);
    const s = new FrameSource({ path: f, kind: "image", srcW: i.width, srcH: i.height, rate: 24, fit: "fill", box, alpha: i.alpha, streamGroup: i.stream_group });
    try { return { i, b: await s.readAt(0) }; } finally { await s.close(); }
  };
  // left half red, right half blue, 160x90: turned clockwise it is 90x160, red on top
  const plain = join(m, "halves.jpg"), turned = join(m, "turned.jpg");
  ff("-f", "lavfi", "-i", "color=c=red:s=80x90,format=yuvj444p", "-f", "lavfi", "-i", "color=c=blue:s=80x90,format=yuvj444p", "-filter_complex", "[0][1]hstack", "-frames:v", "1", "-q:v", "2", plain);
  oriented(plain, turned, 6);
  {
    const { i, b } = await read(turned, [90, 160]);
    check("a JPEG with EXIF orientation 6 probes at the size it is shown (90x160), as FFmpeg turns it when it decodes", i.kind === "image" && i.width === 90 && i.height === 160, i);
    check("  its picture is turned: red on top, blue below", near(at(b, 90, 45, 20), [255, 0, 0, 255]) && near(at(b, 90, 45, 140), [0, 0, 255, 255]), [at(b, 90, 45, 20), at(b, 90, 45, 140)]);
    const TP = join(tmp, "turned-proj");
    api.create(TP, { width: 90, height: 160, fps: 24 });
    await applyLatest(TP, [{ op: "add_clip", track: "main", src: turned, duration: 1, fit: "contain" }]);
    const f = spawnSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { input: (await api.frameImage(TP, 0, { scale: 1, format: "png" })).data, maxBuffer: 1 << 24 }).stdout as Buffer;
    check("  a clip of it fills a canvas of its own shape (no bars, not squashed)", near(at(f, 90, 45, 4), [255, 0, 0, 255]) && near(at(f, 90, 45, 155), [0, 0, 255, 255]), [at(f, 90, 45, 4), at(f, 90, 45, 155)]);
  }
  // HEIC and AVIF from macOS sips: a picture past 512 px is a grid of 512 px tiles, and one with transparency a colour and alpha pair
  const sips = process.platform === "darwin" && spawnSync("sips", ["--help"]).status === 0;
  if (!sips) console.log("  SKIPPED (no macOS sips to write HEIC and AVIF): tile grid and alpha pair rows");
  else {
    const big = join(m, "big.png"), bigAlpha = join(m, "big-alpha.png"), small = join(m, "small-alpha.png");
    ff("-f", "lavfi", "-i", "testsrc2=size=1600x1200", "-frames:v", "1", big);
    // opaque red on the left, red at alpha 64 on the right
    const alphaSrc = (size: string, f: string) => ff("-f", "lavfi", "-i", `color=c=red:s=${size},format=rgba,geq=r=255:g=0:b=0:a='if(lt(X,W/2),255,64)'`, "-frames:v", "1", f);
    alphaSrc("1600x1200", bigAlpha); alphaSrc("128x96", small);
    const conv = (src: string, fmt: string) => { const out = src.replace(/\.png$/, "." + fmt); spawnSync("sips", ["-s", "format", fmt, src, "--out", out]); return out; };
    const ref = (await read(big, [160, 120])).b;
    for (const fmt of ["heic", "avif"]) {
      const g = conv(big, fmt), { i, b } = await read(g, [160, 120]);
      let diff = 0;
      for (let k = 0; k < b.length; k += 4) for (let c = 0; c < 3; c++) diff += Math.abs(b[k + c] - ref[k + c]);
      diff /= (b.length / 4) * 3;
      check(`a ${fmt.toUpperCase()} tile grid probes at the whole picture's size (1600x1200), not one tile's`, i.width === 1600 && i.height === 1200 && Number.isInteger(i.stream_group), i);
      check(`  its picture is the whole grid: it matches the PNG it was made from (mean difference ${diff.toFixed(1)} of 255)`, diff < 8, diff);
      for (const [name, src, w] of [["grid", bigAlpha, 160], ["single picture", small, 128]] as const) {
        const a = conv(src, fmt), h = (w * 3) / 4, r = await read(a, [w, h]);
        check(`  a ${fmt.toUpperCase()} ${name} with transparency probes with alpha and keeps it: opaque left, 64 right`,
          r.i.alpha === true && Math.abs(at(r.b, w, w / 4, h / 2)[3] - 255) <= 2 && Math.abs(at(r.b, w, (3 * w) / 4, h / 2)[3] - 64) <= 3, { i: r.i, l: at(r.b, w, w / 4, h / 2), r: at(r.b, w, (3 * w) / 4, h / 2) });
      }
    }
  }
}

console.log("the JPEG side limit render.ts refuses at");
{
  const { loadCanvas, C } = await import("../src/canvas.ts");
  await loadCanvas();
  const { encodeStill, JPEG_MAX_SIDE } = await import("../src/render.ts");
  const enc = (w: number, h: number) => { try { return encodeStill(C().createCanvas(w, h), "jpeg").length > 0; } catch { return false; } };
  check("a blank canvas encodes as JPEG at the limit on either side and fails one pixel past it", enc(JPEG_MAX_SIDE, 1) && enc(1, JPEG_MAX_SIDE) && !enc(JPEG_MAX_SIDE + 1, 1) && !enc(1, JPEG_MAX_SIDE + 1), { limit: JPEG_MAX_SIDE });
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
