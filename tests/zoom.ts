// Zoom inside a clip (op add_zoom, keyframes.zoom) and suggest_zooms. Frames are measured in pixels: the asked part is what the frame shows at the hold,
// plain, cropped, sped up, 9:16 and in a picture-in-picture box; a move drifts nowhere; close zooms chain; hand-made keys are refused, not replaced.
// Run: bun tests/zoom.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { record } from "../scripts/zoom-recordings.ts";
import { plan } from "../src/zoom-suggest.ts";
import { applyLatest, check, cliEnv, failures, ff, makeTmp, removeTmp, runCli, undoLatest } from "./harness.ts";

const tmp = makeTmp("zoom");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();

// a grey 1280x720 picture with a red square centred on (0.7, 0.3) and a blue one on (0.3, 0.7)
const still = join(tmp, "squares.png"), movie = join(tmp, "squares.mp4");
ff("-f", "lavfi", "-i", "color=c=0x808080:size=1280x720:rate=1:duration=1", "-vf", "drawbox=x=864:y=184:w=64:h=64:color=red:t=fill,drawbox=x=352:y=472:w=64:h=64:color=blue:t=fill", "-frames:v", "1", still);
ff("-loop", "1", "-i", still, "-t", "12", "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", movie);

const mk = async (name: string, clip: Record<string, unknown> = {}, preset = "youtube") => {
  const d = join(tmp, name);
  api.create(d, { preset });
  await applyLatest(d, [{ op: "add_clip", track: "main", id: "v", src: movie, duration: 10, ...clip }]);
  return d;
};
const info = async (d: string) => (await api.info(d, "json")).timeline as any;
const clipOf = async (d: string, id = "v") => (await info(d)).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === id);
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: any) => e?.code ?? String(e));

/** centre and width of the pixels of one colour in the frame at t, in canvas px */
async function square(d: string, t: number, colour: "red" | "blue" = "red") {
  const out = join(tmp, "frame.png");
  await api.frame(d, t, { out, scale: 1 });
  const tl = await info(d), w = tl.settings.width, h = tl.settings.height;
  const rgb = spawnSync("ffmpeg", ["-v", "error", "-i", out, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1 << 26 }).stdout;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3, r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    if (colour === "red" ? r > 180 && g < 80 && b < 80 : b > 180 && r < 80 && g < 80) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1); }
  }
  return x1 < 0 ? null : { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0 };
}
const near = (a: number, b: number, tol = 4) => Math.abs(a - b) <= tol;
/** the square sits where and as large as expected */
const at = (s: { x: number; y: number; w: number } | null, x: number, y: number, w: number) => !!s && near(s.x, x) && near(s.y, y) && near(s.w, w);
// the part of the picture around the red square: a third of each side, so 3x
const RED = ["53.3333%", "13.3333%", "33.3333%", "33.3333%"];
const zoom = (id = "v", region = RED, start = 2, end = 6) => ({ op: "add_zoom", id, region, start, end });

console.log("the asked part is what the frame shows at the hold");
{
  const d = await mk("plain");
  check("before: the square as the clip draws it", at(await square(d, 4), 1344, 324, 96), await square(d, 4));
  await applyLatest(d, [zoom()]);
  // 3x on a part centred on the square: it is drawn in the middle, three times as large
  check("hold: centred, 3x", at(await square(d, 4), 960, 540, 288), await square(d, 4));
  check("the rest of the clip is as before", at(await square(d, 1), 1344, 324, 96) && at(await square(d, 7), 1344, 324, 96));
}
{
  const d = await mk("cropped", { crop: { left: 0.25, top: 0 } });
  // the crop leaves source x 320..1280 (960x720), drawn cover into 1920x1080: the square is centred on (0.6, 0.3) of the picture
  await applyLatest(d, [zoom("v", ["43.3333%", "17.5%", "33.3333%", "25%"])]);
  const s = await square(d, 4);
  check("cropped: the square is centred and 3x the 128 px it was", at(s, 960, 540, 384), s);
}
{
  const d = await mk("fast", { speed: 2, duration: 5 });
  await applyLatest(d, [zoom("v", RED, 1, 4)]);
  check("sped up: start and end are timeline times", at(await square(d, 2.5), 960, 540, 288) && at(await square(d, 0.9), 1344, 324, 96) && at(await square(d, 4.2), 1344, 324, 96));
}
{
  const d = await mk("tall", {}, "reels");
  // 9:16 shows 31.64% of the width, around the middle: the red square is outside until the zoom goes there
  check("9:16: outside the frame before", (await square(d, 1)) === null);
  await applyLatest(d, [zoom("v", ["64.5%", "20%", "11%", "20%"])]);
  const s = await square(d, 4), z = (await clipOf(d)).keyframes.zoom[1][1];
  check("9:16: centred at the hold", at(s, 540, 960, 64 * (1920 / 720) * z), { s, z });
}
{
  const d = join(tmp, "pip");
  api.create(d, { preset: "youtube" });
  await applyLatest(d, [{ op: "add_clip", track: "main", id: "bg", src: movie, duration: 10 }, { op: "add_clip", track: "overlay", id: "v", src: movie, at: 0, duration: 10, size: [640, 360], position: "top_left", margin: 0 }]);
  await applyLatest(d, [zoom()]);
  const out = join(tmp, "pip.png");
  await api.frame(d, 4, { out, scale: 1 });
  const px = (x: number, y: number) => [...spawnSync("ffmpeg", ["-v", "error", "-i", out, "-vf", `crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]).stdout];
  const red = (p: number[]) => p[0] > 180 && p[1] < 80 && p[2] < 80;
  check("picture in picture: it zooms inside its box, which stays where and as large as it was", red(px(320, 180)) && red(px(275, 135)) && !red(px(700, 180)) && !red(px(320, 400)), [px(320, 180), px(700, 180)]);
}
{
  const d = await mk("image", { src: still });
  await applyLatest(d, [zoom()]);
  check("a still picture zooms too", at(await square(d, 4), 960, 540, 288), await square(d, 4));
}

console.log("the same picture everywhere; attached and trimmed clips");
{
  const d = await mk("everywhere");
  await applyLatest(d, [zoom()]);
  const small = join(tmp, "small.png"), video = join(tmp, "out.mp4"), shot = join(tmp, "shot.png");
  await api.frame(d, 4, { out: small, scale: 0.25 });
  await api.render(d, { out: video });
  ff("-ss", "4", "-i", video, "-frames:v", "1", shot);
  /** the fraction of a row and a column through the middle that is red */
  const red = (file: string, w: number, h: number) => {
    const rgb = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1 << 26 }).stdout;
    const is = (x: number, y: number) => { const i = (y * w + x) * 3; return rgb[i] > 180 && rgb[i + 1] < 80 && rgb[i + 2] < 80; };
    return [Array.from({ length: w }, (_, x) => is(x, h >> 1)).filter(Boolean).length / w, Array.from({ length: h }, (_, y) => is(w >> 1, y)).filter(Boolean).length / h];
  };
  const [a, b] = [red(shot, 1920, 1080), red(small, 480, 270)];
  check("the render and a quarter-size preview show the same zoom", [a, b].every(([x, y]) => near(x * 1000, 150, 6) && near(y * 1000, 267, 10)), { render: a, preview: b });
}
{
  const d = join(tmp, "attached");
  api.create(d, { preset: "youtube" });
  await applyLatest(d, [{ op: "add_clip", track: "main", id: "bg", src: movie, duration: 10 }, { op: "add_clip", track: "overlay", id: "v", src: movie, attach_to: "bg", offset: 2, duration: 8 }]);
  await applyLatest(d, [zoom("v", RED, 4, 8)]);
  check("an attached clip: start and end are timeline times", at(await square(d, 6), 960, 540, 288) && at(await square(d, 3), 1344, 324, 96));
}

{
  const d = await mk("mirrored", { crop: { left: 0.25 }, filters: [{ type: "hflip" }] });
  // the red square's own place in the source file, as if something happened there: the renderer crops, then mirrors
  const [z] = plan(await info(d), await clipOf(d), [{ box: [864 / 1280, 184 / 720, 64 / 1280, 64 / 720], t0: 3, t1: 4, kind: "changed", confidence: 1 }]);
  if (z) await applyLatest(d, [z.op]);
  const s = await square(d, 4);
  check("a cropped and mirrored clip: the suggestion shows the place where the change is drawn", !!z && !!s && near(s.x, 960, 20) && near(s.y, 540, 20), { z, s });
}

console.log("a move goes straight and one way; close zooms chain");
{
  const d = await mk("move");
  await applyLatest(d, [{ ...zoom("v", ["45%", "7%", "40%", "40%"]), ramp: 1 }]);
  const pts: { x: number; y: number; w: number }[] = [];
  for (const t of [2, 2.25, 2.5, 2.75, 3]) pts.push((await square(d, t))!);
  const [a, b] = [pts[0], pts[pts.length - 1]], len = Math.hypot(b.x - a.x, b.y - a.y);
  const off = pts.map((p) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len);
  check("the square moves on a straight line (nothing drifts)", len > 100 && off.every((o) => o < 4), { pts, off });
  check("  and grows and travels one way", pts.every((p, i) => !i || (p.w >= pts[i - 1].w - 2 && Math.hypot(p.x - a.x, p.y - a.y) >= Math.hypot(pts[i - 1].x - a.x, pts[i - 1].y - a.y) - 2)), pts);
}
{
  const d = await mk("chain");
  await applyLatest(d, [zoom("v", RED, 1, 4), zoom("v", ["13.3333%", "53.3333%", "33.3333%", "33.3333%"], 4.5, 8)]);
  const z = (await clipOf(d)).keyframes.zoom as [number, number][];
  check("close zooms: one move from the first part to the second, never back out", z.length === 6 && z.slice(1, 5).every((k) => near(k[1], 3, 0.01)), z);
  check("  each part at its hold", at(await square(d, 2.5), 960, 540, 288) && at(await square(d, 6.5, "blue"), 960, 540, 288));
}
{
  const d = await mk("apart");
  await applyLatest(d, [zoom("v", RED, 0.5, 3), zoom("v", RED, 6, 9)]);
  check("zooms far apart come back out in between", at(await square(d, 4.5), 1344, 324, 96));
}

{
  const d = await mk("blurred");
  await applyLatest(d, [zoom()]);
  const picture = async (t: number) => { const out = join(tmp, "blur.png"); await api.frame(d, t, { out, scale: 1 }); return readFileSync(out); };
  const [moving, held] = [await picture(2.3), await picture(4)];
  await applyLatest(d, [{ op: "set_settings", motion_blur: true }]);
  check("with motion blur a move is blurred and a hold stays sharp", !(await picture(2.3)).equals(moving) && (await picture(4)).equals(held) && at(await square(d, 4), 960, 540, 288));
}

console.log("nothing is overwritten or stacked; one batch is one undo step");
{
  const d = await mk("refuse");
  await applyLatest(d, [zoom()]);
  const before = readFileSync(join(d, "project.json"), "utf8");
  check("the same zoom twice is refused", (await code(applyLatest(d, [zoom()]))) === "zoom_conflict");
  check("auto_reframe on a zoomed clip is refused", (await code(applyLatest(d, [{ op: "auto_reframe", id: "v" }]))) === "unsupported");
  check("a region the clip already shows is refused", (await code(applyLatest(d, [zoom("v", ["0%", "0%", "100%", "100%"], 7, 9)]))) === "bad_value");
  check("too short to move in and out", (await code(applyLatest(d, [zoom("v", RED, 7, 8)]))) === "bad_value");
  check("past the clip's end", (await code(applyLatest(d, [zoom("v", RED, 8, 11)]))) === "bad_value");
  check("zoom outside 1..8 in set_keyframes is refused", (await code(applyLatest(d, [{ op: "set_keyframes", id: "v", prop: "zoom", keyframes: [[0, 0.5]] }]))) !== "ok" && (await code(applyLatest(d, [{ op: "set_keyframes", id: "v", prop: "zoom", keyframes: [[0, 9]] }]))) !== "ok");
  check("  refusals changed nothing", readFileSync(join(d, "project.json"), "utf8") === before);
  const keys = (await clipOf(d)).keyframes;
  await applyLatest(d, [{ op: "set_keyframes", id: "v", prop: "focus_x", keyframes: [[0, 0.2], [5, 0.8]] }]);
  check("keys changed by hand are not rewritten", (await code(applyLatest(d, [zoom("v", RED, 7, 9)]))) === "zoom_conflict" && (await clipOf(d)).keyframes.focus_x[0][1] === 0.2 && keys.focus_x[0][1] !== 0.2);
  await applyLatest(d, ["zoom", "focus_x", "focus_y"].map((prop) => ({ op: "set_keyframes", id: "v", prop, keyframes: null })));
  check("  removed by ordinary keyframes, then zoomed again", (await code(applyLatest(d, [zoom()]))) === "ok");
}
{
  const d = await mk("undo"), before = JSON.stringify((await info(d)).tracks);
  await applyLatest(d, [zoom("v", RED, 1, 3), zoom("v", RED, 6, 8)]);
  await undoLatest(d, 1);
  check("one undo takes back every zoom of the batch", JSON.stringify((await info(d)).tracks) === before);
}
{
  const d = await mk("split");
  await applyLatest(d, [zoom("v", RED, 1, 3)]);
  await applyLatest(d, [{ op: "split_clip", id: "v", at: 4 }]);
  const second = (await info(d)).tracks[0].clips[1].id;
  check("after a split the second piece takes a zoom", (await code(applyLatest(d, [zoom(second, RED, 6, 9)]))) === "ok" && at(await square(d, 7.5), 960, 540, 288) && at(await square(d, 2), 960, 540, 288));
}

console.log("suggestions for a screen recording");
{
  const file = join(tmp, "typing.mp4"), rec = await record(file, "typing", 3, [1280, 720]);
  const d = join(tmp, "screen");
  api.create(d, { preset: "youtube" });
  await applyLatest(d, [{ op: "add_clip", track: "main", id: "v", src: file }]);
  const before = readFileSync(join(d, "project.json"), "utf8");
  const s = await api.suggestZooms(d, "v"), [z] = s.zooms, [x, y, w, h] = rec.labels[0].box;
  const cut = join(tmp, "trimmed");
  api.create(cut, { preset: "youtube" });
  await applyLatest(cut, [{ op: "add_clip", track: "main", id: "v", src: file, in: 1 }]);
  const [early] = (await api.suggestZooms(cut, "v")).zooms;
  check("a trimmed clip: the same moment, a second earlier", !!early && near(early.start, z.start - 1, 0.21) && near(early.end, z.end - 1, 0.21), { early, z });
  check("suggest changes nothing", readFileSync(join(d, "project.json"), "utf8") === before);
  const r = z?.region.map((v) => parseFloat(v) / 100);
  check("it finds the typing, shows it and starts before it", s.zooms.length === 1 && z.reason === "typing" && z.start <= rec.labels[0].t0 && z.zoom >= 1.25 && r[0] <= x + 0.02 && r[1] <= y && r[1] + r[3] >= y + h && Math.min(x + w, r[0] + r[2]) - x >= 0.8 * w, { z, label: rec.labels[0] });
  const again = await api.suggestZooms(d, "v");
  check("asked again it reads the cache and says the same", again.cached && JSON.stringify(again.zooms) === JSON.stringify(s.zooms));
  await applyLatest(d, [z.op]);
  check("its op applies as given, and a zoomed place is not suggested again", (await api.suggestZooms(d, "v")).zooms.length === 0);
  const cli = runCli(["suggest-zooms", "v", "-p", d], { author: undefined });
  check("CLI says the same", cli.json?.ok === true && cli.json.zooms.length === 0 && cli.json.events >= 1, cli.json);
  const client = new Client({ name: "agentcut-zoom", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", join(import.meta.dirname, "..", "src", "mcp.ts")], env: cliEnv("zoom-test") as Record<string, string> }));
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
  const m = await call("suggest_zooms", { project: d, id: "v" }), bad = await call("suggest_zooms", { project: d, id: "nope" });
  check("MCP says the same, and refuses an unknown clip with a hint", m.ok === true && m.zooms.length === 0 && m.revision === cli.json.revision && bad.ok === false && !!bad.error.hint, { m, bad });
  await client.close();
}
{
  const d = await mk("quiet");
  check("nothing happens, nothing is suggested", (await api.suggestZooms(d, "v")).zooms.length === 0);
  await applyLatest(d, [{ op: "set_keyframes", id: "v", prop: "speed", keyframes: [[0, 1], [2, 2]] }]);
  check("a speed ramp is refused with the reason", (await code(api.suggestZooms(d, "v"))) === "unsupported");
  await applyLatest(d, [{ op: "add_clip", track: "text", id: "t", text: "hi", at: 0, duration: 2 }]);
  check("a text clip is refused", (await code(api.suggestZooms(d, "t"))) === "bad_type" && (await code(applyLatest(d, [zoom("t")]))) === "bad_type");
  await applyLatest(d, [{ op: "set_keyframes", id: "v", prop: "speed", keyframes: null }, { op: "update_clip", id: "v", set: { fit: "contain" } }]);
  check("fit contain is refused", (await code(applyLatest(d, [zoom()]))) === "unsupported");
}

console.log("hand-off");
{
  const d = await mk("handoff");
  await applyLatest(d, [zoom()]);
  const x: any = await api.exportTimeline(d, { format: "fcpxml", out: join(tmp, "z.fcpxml") });
  check("an export without bake says the keyframes are not carried", x.skipped.some((s: any) => s.id === "v" && /keyframes/.test(s.reason)), x.skipped);
  const baked: any = await api.exportTimeline(d, { format: "fcpxml", out: join(tmp, "baked.fcpxml"), bake: true });
  check("baked, the zoom travels as rendered media", !baked.skipped.some((s: any) => s.id === "v"), baked);
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
