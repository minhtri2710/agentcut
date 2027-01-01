// pin_to: a pinned clip follows a flat surface in footage. The wiring rows replace the Python helper with a fake uv, so they run everywhere and offline.
// AGENTCUT_TEST_VISION=1 also runs the real helper (OpenCV through uv) on footage drawn here, where the place of every corner on every frame is known
// from the same motion that drew the picture, and prints the accuracy table. AGENTCUT_TEST_PIN_SET=held runs the footage the tracker was not tuned on.
// Run: bun tests/pin-track.ts          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakePath, writeFake } from "./fake-bin.ts";
import { applyLatest, check, clipOf, failures, ff, isAlive, makeTmp, removeTmp, undoLatest, until } from "./harness.ts";

const tmp = makeTmp("pin-track");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { cornerKeys, quadAt } = await import("../src/pin.ts");
const { cornerTrack } = await import("../src/ops-vision.ts");
const t0 = performance.now();

type Q = [number, number][];
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const worst = (a: Q, b: Q) => Math.max(...a.map((p, i) => dist(p, b[i])));
const realUv = process.env.AGENTCUT_UV;

// ---------------------------------------------------------------- fake uv
const m = join(tmp, "grey.mp4");
ff("-f", "lavfi", "-i", "color=c=gray:s=1280x720:r=30:d=8", "-pix_fmt", "yuv420p", m);
const fake = fakePath(join(tmp, "fake-uv")), jobs = join(tmp, "jobs.jsonl"), pidFile = join(tmp, "pid");
// the surface it reports starts on the given corners and slides right by FAKE.dx of the frame per sample; FAKE.why names samples not followed
writeFake(fake, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv.at(-1) === "pass") process.exit(0);
const job = JSON.parse(process.argv.at(-1)), how = JSON.parse(process.env.FAKE ?? "{}");
appendFileSync(${JSON.stringify(jobs)}, JSON.stringify(job) + "\\n");
if (how.hang) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1000)); }
const n = Math.round(job.duration * job.fps);
const samples = Array.from({ length: n }, (_, i) => {
  const why = (how.why ?? []).find(([from, to]) => i >= from && i < to)?.[2];
  return why ? { why } : { q: job.quad.map(([u, v]) => [u + (how.dx ?? 0) * (i - job.at), v]) };
});
process.stdout.write(JSON.stringify({ samples, shot: how.shot ?? [null, null] }));
`);
process.env.AGENTCUT_UV = fake;
const lastJob = () => JSON.parse(readFileSync(jobs, "utf8").trim().split("\n").at(-1)!);
const jobCount = () => (existsSync(jobs) ? readFileSync(jobs, "utf8").trim().split("\n").length : 0);

let seq = 0;
async function project(target: Record<string, unknown> = {}, overlay: Record<string, unknown> = {}, src = m) {
  const d = join(tmp, "p" + seq++);
  api.create(d, { preset: "youtube" });
  await applyLatest(d, [{ op: "set_settings", fps: 30 }, { op: "add_clip", track: "main", src, id: "v", duration: 2, ...target },
    { op: "add_clip", track: "overlay", type: "shape", shape: "rect", fill: "red", size: [300, 200], id: "logo", at: 0, duration: 2, ...overlay }]);
  return d;
}
const square: Q = [[600, 300], [1000, 320], [990, 620], [610, 600]];
const pin = (extra: Record<string, unknown> = {}) => ({ op: "pin_to", id: "logo", target: "v", corners: square, ...extra });
/** apply the op, then prepare it: its result */
async function follow(d: string, op: Record<string, unknown>, how: Record<string, unknown> = {}): Promise<any> {
  process.env.FAKE = JSON.stringify(how);
  const first: any = (await applyLatest(d, [op])).results[0];
  if (!first.pending) return first;
  return (await api.prepare(d)).applied.at(-1);
}
const at = (c: any, t: number): Q => (c.keyframes?.corners ? quadAt(cornerKeys(c.keyframes.corners, 1920, 1080) as any, t) : c.corners);
const refused = async (d: string, ops: Record<string, unknown>[]) => { try { await applyLatest(d, ops); return "not refused"; } catch (e: any) { return e.code as string; } };

console.log("pin_to: wiring");
{
  const d = await project({}, { position: "top_right", margin: "5%", rotation: 10 }), before = (await clipOf(d, "logo"));
  process.env.FAKE = JSON.stringify({ dx: 0.001 });
  const first: any = (await applyLatest(d, [pin()])).results[0];
  check("not cached: the request is recorded and the clip is left as it was", first.pending === true && (await clipOf(d, "logo")).pending?.pin_to?.target === "v" && (await clipOf(d, "logo")).rotation === 10 && before.rotation === 10, first);
  const status: any = await api.prepare(d, {}).then((r: any) => r.applied.at(-1));
  const c = await clipOf(d, "logo"), job = lastJob();
  check("the job covers the clip's 60 frames on the project's grid, corners as fractions of the source", job.cmd === "surface" && job.start === 0 && job.duration === 2 && job.fps === 30 && job.at === 0 && dist(job.quad[0], [600 / 1920, 300 / 1080]) < 1e-5, job);
  check("corners follow the surface on every frame", Array.from({ length: 60 }, (_, n) => worst(at(c, n / 30), square.map(([x, y]) => [x + 1.92 * n, y]) as Q)).every((e) => e < 0.76), c.keyframes);
  check("a straight path is thinned", c.keyframes.corners.length === 2, c.keyframes.corners.length);
  check("placement the corners replace is removed and listed", c.rotation === undefined && c.position === undefined && c.margin === undefined && ["position", "margin", "rotation"].every((k) => status.removed.includes(k)) && !c.pending, status);
  check("attached to the target", c.attach_to === "v" && c.offset === 0 && status.followed.length === 1 && status.followed[0].start === 0 && status.followed[0].end === 2 && !status.not_followed.length && !status.warnings, status);
  const n = jobCount(), again = await follow(d, pin({ corners: square.map(([x, y]) => [x + 10, y]) }), { dx: 0.001 });
  check("other corners are another job", again.keyframes === 2 && jobCount() === n + 1, again);
  const cached: any = (await applyLatest(d, [pin()])).results[0];
  check("the same request again is answered from the cache", !cached.pending && jobCount() === n + 1 && dist(at(await clipOf(d, "logo"), 0)[0], square[0]) < 0.76, cached);
  await undoLatest(d);
  check("and is one undo step", dist(at(await clipOf(d, "logo"), 0)[0], [610, 300]) < 0.76);
}
{
  // the target is cropped, shown in a box off centre, from 1 s of its source at twice the speed; the logo starts half a second into it
  const d = await project({ in: 1, speed: 2, crop: { left: 0.25 }, size: [960, 720], x: 600, y: 400 }, { at: 0.5, duration: 1 });
  const corners: Q = [[300, 200], [500, 210], [490, 400], [310, 390]];
  const r = await follow(d, pin({ corners, at: 1 }), { dx: 0.001 }), job = lastJob(), c = await clipOf(d, "logo");
  // crop leaves 960x720 source px, which fill the 960x720 box one to one; its left edge is at x 120, its top at y 40
  check("source frames of the clip's output frames", Math.abs(job.start - 2) < 1e-6 && Math.abs(job.duration - 2) < 1e-6 && job.fps === 15 && job.at === 15, job);
  check("corners mapped through crop, size and place", job.quad.every((p: number[], i: number) => dist(p, [(corners[i][0] - 120 + 320) / 1280, (corners[i][1] - 40) / 720]) < 1e-5), job.quad);
  check("keys are in the logo's own time, mapped back to the canvas", worst(at(c, 0.5), corners) < 0.76 && worst(at(c, 0), corners.map(([x, y]) => [x - 15 * 1.28, y]) as Q) < 0.76 && c.offset === 0.5, c.keyframes);
  check("followed in timeline seconds", r.followed[0].start === 0.5 && r.followed[0].end === 1.5, r);
}
{
  const d = await project({}, { duration: 3 });
  const r = await follow(d, pin(), { why: [[15, 30, "hidden"], [45, 60, "out_of_frame"]] }), c = await clipOf(d, "logo");
  const got = r.not_followed.map((x: any) => `${x.start}-${x.end} ${x.why}`).join(", ");
  check("what was not followed is said, with when and why", got === "0.5-1 hidden, 1.5-2 out_of_frame, 2-3 target_off_screen" && r.followed.length === 2 && /0\.5-1 s \(.*covered.*1\.5-2 s \(.*left the picture.*2-3 s \(.*not on screen/.test(r.warnings[0]), r);
  check("a still surface is one shape, held", !c.keyframes?.corners && worst(c.corners, square) < 0.76, c);
}
{
  const d = await project({}, { x: 100 });
  const r = await follow(d, pin(), { why: [[0, 60, "no_detail"]] }), c = await clipOf(d, "logo");
  check("nothing followed: nothing written, and the result says so", r.followed.length === 0 && r.keyframes === 0 && /not followed.*too little detail.*Nothing was changed/.test(r.warnings[0]) && c.x === 100 && c.corners === undefined && !c.keyframes && !c.attach_to && !c.pending, { r, c });
}
{
  const d = await project();
  const r = await follow(d, pin(), { shot: [null, 1] }); // another shot from 1 s of the source
  check("samples end where the shot does", r.followed[0].end === 2, r); // the fake reports every sample; the helper reports only the shot's
  const late = await project();
  process.env.FAKE = JSON.stringify({ shot: [1, null] });
  await applyLatest(late, [pin({ at: 1.5 })]);
  const res: any = (await api.prepare(late)).applied.at(-1);
  check("the helper's samples begin at the shot's first frame", res.not_followed[0].why === "shot_change" && res.not_followed[0].end === 1 && res.followed[0].start === 1, res);
}
{
  const d = await project({ freeze: true }), n = jobCount();
  const r: any = (await applyLatest(d, [pin()])).results[0];
  check("a frozen target holds one picture: one shape and no job", !r.pending && jobCount() === n && worst((await clipOf(d, "logo")).corners, square) < 0.76, r);
}
{
  // a looped target whose source is 1.5 s long: past that it starts over
  const short = join(tmp, "short.mp4");
  ff("-f", "lavfi", "-i", "color=c=gray:s=1280x720:r=30:d=1.5", "-pix_fmt", "yuv420p", short);
  const over = await project({ loop: true, duration: 3 }, {}, short), n = jobCount();
  check("a looped target past its first pass is refused before any job: its footage starts over", await refused(over, [pin()]) === "unsupported" && jobCount() === n && !(await clipOf(over, "logo")).pending, await refused(over, [pin()]));
  const first = await project({ loop: true, duration: 3 }, { duration: 1 }, short);
  const r = await follow(first, pin());
  check("  within the first pass it is followed", r.followed.length === 1 && r.followed[0].end === 1, r);
}
{
  const d = await project();
  const crossed = [square[0], square[2], square[1], square[3]];
  check("crossed corners", await refused(d, [pin({ corners: crossed })]) === "bad_value");
  check("corners missing", await refused(d, [pin({ corners: undefined })]) === "bad_value");
  check("'at' outside the overlap", await refused(d, [pin({ at: 5 })]) === "out_of_range");
  check("no overlap", await refused(d, [{ op: "update_clip", id: "logo", set: { start: 4 } }, pin()]) === "out_of_range");
  check("pin to itself", await refused(d, [pin({ target: "logo" })]) === "bad_value");
  check("a target that is not video", await refused(d, [{ op: "add_clip", track: "overlay", type: "shape", shape: "rect", fill: "blue", id: "other", at: 0, duration: 2 }, pin({ target: "other" })]) === "bad_type");
  check("a moved target, as track_to", await refused(d, [{ op: "update_clip", id: "v", set: { rotation: 5 } }, pin()]) === "unsupported");
  check("a ramped target", await refused(d, [{ op: "set_keyframes", id: "v", prop: "speed", keyframes: [[0, 1], [2, 2]] }, pin()]) === "unsupported");
  check("motion would move the logo off the surface", await refused(d, [{ op: "update_clip", id: "logo", set: { motion: "ken_burns" } }, pin()]) === "unsupported");
  check("fit blur", await refused(d, [{ op: "add_clip", track: "overlay", src: m, id: "blurred", at: 0, duration: 2, fit: "blur" }, pin({ id: "blurred" })]) === "unsupported");
}
{
  const d = await project();
  process.env.FAKE = JSON.stringify({ hang: true });
  await applyLatest(d, [pin()]);
  const stop = new AbortController(), run = api.prepare(d, { signal: stop.signal }).then(() => "finished", () => "stopped");
  const started = await until(() => existsSync(pidFile), 20000);
  stop.abort(new Error("cancelled"));
  const end = await run, pid = Number(readFileSync(pidFile, "utf8"));
  const cache = join(d, ".agentcut", "cache"), left = existsSync(cache) ? readdirSync(cache).filter((f) => f.includes("surface")) : [];
  check("cancel: stopped, no process and no file left, the request still pending", started && end === "stopped" && await until(() => !isAlive(pid), 10000) && !left.length && (await clipOf(d, "logo")).pending?.pin_to, { end, left });
}
{
  const q = (pts: number[][]) => pts as any;
  // turning a square half around by straight lines folds it in the middle
  const keys = cornerTrack([[{ t: 0, q: q([[0, 0], [100, 0], [100, 100], [0, 100]]) }], [{ t: 1, q: q([[100, 100], [0, 100], [0, 0], [100, 0]]) }]], 1920, 1080);
  check("between two followed stretches the shape holds where gliding would fold it", keys.length === 2 && keys[1][2] === "hold", keys);
}

// ---------------------------------------------------------------- the real helper, on drawn footage
const SKIPPED = "SKIPPED (set AGENTCUT_TEST_VISION=1): the real helper's accuracy on drawn footage, and cancel of a real run";
if (process.env.AGENTCUT_TEST_VISION !== "1") console.log(SKIPPED);
else {
  if (realUv === undefined) delete process.env.AGENTCUT_UV; else process.env.AGENTCUT_UV = realUv;
  const { footage, SCENES, W, H, FPS, FRAMES } = await import("./pin-footage.ts");
  const set = process.env.AGENTCUT_TEST_PIN_SET === "held" ? "held" : "dev";
  console.log(`pin_to: accuracy on drawn footage, ${set} set, ${W}x${H}, canvas px`);
  const table: string[] = ["scene        due  followed missed false   median    p95    max  seconds"], all: number[] = [];
  const only = process.env.AGENTCUT_TEST_PIN_SCENES?.split(",");
  for (const name of SCENES.filter((s) => !only || only.includes(s))) {
    const scene = footage(name, set === "held" ? 3 : 1, join(tmp, `${set}-${name}.mp4`));
    const d = await project({ duration: FRAMES / FPS }, { duration: FRAMES / FPS }, scene.path);
    const started = performance.now();
    await applyLatest(d, [pin({ corners: scene.truth(scene.at), at: scene.at / FPS })]);
    const r: any = (await api.prepare(d)).applied.at(-1), secs = (performance.now() - started) / 1000, c = await clipOf(d, "logo");
    const errors: number[] = [];
    let due = 0, followed = 0, missed = 0, wrong = 0;
    for (let n = 0; n < FRAMES; n++) {
      const got = r.followed.some((x: any) => n / FPS >= x.start - 1e-3 && n / FPS < x.end - 1e-3), state = scene.state(n);
      if (state === "shown") due++;
      if (got) followed++;
      if (state === "shown" && !got) missed++;
      if (state === "gone" && got) wrong++;
      if (got && state !== "gone") errors.push(...at(c, n / FPS).map((p, i) => dist(p, scene.truth(n)[i])));
    }
    errors.sort((a, b) => a - b);
    const q = (p: number) => (errors.length ? errors[Math.min(errors.length - 1, Math.floor(errors.length * p))] : NaN);
    all.push(...errors);
    const num = (v: number) => (Number.isNaN(v) ? "-" : v.toFixed(2)).padStart(6);
    table.push(`${name.padEnd(12)}${String(due).padStart(4)}${String(followed).padStart(10)}${String(missed).padStart(7)}${String(wrong).padStart(6)}  ${num(q(0.5))} ${num(q(0.95))} ${num(q(1))}  ${secs.toFixed(1).padStart(7)}`);
    console.log(table.at(-1));
    const info = { why: r.not_followed, median: q(0.5), p95: q(0.95) };
    // a wall and a sign with nothing painted on it: an outline over another depth is not enough to go by
    if (name === "blank" || name === "plain") check(`${name}: nothing to follow, nothing written`, followed === 0 && c.corners === undefined && !c.keyframes && r.not_followed[0].why === "no_detail", info);
    else {
      check(`${name}: never claimed where the surface is not there`, wrong === 0, info);
      check(`${name}: followed on at least 9 of 10 frames it is there`, missed <= due / 10, { ...info, missed, due });
      check(`${name}: median <= 2 px, p95 <= 5 px`, q(0.5) <= 2 && q(0.95) <= 5, info);
    }
  }
  all.sort((a, b) => a - b);
  console.log(table.join("\n"));
  console.log(`all corners on followed frames: n=${all.length} median ${all[all.length >> 1]?.toFixed(2)} p95 ${all[Math.floor(all.length * 0.95)]?.toFixed(2)} max ${all.at(-1)?.toFixed(2)}`);

  // cancel a real run: the helper and its ffmpeg end, and the cache holds nothing of it
  const scene = footage("pan", 4, join(tmp, "cancel.mp4")), d = await project({ duration: FRAMES / FPS }, { duration: FRAMES / FPS }, scene.path);
  await applyLatest(d, [pin({ corners: scene.truth(0) })]);
  const stop = new AbortController();
  let seen = "";
  const ended = await api.prepare(d, { signal: stop.signal, progress: (done, total) => { if (done > 0 && !stop.signal.aborted) { seen = `${done}/${total}`; stop.abort(new Error("cancelled")); } } }).then(() => "finished", () => "stopped");
  const running = () => spawnSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.includes(tmp) && !l.includes("ps -A"));
  const cache = join(d, ".agentcut", "cache"), left = existsSync(cache) ? readdirSync(cache).filter((f) => f.includes("surface")) : [];
  check("real cancel: stopped after the first progress, no process and no file left", ended === "stopped" && (process.platform === "win32" || await until(() => !running().length, 10000)) && !left.length, { ended, seen, left });
}

await removeTmp(tmp);
console.log(`\n${failures() ? failures() + " FAILED" : "all passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
process.exit(failures() ? 1 : 0);
