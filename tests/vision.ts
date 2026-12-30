// AI vision ops: auto_reframe, remove_background, track_to (+ path smoothing, caching, missing-tool errors).
// The Python helper is replaced by a fake `uv` (AGENTCUT_UV) returning known tracks and a real alpha matte, so pixel checks
// are exact and the suite runs offline. AGENTCUT_TEST_VISION=1 also runs the real helper through uv (downloads packages, and the
// models unless AGENTCUT_TEST_VISION_MODELS names a dir laid out as <name>/<name>.onnx to copy into its own cache: scripts/test-models.ts
// fills one, and a model missing there or differing from its pin fails the real rows instead of being downloaded); with
// AGENTCUT_TEST_VISION_FACE=<image or video with one face> it also checks that the face branch finds it. Without the flag a SKIPPED line lists the rows.
// Run: bun tests/vision.ts [--keep]          (needs ffmpeg on PATH)
import { ARGS, fakeBin, fakePath, writeFake } from "./fake-bin.ts";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync as lstat, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync as symlink, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve as resolvePath } from "node:path";
import { applyLatest, check, CLI_TS, cliEnv, clipOf, failures, ff, isAlive, makeTmp, probeValue, removeTmp, settled, sleep, undoLatest } from "./harness.ts";

const tmp = makeTmp("vision");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
// this suite's rows are about vision requests and prepare, not concurrency: a write reads the project's revision (info) and applies at it
const V = await import("../src/vision.ts");
const M = await import("../src/model.ts");
const { hashFile, withHashes } = await import("../src/file-hash.ts"); // the job builders are synchronous: a file they key is hashed first
const A = await import("../src/anim.ts");

const t0 = performance.now();
const near = (a: unknown, b: number, eps = 1e-3) => typeof a === "number" && Math.abs(a - b) < eps;
/** RGB of the pixel (x, y) in an image file */
function px(img: string, x: number, y: number): number[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", img, "-vf", `crop=1:1:${x}:${y}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [...r.stdout];
}
const isColor = (p: number[], c: number[], tol = 40) => p.length === 3 && p.every((v, i) => Math.abs(v - c[i]) < tol);

const m = join(tmp, "media");
mkdirSync(m);
console.log("media ->", tmp);
// left half red, right half blue, 16:9, 4 s
ff("-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=4", "-vf", "drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill", "-pix_fmt", "yuv420p", join(m, "rb.mp4"));
ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=320x180:r=30:d=2", "-pix_fmt", "yuv420p", join(m, "green.mp4"));
ff("-f", "lavfi", "-i", "color=c=gray:s=640x360", "-frames:v", "1", join(m, "still.png"));
ff("-f", "lavfi", "-i", "color=c=gray:s=640x360:r=30:d=2", "-pix_fmt", "yuv420p", join(m, "empty.mp4"));

// ---------------------------------------------------------------- fake uv
const calls = join(tmp, "calls.log");
const fake = fakePath(join(tmp, "fake-uv"));
writeFake(fake, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
if (process.argv.at(-1) === "pass") process.exit(process.env.FAKE_NO_PACKAGES ? 1 : 0); // the probe for installed packages
const job = JSON.parse(process.argv.at(-1));
appendFileSync(${JSON.stringify(calls)}, job.cmd + "\\n");
if (process.env.FAKE_JOB_LOG) appendFileSync(process.env.FAKE_JOB_LOG, JSON.stringify(job) + "\\n");
const n = job.fps ? Math.max(2, Math.round((job.duration ?? 4) * job.fps)) : 1;
const ts = Array.from({ length: n }, (_, i) => +((job.start ?? 0) + i / (job.fps ?? 6)).toFixed(4));
let out;
if (job.cmd === "subject" && job.path.includes("empty")) out = { samples: [] };
else if (job.cmd === "subject" && process.env.FAKE_SUBJECT) { // a scenario: what the detector reports for every sample
  const sc = process.env.FAKE_SUBJECT, face = (score, faces = 1) => ({ kind: "face", x: 0.5, y: 0.5, w: 0.2, h: 0.3, score, faces });
  out = { samples: ts.map((t, i) => ({ t, ...(sc === "faces" ? face(0.95) : sc === "mixed" ? (i < n / 2 ? face(0.95) : { kind: "saliency", x: 0.5, y: 0.5, score: 0.5 })
    : sc === "low" ? face(i === 2 ? 0.62 : 0.95) : sc === "several" ? face(0.95, i === 1 ? 3 : 1) : sc === "saliency" ? { kind: "saliency", x: 0.5, y: 0.5, score: 0.5 } : { kind: "none", score: 0 }) })) };
}
else if (job.cmd === "subject" && process.env.FAKE_SHOTS) { // FAKE_SHOTS = {cuts: [source s], x: [subject x of each shot, null = nothing found]}
  const s = JSON.parse(process.env.FAKE_SHOTS), shot = (t) => s.cuts.filter((c) => t + 0.5 / job.fps > c + 1e-6).length;
  out = { cuts: s.cuts, samples: ts.map((t) => s.x[shot(t)] === null ? { t, kind: "none", score: 0 } : { t, x: s.x[shot(t)], y: 0.5, w: 0.2, h: 0.3, kind: "face", score: 1, faces: 1 }) };
}
else if (job.cmd === "subject" && n === 1) out = { samples: [{ t: 0, x: 0.8, y: 0.5, kind: "face", score: 1, faces: 1 }] };
else if (job.cmd === "subject") // subject walks 0.1 -> 0.9 with jitter, one outlier and one empty sample
  out = { samples: ts.map((t, i) => i === 3 ? { t, kind: "none", score: 0 }
    : { t, x: i === 6 ? 0.02 : 0.1 + (0.8 * i) / (n - 1) + (i % 2 ? 0.02 : -0.02), y: 0.5, kind: "saliency", score: 0.5 }) };
else if (job.cmd === "track" && process.env.FAKE_SHOTS) { // FAKE_SHOTS = {cuts: [source s]}: as the helper, only the samples of the shot on screen at job.shown; x names the sample
  const s = JSON.parse(process.env.FAKE_SHOTS), k = s.cuts.filter((c) => c < job.shown).length;
  const shot = (i) => s.cuts.filter((c) => i >= Math.floor((c - job.start) * job.fps + 0.5)).length;
  out = { shot: [s.cuts[k - 1] ?? null, s.cuts[k] ?? null], samples: ts.map((t, i) => ({ t, x: 0.25 + 0.01 * i, y: 0.5, w: job.box[2], h: job.box[3], ok: true })).filter((_, i) => shot(i) === k) };
}
else if (job.cmd === "track") // box centre moves linearly from x 0.25 to 0.75 over the range, y fixed 0.5
  out = { samples: ts.map((t, i) => ({ t, x: 0.25 + (0.5 * i) / (n - 1), y: 0.5, w: job.box[2], h: job.box[3], ok: i !== 2 })) };
else if (job.cmd === "separate") { // stems: voice is silence, music is the source, so a mix shows which stem it read
  if (process.env.FAKE_HANG) { (await import("node:fs")).writeFileSync(process.env.FAKE_HANG, ""); await new Promise((r) => setInterval(r, 1000)); }
  for (const [out, gain] of [[job.out, 0], [job.out_music, 1]]) {
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-map", "0:a:0", "-af", "aresample=44100,volume=" + gain, "-ac", "2", "-c:a", "flac", "-f", "flac", out], { encoding: "utf8" });
    if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
  }
  out = { samples: 1 };
}
else { // matte: source with its LEFT half transparent
  const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
  const enc = job.kind === "image" ? ["-frames:v", "1", "-f", "image2", "-c:v", "png"] : ["-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov"];
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, ...enc, job.out], { encoding: "utf8" });
  if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
  out = { out: job.out, frames: 1 };
}
process.stdout.write(JSON.stringify(out));
`);
process.env.AGENTCUT_UV = fake;
/** a model file as the matte models dir holds it: <cache>/models/<name>/<name>.onnx (the content is never read by the fake uv) */
const modelFile = (name: string) => join(process.env.AGENTCUT_CACHE!, "models", name, `${name}.onnx`);
const seedModel = (name: string) => { mkdirSync(join(process.env.AGENTCUT_CACHE!, "models", name), { recursive: true }); writeFileSync(modelFile(name), ""); };
const FACE = "face_detection_yunet_2023mar";
for (const name of ["u2netp", "u2net", FACE, ...V.STEM_MODELS.map((x) => x.name)]) seedModel(name); // the models the suite's mattes and subject analyses use are cached
/** a model that is not an ONNX file, where the product keeps it */
const seedModel2 = (name: string) => { mkdirSync(join(V.modelFile(name), ".."), { recursive: true }); writeFileSync(V.modelFile(name), ""); };
/** the face model in another user cache dir (an empty file: the fake uv never reads it) */
const seedFaceIn = (cache: string) => { mkdirSync(join(cache, "models", FACE), { recursive: true }); writeFileSync(join(cache, "models", FACE, `${FACE}.onnx`), ""); };
const nCalls =(cmd?: string) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((l) => l && (!cmd || l === cmd)).length : 0);

// ---------------------------------------------------------------- pure path helpers
console.log("smoothPath / simplify");
{
  const ts = Array.from({ length: 41 }, (_, i) => i / 10);
  const noisy = ts.map((t, i) => 0.5 + (i % 2 ? 0.05 : -0.05));
  const sm = V.smoothPath(ts, noisy, 0.5);
  const span = (v: number[]) => Math.max(...v) - Math.min(...v);
  check("jitter removed (0.1 peak-to-peak -> < 0.01, ends included)", span(sm) < 0.01, span(sm));
  const spike = ts.map((_, i) => (i === 20 ? 1 : 0.3));
  check("median kills a one-sample outlier", V.smoothPath(ts, spike, 0).every((v) => near(v, 0.3)));
  const gap = V.smoothPath([0, 1, 2, 3], [0.2, undefined, undefined, 0.8], 0);
  check("gaps interpolate", near(gap[1], 0.4) && near(gap[2], 0.6), gap);
  check("no detections -> centre", V.smoothPath([0, 1], [undefined, undefined], 0.5).every((v) => v === 0.5));
  const lin = ts.map((t) => t / 4), keep = V.simplify(ts, [lin], 0.001);
  check("simplify: straight line -> 2 points", keep.length === 2 && keep[0] === 0 && keep[1] === 40, keep);
  const vee = ts.map((t) => Math.abs(t - 2)), kv = V.simplify(ts, [vee], 0.001);
  check("simplify: keeps the corner", kv.length === 3 && kv[1] === 20, kv);
}

// ---------------------------------------------------------------- auto_reframe
console.log("auto_reframe");
const P = join(tmp, "reel");
api.create(P, { preset: "reels" });
const apply = async (proj: string, ops: any[]) => (await applyLatest(proj, ops)).results;
async function fails(proj: string, ops: any[], code: string, name: string) {
  try { await apply(proj, ops); check(name, false, "no error"); }
  catch (e: any) { check(name, e.code === code && !!e.hint, { code: e.code, message: e.message, hint: e.hint }); }
}
/** apply, then prepare when the batch recorded vision requests; returns the op results after prepare */
async function applyPrep(proj: string, ops: any[], allowDownload = false) {
  const r = await applyLatest(proj, ops);
  if (!r.results.some((x: any) => x.pending)) return r.results;
  const pr = await api.prepare(proj, { allowDownload });
  return r.results.map((x: any) => (x.pending ? pr.applied.find((y: any) => y.op === x.op && y.id === x.id) ?? x : x));
}
async function prepFails(proj: string, ops: any[], code: string, name: string, words: string[] = []) {
  await apply(proj, ops);
  try { await api.prepare(proj); check(name, false, "no error"); }
  catch (e: any) { check(name, e.code === code && !!e.hint && words.every((w) => `${e.message} ${e.hint}`.includes(w)), { code: e.code, message: e.message, hint: e.hint }); }
  await undoLatest(proj);
}

await apply(P, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }]);
const t1 = performance.now(), a1: any = await applyLatest(P, [{ op: "auto_reframe", id: "vid1" }]);
check("apply only records the request (no helper run, pending + hint)", a1.results[0].pending === true && a1.prepare_needed && nCalls() === 0 && (await clipOf(P, "vid1")).pending?.auto_reframe && !(await clipOf(P, "vid1")).keyframes, a1);
check("apply stays fast", performance.now() - t1 < 1000, performance.now() - t1);
const nf: any = await api.frame(P, 0.05, { scale: 0.25 }).catch((e) => e);
check("preview before prepare -> not_prepared with prepare hint", nf.code === "not_prepared" && /prepare/.test(nf.hint) && nf.details?.pending?.[0] === "auto_reframe vid1", nf);
check("prepare status lists the missing analysis", (await api.prepareStatus(P) as any).missing[0]?.kind === "subject", await api.prepareStatus(P));
const prog: number[] = [], pr1: any = await api.prepare(P, { progress: (d, n) => prog.push(d / n) });
const r1 = pr1.applied[0];
check("prepare computes, applies and clears pending (progress reaches 1)", pr1.computed.length === 1 && pr1.computed[0].cached === false && !(await clipOf(P, "vid1")).pending && prog.at(-1) === 1, { pr1, prog });
const fx = (await clipOf(P, "vid1")).keyframes?.focus_x;
check("writes focus_x keyframes (9:16 pans horizontally only)", Array.isArray(fx) && fx.length >= 2 && !(await clipOf(P, "vid1")).keyframes.focus_y, (await clipOf(P, "vid1")));
// 640x360 into 1080x1920: the cover picture is 3413 px wide, seen through a 1080 px view. The view can centre a point from 540 to 2873 px: focus 0.1582..0.8418
const lo = 540 / 3413, hi = 1 - lo;
check("focus stays in the reachable range and moves right", fx && fx.every((k: any) => k[1] >= lo - 1e-3 && k[1] <= hi + 1e-3) && fx.at(-1)[1] > fx[0][1] + 0.5, fx);
// the subject walks 0.1 -> 0.9 (sample 12 of 24 at 0.1 + 0.8 * 12 / 23): focus is that source point, clamped at both ends
check("focus is the subject's source point (clamped to the reachable range at the ends)", near(fx[0][1], lo, 2e-3) && near(fx.at(-1)[1], hi, 2e-3) && near(A.kfValue(fx, 2), 0.1 + (0.8 * 12) / 23, 0.03), { fx, mid: A.kfValue(fx, 2) });
const steps = fx ? fx.slice(1).map((k: any, i: number) => (k[1] - fx[i][1]) / (k[0] - fx[i][0])) : [];
check("smooth: no backwards steps (jitter gone)", steps.every((s: number) => s >= -1e-6), steps);
check("result reports samples", r1.samples === 24 && nCalls("subject") === 1, r1);
const r2 = (await apply(P, [{ op: "auto_reframe", id: "vid1" }]))[0];
check("cached analysis applies at once in apply_ops (no pending)", !r2.pending && r2.samples === 24 && nCalls("subject") === 1, r2);
check("prepare with nothing pending is a no-op", (await api.prepare(P)).computed.length === 0 && nCalls("subject") === 1);
await applyPrep(P, [{ op: "auto_reframe", id: "vid1", fps: 4 }]);
check("other params -> new analysis", nCalls("subject") === 2);

// analyze_subject with a project fills that project's cache; auto_reframe on a clip covering the same range at the same fps reuses it.
// Without a project it fills the user cache and leaves every project cache alone.
{
  const subjFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("subject-")).sort() : []);
  const userVision = join(process.env.AGENTCUT_CACHE!, "vision"), rbPath = join(m, "rb.mp4"), stillPath = join(m, "still.png");
  const S = join(tmp, "reel-subject"), S2 = join(tmp, "reel-subject-none"), pcache = (root: string) => join(root, ".agentcut", "cache");
  api.create(S, { preset: "reels" });
  api.create(S2, { preset: "reels" });
  await apply(S, [{ op: "add_clip", track: "main", src: stillPath, duration: 2 }, { op: "add_clip", track: "main", src: rbPath }]);
  const u0 = subjFiles(userVision), c0 = nCalls("subject");
  const sv: any = await api.analyze.subject(rbPath, 6, false, S), si: any = await api.analyze.subject(stillPath, undefined, false, S);
  check("project: analyze_subject computes into the project's cache and leaves the user cache alone",
    sv.cached === false && si.cached === false && nCalls("subject") === c0 + 2 && subjFiles(pcache(S)).length === 2 && subjFiles(userVision).join() === u0.join(), { sv: sv.cached, si: si.cached, project: subjFiles(pcache(S)), user: subjFiles(userVision) });
  const rf = await apply(S, [{ op: "auto_reframe", id: "img1" }, { op: "auto_reframe", id: "vid1" }]);
  check("project: auto_reframe on the still and on the whole video at in 0 applies at once, reusing the analyses",
    rf.every((r: any) => !r.pending) && rf[0].samples === 1 && rf[1].samples === sv.samples.length && nCalls("subject") === c0 + 2, { rf, calls: nCalls("subject") - c0 });
  const st: any = await api.prepareStatus(S), pp: any = await api.prepare(S);
  check("project: nothing is missing and prepare computes nothing", st.missing.length === 0 && pp.computed.length === 0 && nCalls("subject") === c0 + 2, { st, pp });
  const none: any = await api.analyze.subject(rbPath, 6);
  check("no project: analyze_subject computes into the user cache and creates no project cache",
    none.cached === false && nCalls("subject") === c0 + 3 && subjFiles(userVision).length === u0.length + 1 && !existsSync(pcache(S2)) && subjFiles(pcache(S)).length === 2, { none: none.cached, user: subjFiles(userVision), s2: existsSync(pcache(S2)) });
  const noProj = await api.analyze.subject(rbPath, 6, false, join(tmp, "no-such-project")).catch((e) => e);
  check("a project that does not exist -> no_project, helper not run", noProj.code === "no_project" && nCalls("subject") === c0 + 3, noProj.code);

  // CLI (a child, fake uv): -p, the nearest project.json and no project at all
  const cli = CLI_TS, S3 = join(tmp, "reel-subject-cli"), sub = join(S3, "sub"), outside = join(tmp, "outside-any-project");
  api.create(S3, { preset: "reels" });
  mkdirSync(sub);
  mkdirSync(outside);
  const runRaw = (cwd: string, fps: string, envProject: string | undefined, ...a: string[]) => {
    const e: Record<string, string | undefined> = { ...process.env };
    delete e.AGENTCUT_PROJECT;
    if (envProject) e.AGENTCUT_PROJECT = envProject;
    const r = spawnSync(process.execPath, ["--no-install", cli, "subject", rbPath, "--fps", fps, ...a], { cwd, encoding: "utf8", env: e as NodeJS.ProcessEnv });
    return { status: r.status, json: JSON.parse(r.stdout || "{}") };
  };
  const run = (cwd: string, fps: string, ...a: string[]) => runRaw(cwd, fps, undefined, ...a).json;
  const k0 = nCalls("subject"), u1 = subjFiles(userVision), cp = run(outside, "6", "-p", S3);
  check("CLI subject -p <project>: computed into that project's cache, user cache unchanged",
    cp.ok === true && cp.cached === false && nCalls("subject") === k0 + 1 && subjFiles(pcache(S3)).length === 1 && subjFiles(userVision).join() === u1.join(), { cp, project: subjFiles(pcache(S3)) });
  const cn = run(sub, "6");
  check("CLI subject with no -p inside a project folder uses the nearest project.json: same project cache, cached", cn.ok === true && cn.cached === true && nCalls("subject") === k0 + 1, cn);
  // an explicit project that is not one fails closed: no_project, non-zero exit, nothing computed or written
  const bare = join(tmp, "folder-without-project"), u2 = subjFiles(userVision), k1 = nCalls("subject");
  mkdirSync(bare);
  const bp = runRaw(outside, "4", undefined, "-p", bare), be = runRaw(outside, "4", bare);
  check("CLI subject -p <folder without a project> or $AGENTCUT_PROJECT naming one: no_project, non-zero exit, helper not run, nothing written to either cache",
    [bp, be].every((x) => x.status !== 0 && x.json.ok === false && x.json.error?.code === "no_project") && nCalls("subject") === k1 && subjFiles(userVision).join() === u2.join() && !existsSync(pcache(bare)), { bp, be, user: subjFiles(userVision) });
  const cu = run(outside, "5");
  check("CLI subject outside any project: computed into the user cache, no project cache created",
    cu.ok === true && cu.cached === false && nCalls("subject") === k0 + 2 && subjFiles(userVision).length === u1.length + 1 && !existsSync(pcache(outside)) && subjFiles(pcache(S3)).length === 1, { cu, user: subjFiles(userVision) });
}

const f0 = await api.frame(P, 0.05, { scale: 0.25, out: join(tmp, "rf0.png") });
const f1 = await api.frame(P, 3.9, { scale: 0.25, out: join(tmp, "rf1.png") });
check("render follows: start shows the left (red) side", isColor(px(f0.image, 135, 240), [255, 0, 0]), px(f0.image, 135, 240));
check("render follows: end shows the right (blue) side", isColor(px(f1.image, 135, 240), [0, 0, 255]), px(f1.image, 135, 240));

// focus is the source point the view centres on: the red/blue edge sits at source x 0.5 = 1706.5 px of the 3413 px cover picture; the view starts at
// clamp(focus * 3413 - 540, 0, 2333), so the edge lands at 1706.5 - offset px of the 1080 px view (a quarter of that in the 0.25 scale frame)
{
  const F = join(tmp, "focus-pin"), edge = (focus: number) => (1706.5 - Math.min(2333, Math.max(0, focus * 3413 - 540))) / 4;
  api.create(F, { preset: "reels" });
  await apply(F, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4, focus: [0.4, 0.5] }]);
  const side = async (t: number, x: number) => px((await api.frame(F, t, { scale: 0.25, out: join(tmp, `fp-${t}.png`) })).image, x, 240);
  const e0 = edge(0.4); // 220
  check("static focus 0.4: the view centres source x 0.4 (the red/blue edge is 10 px either side of the expected place)", isColor(await side(0.05, Math.round(e0 - 10)), [255, 0, 0]) && isColor(await side(0.05, Math.round(e0 + 10)), [0, 0, 255]), { e0 });
  await apply(F, [{ op: "update_clip", id: "vid1", set: { focus: [0.5, 0.5], keyframes: { focus_x: [[0, 0.4], [4, 0.6]] } } }]);
  const e1 = edge(0.4 + (0.2 * 3.9) / 4); // 54
  check("animated focus 0.4 -> 0.6: the same place at the start", isColor(await side(0.05, Math.round(e0 - 10)), [255, 0, 0]) && isColor(await side(0.05, Math.round(e0 + 10)), [0, 0, 255]), { e0 });
  check("animated focus: at 3.9 s (focus 0.595) the edge has moved to the expected place", isColor(await side(3.9, Math.round(e1 - 10)), [255, 0, 0]) && isColor(await side(3.9, Math.round(e1 + 10)), [0, 0, 255]), { e1 });
}

// shot changes: the framing at any moment comes only from samples of the shot on screen, and changes on the new shot's first frame, never as a pan
{
  const S = join(tmp, "shots"), cached = await import("../src/ops-vision.ts");
  api.create(S, { preset: "reels" });
  // 640x360 into 1080x1920, so a subject x inside [0.158, 0.842] is the focus itself; `f` = the focus the renderer reads at frame j
  const f = (c: any, j: number) => A.kfValue(c.keyframes.focus_x, j / 30);
  const reframe = async (clip: Record<string, unknown>, shots: { cuts: number[]; x: (number | null)[] }, fps = 6) => {
    process.env.FAKE_SHOTS = JSON.stringify(shots);
    const added: any = (await apply(S, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), ...clip }]))[0];
    const res: any = (await applyPrep(S, [{ op: "auto_reframe", id: added.id, fps }]))[0];
    delete process.env.FAKE_SHOTS;
    return { res, c: await clipOf(S, added.id), id: added.id as string };
  };
  // shot changes at source 1.01 s and 2.5 s: the renderer's first frames of the new shots are 30 and 75
  const three = await reframe({ duration: 4 }, { cuts: [1.01, 2.5], x: [0.3, 0.7, 0.45] });
  const sides = [f(three.c, 0), f(three.c, 29), f(three.c, 30), f(three.c, 74), f(three.c, 75), f(three.c, 119)];
  check("shots: each shot holds its own subject up to its last frame and the framing jumps on the next one", sides.every((v, i) => near(v, [0.3, 0.3, 0.7, 0.7, 0.45, 0.45][i])), { sides, kfs: three.c.keyframes?.focus_x });
  // in 0.5 s at speed 2: source 1.01 s is clip-local 0.255 s (frame 8 is the first of the new shot), source 2.5 s is 1 s (frame 30)
  const fast = await reframe({ in: 0.5, duration: 1.5, speed: 2 }, { cuts: [1.01, 2.5], x: [0.3, 0.7, 0.45] });
  const quick = [f(fast.c, 7), f(fast.c, 8), f(fast.c, 29), f(fast.c, 30)];
  check("shots: with an in-point and speed the jumps land on the clip's own frames", quick.every((v, i) => near(v, [0.3, 0.7, 0.7, 0.45][i])), { quick, kfs: fast.c.keyframes?.focus_x });
  // a shot with no subject between two, and a shot shorter than the sample step (3.01-3.05 s, no sample)
  const blind = await reframe({ duration: 3.9 }, { cuts: [1.01, 2.01, 3.01, 3.05], x: [0.3, null, 0.7, 0.2, 0.6] });
  const bl = [f(blind.c, 29), f(blind.c, 30), f(blind.c, 59), f(blind.c, 60), f(blind.c, 90), f(blind.c, 92)];
  check("shots: a shot with nothing to follow is centred and said so, and one too short to be sampled keeps the framing before it",
    bl.every((v, i) => near(v, [0.3, 0.5, 0.5, 0.7, 0.7, 0.6][i])) && blind.res.warnings?.some((w: string) => /1 of 4 shots: it is centred/.test(w)), { bl, warnings: blind.res.warnings });
  // no shot change on screen (none, or one after the clip ends): the path is the whole clip smoothed and thinned as one
  const one = await reframe({ duration: 2 }, { cuts: [], x: [0.3] }), past = await reframe({ duration: 2 }, { cuts: [3], x: [0.3, 0.7] });
  check("shots: a clip with no shot change on screen is framed as one, and a shot after its end has no part in it",
    JSON.stringify(past.c.keyframes) === JSON.stringify(one.c.keyframes) && one.c.keyframes.focus_x.every((k: any) => k.length === 2 && near(k[1], 0.3)) && past.res.samples === one.res.samples, { one: one.c, past: past.c });
  // a freeze frame shows one picture, whatever its source range goes through afterwards
  const still = await reframe({ duration: 3, freeze: true }, { cuts: [1.01], x: [0.3, 0.7] });
  check("shots: a freeze frame is framed on its picture alone", near(still.c.focus[0], 0.3) && !still.c.keyframes, { c: still.c, res: still.res });
  // the cached subject a layout check reads is the shot's own, on both sides of the change
  const doc = JSON.parse(readFileSync(join(S, "project.json"), "utf8")); for (const a of Object.values(doc.assets) as any[]) a.path = resolvePath(S, a.path);
  const sub = (await withHashes(() => cached.cachedSubject(S, doc, doc.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === three.id)))) as any;
  const cx = [29 / 30, 1].map((t) => { const s = sub.at(t); return s && s.box[0] + s.box[2] / 2; });
  check("shots: the cached subject either side of a change is that shot's own, framed at the centre", cx.every((v) => near(v, 540, 2)), { cx });
  // track_to without a box follows each shot's subject and jumps with it
  process.env.FAKE_SHOTS = JSON.stringify({ cuts: [1.01], x: [0.3, 0.7] });
  await apply(S, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2.2, id: "tt" }]);
  const at = (await api.info(S) as any).duration - 2.2;
  await applyPrep(S, [{ op: "add_clip", track: "text", text: "me", at, duration: 2.2, id: "tag" }, { op: "track_to", id: "tag", target: "tt" }]);
  delete process.env.FAKE_SHOTS;
  const tag = await clipOf(S, "tag"), tx = [0, 29, 30, 65].map((j) => A.kfValue(tag.keyframes.x, j / 30));
  // the target is not reframed: canvas x of source x is 540 + (x - 0.5) * 3413.33
  check("shots: track_to follows each shot's subject and jumps with the shot", tx.every((v, i) => near(v, 540 + ([0.3, 0.3, 0.7, 0.7][i] - 0.5) * (1920 * 16 / 9), 2)), { tx, kfs: tag.keyframes.x });
}

// track_to with a box: only the box's shot is tracked, the result names the rest, and the follower holds where the tracking started and ended
{
  const S = join(tmp, "box-shots");
  api.create(S, { preset: "youtube" });
  await apply(S, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4, id: "tv" },
    { op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: 0, duration: 4, id: "dot" }]);
  // source cuts at 1 s and 2.5 s; at 15 samples a second the cut at 2.5 s is exactly half a sample step after sample 37, which still pictures the shot before it
  process.env.FAKE_SHOTS = JSON.stringify({ cuts: [1, 2.5] });
  const r: any = (await applyPrep(S, [{ op: "track_to", id: "dot", target: "tv", box: [800, 400, 200, 200], at: 2 }]))[0];
  delete process.env.FAKE_SHOTS;
  const dot = await clipOf(S, "dot"), x = [0, 29, 30, 45, 74, 75, 119].map((j) => A.kfValue(dot.keyframes.x, j / 30)), at = (i: number) => (0.25 + 0.01 * i) * 1920;
  check("box shots: the follower holds where the tracking starts before the shot, follows inside it, and holds where it ends after it",
    near(x[0], at(15), 8) && near(x[1], at(15), 8) && near(x[2], at(15), 8) && near(x[3], at(22.5), 8) && near(x[4], at(37), 8) && near(x[5], at(37), 8) && near(x[6], at(37), 8), { x, kfs: dot.keyframes.x });
  check("box shots: the result names the stretches that are not tracked and what to do, and no sample of another shot",
    JSON.stringify(r.untracked) === JSON.stringify([{ start: 0, end: 1 }, { start: 2.5, end: 4 }]) && r.lost === 0 && r.samples === 23 && r.warnings?.length === 1 && /0-1 s and 2\.5-4 s.*split_clip id=dot.*track_to/.test(r.warnings[0]), r);
  // the warning's advice: split the follower at the shot change and track that part with a box in its shot
  const part: any = (await apply(S, [{ op: "split_clip", id: "dot", at: 2.5 }]))[0];
  process.env.FAKE_SHOTS = JSON.stringify({ cuts: [1, 2.5] });
  const again: any = (await applyPrep(S, [{ op: "track_to", id: part.right, target: "tv", box: [800, 400, 200, 200], at: 3 }]))[0];
  delete process.env.FAKE_SHOTS;
  check("box shots: the part split off at the shot change is tracked in its own shot", again.untracked === undefined && again.lost === 0 && again.samples > 0, { part, again });
  // a freeze frame shows one picture: the follower stays on the box, and nothing is tracked through frames that are never shown
  const before = nCalls("track");
  await apply(S, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2, freeze: true, id: "fz" }]);
  const at0 = (await api.info(S) as any).duration - 2;
  const z: any = (await applyPrep(S, [{ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: at0, duration: 2, id: "pin" }, { op: "track_to", id: "pin", target: "fz", box: [800, 400, 200, 200], at: at0 + 1 }]))[1];
  const pin = await clipOf(S, "pin");
  check("box on a freeze frame: the follower stays on the box and no tracker runs", nCalls("track") === before && !z.pending && pin.keyframes.x.every((k: any) => near(k[1], 900)) && pin.keyframes.y.every((k: any) => near(k[1], 500)), { z, kfs: pin.keyframes });
  // a focus animation moves the frozen picture: the follower moves with the point in the box
  const Z = join(tmp, "freeze-pan");
  api.create(Z, { preset: "reels" });
  await apply(Z, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2, freeze: true, id: "fz" }, { op: "set_keyframes", id: "fz", prop: "focus_x", keyframes: [[0, 0.4], [2, 0.6]] }]);
  await applyPrep(Z, [{ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: 0, duration: 2, id: "pin" }, { op: "track_to", id: "pin", target: "fz", box: [440, 860, 200, 200], at: 1 }]);
  const pan = await clipOf(Z, "pin"), px = [0, 0.5, 1, 1.5, 2].map((t) => A.kfValue(pan.keyframes.x, t)), shift = 0.1 * 1920 * 16 / 9;
  check("box on a freeze frame with a focus animation: the follower is on the box at 'at' and follows the pan", [540 + shift, 540 + shift / 2, 540, 540 - shift / 2, 540 - shift].every((x, i) => near(px[i], x, 3)), { px, kfs: pan.keyframes });
}

const ri = (await applyPrep(P, [{ op: "add_clip", track: "main", src: join(m, "still.png"), duration: 1 }, { op: "auto_reframe", id: "img1" }]))[1];
// subject at 0.8 of the 3413 px picture, inside the reachable range [0.1582, 0.8418]: focus = 0.8
check("image: one sample -> static focus, no keyframes", ri.samples === 1 && near((await clipOf(P, "img1")).focus[0], 0.8, 2e-3) && !(await clipOf(P, "img1")).keyframes, { ri, c: (await clipOf(P, "img1")) });
await apply(P, [{ op: "remove_clip", id: "img1" }]);
await prepFails(P, [{ op: "add_clip", track: "main", src: join(m, "empty.mp4"), duration: 1 }, { op: "auto_reframe", id: "vid2" }], "vision_failed", "no decoded frames -> vision_failed at prepare");
await fails(P, [{ op: "update_clip", id: "vid1", set: { fit: "contain" } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "fit contain -> unsupported");
await fails(P, [{ op: "update_clip", id: "vid1", set: { motion: "ken_burns" } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "animated clip -> unsupported");
await fails(P, [{ op: "add_clip", track: "text", text: "hi", at: 0, duration: 1 }, { op: "auto_reframe", id: "txt1" }], "bad_type", "text clip -> bad_type");
const Y = join(tmp, "yt");
api.create(Y, { preset: "youtube" });
await apply(Y, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }]);
await fails(Y, [{ op: "auto_reframe", id: "vid1" }], "nothing_to_do", "16:9 in 16:9 -> nothing_to_do");
await fails(P, [{ op: "auto_reframe", id: "vid1", axis: "z" }], "bad_value", "bad axis -> bad_value");
await fails(P, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "hflip" }] } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "auto_reframe on a clip with an hflip filter -> unsupported");
await fails(P, [{ op: "update_clip", id: "vid1", set: { filters: ["vflip"] } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "auto_reframe on a clip with a vflip filter (string form) -> unsupported");
await fails(P, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "stabilize" }] } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "auto_reframe on a clip with a stabilize filter -> unsupported");
await fails(P, [{ op: "update_clip", id: "vid1", set: { filters: ["stabilize"] } }, { op: "auto_reframe", id: "vid1" }], "unsupported", "auto_reframe on a clip with a stabilize filter (string form) -> unsupported");
writeFileSync(join(m, "anim.json"), JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 60, w: 640, h: 360, layers: [] }));
await fails(P, [{ op: "add_clip", track: "overlay", src: join(m, "anim.json"), type: "video", at: 0, duration: 1, id: "lv" }, { op: "auto_reframe", id: "lv" }], "bad_type", "auto_reframe over a video clip on a Lottie asset -> bad_type");

// files whose picture starts after the sound (4 s of the numbered picture: frame N in the luma bits of the top rows): an mpegts that starts at the sound (container start 1.4 s) and an mkv with the picture 1.4 s late
const lateTs = join(m, "late.ts"), lateMkv = join(m, "late.mkv");
for (const [file, late, mux] of [[lateTs, 0.54, ["-f", "mpegts"]], [lateMkv, 1.4, []]] as const)
  ff("-itsoffset", String(late), "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=25:d=4,format=yuv420p,geq=lum='if(lt(Y,15),255*bitand(floor(N/pow(2,floor(X/10))),1),128)':cb=128:cr=128", "-f", "lavfi", "-i", "sine=f=440:r=48000",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", ...mux, file);
// the same mpegts with a keyframe every second (lateTs has the one): a seek into it can land on a keyframe after its target
const keyTs = join(m, "key.ts");
const { inputSeek, preRoll } = await import("../src/media.ts");
ff("-itsoffset", "0.54", "-f", "lavfi", "-i", "color=c=gray:s=160x120:r=25:d=4,format=yuv420p,geq=lum='if(lt(Y,15),255*bitand(floor(N/pow(2,floor(X/10))),1),128)':cb=128:cr=128", "-f", "lavfi", "-i", "sine=f=440:r=48000",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-g", "25", "-x264-params", "keyint=25:min-keyint=25:scenecut=0", "-c:a", "aac", "-shortest", "-f", "mpegts", keyTs);
// the same numbered picture where a seek near the picture's start does not land: h264 with sound in an flv, mpeg4 with B-frames in an avi
const nsFlv = join(m, "ns.flv"), nsAvi = join(m, "ns.avi"), numbered = "color=c=gray:s=160x120:r=25:d=4,format=yuv420p,geq=lum='if(lt(Y,15),255*bitand(floor(N/pow(2,floor(X/10))),1),128)':cb=128:cr=128";
ff("-f", "lavfi", "-i", numbered, "-f", "lavfi", "-i", "sine=f=440:r=48000", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", nsFlv);
ff("-f", "lavfi", "-i", numbered, "-c:v", "mpeg4", "-bf", "2", "-q:v", "2", nsAvi);
{ // the job carries the container start the asset records, since the helper cannot learn it from a read that drops the sound
  const LP = join(tmp, "late-project");
  api.create(LP, { preset: "youtube" });
  process.env.FAKE_JOB_LOG = join(tmp, "late-jobs.jsonl");
  await applyPrep(LP, [{ op: "add_clip", track: "main", src: keyTs, in: 3, duration: 1, id: "late1" }, { op: "auto_reframe", id: "late1" }]).finally(() => { delete process.env.FAKE_JOB_LOG; });
  const sj = readFileSync(join(tmp, "late-jobs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((j) => j.cmd === "subject");
  const lp = (await api.probe(keyTs));
  check("a subject job carries the container start the asset records and seeks the asset's pre-roll before its in-point (an mpegts that starts at its sound, in 3 s)", lp.container_start > 1 && sj?.container_start === lp.container_start && sj?.seek > 0 && sj.seek === 3 - preRoll(lp as any, lp.fps), { job: sj, probe: lp.container_start });
}
{ // the job builder seeks by the picture's start the asset records: no seek near it (an flv at in 0), the pre-roll before the in-point past it (the mpegts above, whose picture starts 0.54 s after its sound, at in 2.5)
  const SP = join(tmp, "seek-project");
  api.create(SP, { preset: "youtube" });
  process.env.FAKE_JOB_LOG = join(tmp, "seek-jobs.jsonl");
  await applyPrep(SP, [{ op: "add_clip", track: "main", src: nsFlv, duration: 1, id: "near" }, { op: "auto_reframe", id: "near" },
    { op: "add_clip", track: "main", src: keyTs, in: 2.5, duration: 1, id: "past" }, { op: "auto_reframe", id: "past" }]).finally(() => { delete process.env.FAKE_JOB_LOG; });
  const jobs = readFileSync(join(tmp, "seek-jobs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((j) => j.cmd === "subject");
  const near = jobs.find((j) => j.path === nsFlv), past = jobs.find((j) => j.path === keyTs);
  const kp = (await api.probe(keyTs)), want = inputSeek(2.5, preRoll(kp as any, kp.fps), kp.video_start);
  check("a subject job seeks by the picture's start the asset records: none at in 0 of an flv, the pre-roll before the in-point at in 2.5 of an mpegts whose picture starts after its sound",
    near?.seek === null && typeof want === "number" && past?.seek === want, { near: near?.seek, past: past?.seek, want });
}

// ---------------------------------------------------------------- track_to
console.log("track_to");
await apply(Y, [{ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [40, 40], fill: "white", at: 1, duration: 2 }]);
const tr = (await applyPrep(Y, [{ op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], at: 1.5, fps: 10 }]))[0];
const sh = (await clipOf(Y, "shp1"));
await fails(Y, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "hflip" }] } }, { op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], at: 1.5 }], "unsupported", "track_to on a target with an hflip filter -> unsupported");
check("attached to the target at the same start", sh.attach_to === "vid1" && near(sh.offset, 1) && tr.lost === 1, { sh, tr });
// fake track: centre x 0.25 -> 0.75 of the source over the follower's 2 s; 1920 px canvas shows the whole frame
check("x keyframes map source -> canvas", near(sh.keyframes.x[0][1], 480, 0.6) && near(sh.keyframes.x.at(-1)[1], 1440, 0.6) && near(sh.keyframes.y[0][1], 540, 0.6), sh.keyframes);
check("keyframes thinned (straight path)", sh.keyframes.x.length <= 4, sh.keyframes.x.length);
await apply(Y, [{ op: "trim_clip", id: "vid1", trim_start: 0 }, { op: "update_clip", id: "vid1", set: { duration: 4 } }]);
await fails(Y, [{ op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], at: 3.5 }], "out_of_range", "'at' outside the overlap -> out_of_range");
await fails(Y, [{ op: "track_to", id: "shp1", target: "vid1", box: [10, 10] }], "bad_value", "box needs 4 numbers");
await fails(Y, [{ op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], tracker: "nope" }], "bad_value", "unknown tracker -> bad_value");
await fails(Y, [{ op: "track_to", id: "shp1", target: "shp1" }], "bad_value", "self-tracking -> bad_value");
await fails(Y, [{ op: "add_track", id: "mag", kind: "video", magnetic: true }, { op: "add_clip", track: "mag", type: "shape", shape: "circle", size: [40, 40], fill: "white", duration: 2, id: "shpm" }, { op: "track_to", id: "shpm", target: "vid1", box: [400, 400, 200, 200], at: 1.5 }], "attached_magnetic", "track_to on a follower of a magnetic track -> attached_magnetic");
await fails(Y, [{ op: "add_clip", track: "overlay", src: join(m, "still.png"), type: "video", at: 1, duration: 2, id: "stv" }, { op: "track_to", id: "shp1", target: "stv", box: [400, 400, 200, 200], at: 1.5 }], "bad_type", "track_to with a box over a video clip on an image -> bad_type");

// on a reframed (panning) target the follower must account for the moving crop window
// both pending in one batch (new reframe params): track_to waits for the reframe, prepare runs them in order
const both: any = await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { motion: null } }, { op: "auto_reframe", id: "vid1", fps: 5 },
  { op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: [20, 20], fill: "white", at: 0, duration: 4 },
  { op: "track_to", id: "shp1", target: "vid1", box: [500, 900, 100, 100], at: 2 }]);
check("track_to on a pending reframe waits for it", both.results[3].waiting_for === "auto_reframe vid1", both.results[3]);
process.env.FAKE_JOB_LOG = join(tmp, "track-jobs.jsonl");
const pb: any = await api.prepare(P).finally(() => { delete process.env.FAKE_JOB_LOG; });
check("prepare resolves the chain (reframe, then track)", pb.applied.map((x: any) => x.op).join() === "auto_reframe,track_to" && !(await clipOf(P, "shp1")).pending, pb);
{
  const v = (await clipOf(P, "vid1")), s = (await clipOf(P, "shp1"));
  // the view's offset in the 3413 px cover picture for a focus f: clamp(f * 3413 - 540, 0, 2333); the follower's x is the tracked point (u * 3413) minus that offset
  const full = Math.round(640 * (1920 / 360)), off = (T: number) => Math.min(full - 1080, Math.max(0, A.kfValue(v.keyframes.focus_x, T) * full - 1080 / 2));
  for (const T of [1, 3]) {
    const u = 0.25 + (0.5 * T * 15) / 59, want = u * full - off(T), got = A.kfValue(s.keyframes.x, T);
    check(`track_to on a reframed clip subtracts the pan (at ${T} s)`, near(got, want, 3), { got, want });
  }
  // the box drawn at 'at' = 2 s maps to source fractions through the focus at that time: x = (X + offset) / 3413, y = Y / 1920 (the picture fills the height)
  const job = readFileSync(join(tmp, "track-jobs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((j) => j.cmd === "track");
  const want = [(500 + off(2)) / full, 900 / 1920, 100 / full, 100 / 1920];
  check("track_to maps the box to the source through the focus at 'at'", Array.isArray(job?.box) && want.every((w, i) => near(job.box[i], w, 2e-4)), { box: job?.box, want });
}

// ---------------------------------------------------------------- remove_background
console.log("remove_background");
const B = join(tmp, "bg");
api.create(B, { preset: "720p" });
await apply(B, [
  { op: "add_clip", track: "main", src: join(m, "green.mp4"), duration: 2 },
  { op: "add_clip", track: "overlay", src: join(m, "rb.mp4"), at: 0, duration: 2 },
]);
const before = await api.frame(B, 1, { scale: 0.5, out: join(tmp, "rb-before.png") });
check("without matte the overlay covers the background", isColor(px(before.image, 40, 180), [255, 0, 0]));
const rb = (await apply(B, [{ op: "remove_background", id: "vid2" }]))[0];
check("remove_background only sets the field (pending, no helper run)", rb.pending === true && (await clipOf(B, "vid2")).remove_background === true && nCalls("matte") === 0, rb);
const nr: any = await api.render(B, { out: join(tmp, "bg0.mp4"), quality: "draft" }).catch((e) => e);
check("render before prepare -> not_prepared", nr.code === "not_prepared" && nr.details?.mattes?.[0] === "vid2" && !existsSync(join(tmp, "bg0.mp4")), nr);
const nrs: any = await api.render(B, { out: join(tmp, "bg0.png") }).catch((e) => e);
check("a still render before prepare -> not_prepared, no file", nrs.code === "not_prepared" && !existsSync(join(tmp, "bg0.png")), nrs);
const nrb: any = await api.render(B, { out: join(tmp, "bg1.png"), start: 99 }).catch((e) => e);
check("a bad start on an unprepared project -> bad_value, not not_prepared, no file", nrb.code === "bad_value" && !existsSync(join(tmp, "bg1.png")), nrb);
const pm: any = await api.prepare(B);
check("prepare writes the matte into the project cache dir", pm.computed[0]?.kind === "matte" && pm.computed[0].file.startsWith(join(B, ".agentcut", "cache")) && existsSync(pm.computed[0].file), pm);
check("prepared matte is reported by a repeated op", (await apply(B, [{ op: "remove_background", id: "vid2" }]))[0].matte === pm.computed[0].file);
const after = await api.frame(B, 1, { scale: 0.5, out: join(tmp, "rb-after.png") });
check("matte: transparent half shows the background", isColor(px(after.image, 40, 180), [0, 255, 0]), px(after.image, 40, 180));
check("matte: opaque half keeps the clip", isColor(px(after.image, 600, 180), [0, 0, 255]), px(after.image, 600, 180));
const mc = nCalls("matte");
const rend: any = await api.render(B, { out: join(tmp, "bg.mp4"), quality: "draft" });
check("render reuses the cached matte", nCalls("matte") === mc && rend.frames === 60, { calls: nCalls("matte"), rend });
await api.closeFrameCache(B); // its cached decoders hold the matte open, and Windows cannot remove an open file
await settled(() => rmSync(join(B, ".agentcut", "cache"), { recursive: true }));
const gone: any = await api.frame(B, 1, { scale: 0.5, out: join(tmp, "rb-again.png") }).catch((e) => e);
check("deleted cache -> preview fails fast, never computes", gone.code === "not_prepared" && nCalls("matte") === mc, gone);
await api.prepare(B);
check("prepare rebuilds a deleted matte", nCalls("matte") === mc + 1 && readdirSync(join(B, ".agentcut", "cache")).some((f) => f.startsWith("matte-")));
{ // the project cache dir as a link: prepare refuses it before the helper runs, and the target is unchanged (content, entries, mtimes)
  const t = join(tmp, "cache-link-target"), cacheD = join(B, ".agentcut", "cache");
  mkdirSync(t);
  writeFileSync(join(t, "keep.txt"), "keep");
  utimesSync(t, 1e9, 1e9);
  const snap = () => [".", ...readdirSync(t, { recursive: true }).map(String).sort()].map((e) => { const st = lstat(join(t, e)); return `${e}:${st.isSymbolicLink() ? "->" + readlinkSync(join(t, e)) : st.isDirectory() ? "/" + st.mtimeMs : readFileSync(join(t, e), "utf8")}`; }).join("\n");
  const was = snap(), calls = nCalls("matte");
  rmSync(cacheD, { recursive: true });
  symlink(t, cacheD);
  const lk: any = await api.prepare(B).catch((e) => e);
  check(".agentcut/cache as a link: prepare -> unsafe_path, the helper is not run, the target is unchanged", lk.code === "unsafe_path" && nCalls("matte") === calls && snap() === was, { code: lk.code, calls: nCalls("matte") - calls, now: snap() });
  unlinkSync(cacheD);
  await api.prepare(B);
}
await fails(B, [{ op: "remove_background", id: "vid2", model: "bogus" }], "bad_value", "unknown model -> bad_value");
const off = (await apply(B, [{ op: "remove_background", id: "vid2", off: true }]))[0];
check("off=true removes the field", off.remove_background === false && (await clipOf(B, "vid2")).remove_background === undefined);
{ // `_matte` has one owner: a hand-set one on a clip without remove_background is not drawn, at any nesting depth
  const mfile = join(B, ".agentcut", "cache", readdirSync(join(B, ".agentcut", "cache")).find((f) => f.startsWith("matte-"))!);
  await apply(B, [{ op: "update_clip", id: "vid2", set: { _matte: { path: mfile, w: 640, h: 360 } } }]);
  const hand = await api.frame(B, 1, { scale: 0.5, out: join(tmp, "rb-hand.png") });
  check("a hand-set _matte on a clip without remove_background is not drawn", isColor(px(hand.image, 40, 180), [255, 0, 0]), px(hand.image, 40, 180));
  const { attachPrepared } = await import("../src/ops-vision.ts");
  const stray = { path: mfile, w: 1, h: 1 };
  const tl: any = structuredClone((await api.info(B, "json")).timeline);
  tl.tracks[0].clips[0].tracks = [{ id: "n", clips: [{ id: "nested", type: "video", asset: tl.tracks[0].clips[0].asset, _matte: stray }] }];
  tl.tracks[0].clips[0].type = "compound";
  tl.tracks[0].clips[0]._matte = stray;
  const got: any = attachPrepared(tl, B);
  check("attachPrepared drops a hand-set _matte on a compound and on a clip nested in it", got.tracks[0].clips[0]._matte === undefined && got.tracks[0].clips[0].tracks[0].clips[0]._matte === undefined);
}
const ex = await api.exportTimeline(B, { out: join(tmp, "x.fcpxml") }).catch((e: any) => e);
await apply(B, [{ op: "remove_background", id: "vid2" }]);
const ex2: any = await api.exportTimeline(B, { out: join(tmp, "x.fcpxml") });
check("interchange export reports background removal as skipped", JSON.stringify(ex2.skipped).includes("background removal") && !JSON.stringify(ex.skipped ?? "").includes("background removal"), ex2.skipped);

// audio-only outputs need no prepared analysis; video outputs still fail fast
console.log("audio-only render vs not_prepared");
ff("-f", "lavfi", "-i", "sine=frequency=440:duration=2", join(m, "tone.wav"));
const AO = join(tmp, "audio-only");
api.create(AO, { preset: "reels" });
await apply(AO, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }, { op: "add_clip", track: "music", src: join(m, "tone.wav"), duration: 2 }]);
await apply(AO, [{ op: "auto_reframe", id: "vid1" }]);
check("audio-only: pending reframe recorded", !!(await clipOf(AO, "vid1")).pending?.auto_reframe);
const wavP: any = await api.render(AO, { out: join(tmp, "pend.wav") }).catch((e: any) => e);
check("audio-only: render -o .wav with a pending reframe succeeds", wavP.audio_only === true && existsSync(join(tmp, "pend.wav")) && wavP.size_bytes > 0, wavP);
const vidP: any = await api.render(AO, { out: join(tmp, "pend.mp4"), quality: "draft" }).catch((e: any) => e);
check("audio-only: video render with the pending reframe still fails not_prepared", vidP.code === "not_prepared" && vidP.details?.pending?.[0] === "auto_reframe vid1" && !existsSync(join(tmp, "pend.mp4")), vidP);
await apply(B, [{ op: "remove_background", id: "vid2" }]);
rmSync(join(B, ".agentcut", "cache"), { recursive: true, force: true });
const wavM: any = await api.render(B, { out: join(tmp, "matte.wav") }).catch((e: any) => e);
check("audio-only: render -o .wav with a missing matte succeeds", wavM.audio_only === true && existsSync(join(tmp, "matte.wav")), wavM);
await api.prepare(B);

// pending reframe / track in interchange export: listed in skipped per clip
console.log("interchange export vs pending");
const EP = join(tmp, "export-pending");
api.create(EP, { preset: "reels" });
await apply(EP, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 },
  { op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [40, 40], fill: "white", at: 0, duration: 4 }]);
await apply(EP, [{ op: "auto_reframe", id: "vid1" }, { op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], at: 1 }]);
check("export-pending: both clips carry pending requests", !!(await clipOf(EP, "vid1")).pending?.auto_reframe && !!(await clipOf(EP, "shp1")).pending?.track_to, [(await clipOf(EP, "vid1")).pending, (await clipOf(EP, "shp1")).pending]);
for (const ext of ["fcpxml", "otio"]) {
  const e: any = await api.exportTimeline(EP, { out: join(tmp, `pending.${ext}`) }).catch((x: any) => x);
  const mine = (id: string) => (e.skipped ?? []).filter((s: any) => s.id === id && s.type === "pending");
  check(`export-pending (${ext}): auto_reframe listed once for vid1`, mine("vid1").length === 1 && /auto_reframe/.test(mine("vid1")[0].reason), e.skipped ?? e);
  check(`export-pending (${ext}): track_to listed once for shp1`, mine("shp1").length === 1 && /track_to/.test(mine("shp1")[0].reason), e.skipped ?? e);
}
await api.prepare(EP);
const eDone: any = await api.exportTimeline(EP, { out: join(tmp, "prepared.fcpxml") });
check("export-pending: nothing pending after prepare", !JSON.stringify(eDone.skipped).includes("pending"), eDone.skipped);

// ---------------------------------------------------------------- separate_audio
console.log("separate_audio");
{
  ff("-f", "lavfi", "-i", "color=c=gray:s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", join(m, "av.mp4"));
  const S = join(tmp, "stems");
  api.create(S, { preset: "reels" });
  await apply(S, [{ op: "add_clip", track: "music", src: join(m, "tone.wav"), duration: 2 }, { op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }]);
  const peak = async (out: string) => { const r: any = await api.render(S, { out: join(tmp, out) }); return { r, max: Math.max(...pcmAbs(r.output)) }; };
  const pcmAbs = (f: string) => { const b = spawnSync("ffmpeg", ["-v", "error", "-i", f, "-f", "f32le", "-"]).stdout; return [...new Float32Array(b.buffer, b.byteOffset, b.length / 4)].map(Math.abs); };
  const sp = (await apply(S, [{ op: "separate_audio", id: "aud1", stem: "voice" }]))[0];
  check("separate_audio sets the field and records nothing else (pending, no helper run)", sp.pending === true && (await clipOf(S, "aud1")).stem === "voice" && nCalls("separate") === 0, sp);
  const np: any = await api.render(S, { out: join(tmp, "stem0.wav") }).catch((e) => e);
  check("audio-only render before prepare -> not_prepared naming the stems, no file", np.code === "not_prepared" && np.details?.stems?.[0] === "aud1" && !existsSync(join(tmp, "stem0.wav")), np);
  await apply(S, [{ op: "update_track", id: "music", set: { muted: true } }]);
  const mutedR: any = await api.render(S, { out: join(tmp, "stem-muted.wav") }).catch((e) => e);
  check("a stem the mix does not play (its track muted) does not block the render", mutedR.audio_only === true, mutedR.code ?? mutedR);
  await apply(S, [{ op: "update_track", id: "music", set: { muted: false } }]);
  const ac: any = await api.audioCheck(S).catch((e) => e);
  check("audio_check before prepare -> not_prepared", ac.code === "not_prepared" && ac.details?.stems?.[0] === "aud1", ac);
  const ps: any = await api.prepareStatus(S);
  check("prepare status lists the stems job", ps.ready === false && ps.missing[0]?.kind === "stems" && ps.models_to_download.length === 0, ps);
  const keep = process.env.AGENTCUT_CACHE;
  process.env.AGENTCUT_CACHE = join(tmp, "no-models");
  try {
    const nm: any = await api.prepareStatus(S), gate: any = await api.prepare(S).catch((e) => e);
    check("with no models cached: status lists both stem models (39 MB each) and prepare refuses with model_not_cached, running nothing",
      nm.models_to_download.map((x: any) => `${x.model}:${x.approx_mb}`).join() === "spleeter_2stems_vocals:39.32,spleeter_2stems_accompaniment:39.32" && gate.code === "model_not_cached" && nCalls("separate") === 0, { nm, gate: gate.code });
  } finally { process.env.AGENTCUT_CACHE = keep; }
  const pr: any = await api.prepare(S);
  const files = readdirSync(join(S, ".agentcut", "cache")).filter((f) => f.startsWith("stems-")).sort();
  check("prepare writes both stems into the project cache in one helper run", pr.computed[0]?.kind === "stems" && nCalls("separate") === 1 && files.length === 2 && files[0].endsWith(".music.flac") && files[1].endsWith(".voice.flac"), { pr, files });
  const v = await peak("stem-voice.wav");
  check("the mix plays the voice stem (the fake's voice is silence)", v.r.audio_only === true && v.max < 1e-4, v.max);
  await apply(S, [{ op: "separate_audio", id: "aud1", stem: "music" }]);
  const mu = await peak("stem-music.wav");
  check("stem music plays the music stem, from the same cached run", mu.max > 0.1 && nCalls("separate") === 1, mu.max);
  await api.cache.prune(S);
  check("cache prune keeps both stems of a clip that uses one", readdirSync(join(S, ".agentcut", "cache")).filter((f) => f.startsWith("stems-")).length === 2);
  await fails(S, [{ op: "separate_audio", id: "aud1", stem: "vocals" }], "bad_value", "separate_audio: an unknown stem -> bad_value");
  await fails(S, [{ op: "separate_audio", id: "vid1", stem: "voice" }], "no_audio", "separate_audio on a video with no sound -> no_audio");
  await fails(S, [{ op: "update_clip", id: "aud1", set: { stem: "vocals" } }], "validation_failed", "update_clip stem: an unknown stem is a validation error");
  const off = (await apply(S, [{ op: "separate_audio", id: "aud1", off: true }]))[0];
  check("off=true removes the field", off.stem === false && (await clipOf(S, "aud1")).stem === undefined, off);
  // a video's stem moves with its sound: detach_audio carries it to the audio clip, separate_audio on the video then sets the audio clip, attach_audio brings it back
  await apply(S, [{ op: "add_clip", track: "main", src: join(m, "av.mp4"), duration: 2 }, { op: "update_clip", id: "vid2", set: { stem: "voice" } }, { op: "detach_audio", id: "vid2" }]);
  const det = (await api.info(S, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "audio" && c.attach_to === "vid2");
  check("detach_audio moves stem to the audio clip", det?.stem === "voice" && (await clipOf(S, "vid2")).stem === undefined, det);
  const via = (await apply(S, [{ op: "separate_audio", id: "vid2", stem: "music" }]))[0];
  check("separate_audio on a video with detached audio sets its audio clip", via.ids?.[0] === det.id && (await clipOf(S, det.id)).stem === "music" && (await clipOf(S, "vid2")).stem === undefined, via);
  await apply(S, [{ op: "attach_audio", id: "vid2" }]);
  check("attach_audio brings stem back to the video", (await clipOf(S, "vid2")).stem === "music");
  const ex: any = await api.exportTimeline(S, { out: join(tmp, "stems.fcpxml") });
  check("interchange export reports the stem as skipped", JSON.stringify(ex.skipped).includes("voice/music separation"), ex.skipped);
  // cuts in a stem clip are joins like any other: the stem file is read at the pieces' times, faded at each join, closed up on a free track and restored
  {
    const J = join(tmp, "stem-joins"), src = join(m, "quarter.wav");
    ff("-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*200*t):s=48000:d=4", src);
    api.create(J, { preset: "reels" });
    await apply(J, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "voice", src, id: "s", duration: 3 }, { op: "separate_audio", id: "s", stem: "music" }]);
    await api.prepare(J);
    const mix = async (out: string) => { const r: any = await api.render(J, { out: join(tmp, out) }); const b = spawnSync("ffmpeg", ["-v", "error", "-i", r.output, "-ac", "1", "-f", "f32le", "-"]).stdout; return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
    const click = (x: Float32Array, a: number, b: number) => { let worst = 0; for (let i = a; i < b; i++) worst = Math.max(worst, Math.abs(x[i + 1] - 2 * x[i] + x[i - 1])); return worst; };
    const pieces = async () => (await api.info(J, "json")).timeline.tracks.find((t: any) => t.id === "voice").clips;
    const whole = await mix("stem-whole.wav");
    await apply(J, [{ op: "remove_range", id: "s", start: 2, end: 2.00125 }]);
    await apply(J, [{ op: "remove_range", id: "s", start: 1, end: 1.00125 }]);
    const left = await pieces(), got = await mix("stem-cut.wav"), own = click(whole, 4800, 90000);
    const joins = left.slice(0, -1).map((c: any) => Math.round((c.start + c.duration) * 48000));
    check("cuts in a stem clip close up and keep the stem", left.length === 3 && left.every((c: any, i: number) => c.stem === "music" && (!i || Math.abs(c.start - left[i - 1].start - left[i - 1].duration) < 1e-4)), left);
    check("  and the stem does not click at either join", joins.length === 2 && joins.every((j: number) => click(got, j - 500, j + 500) < 3 * own), joins.map((j: number) => click(got, j - 500, j + 500) / own));
    await apply(J, [{ op: "restore_range", id: "s" }]);
    await apply(J, [{ op: "restore_range", id: "s" }]);
    const back = await pieces();
    check("  and restore_range gives back the one stem clip", back.length === 1 && back[0].stem === "music" && back[0].duration === 3 && nCalls("separate") === 2, { back, calls: nCalls("separate") });
  }
}

// ---------------------------------------------------------------- separate_audio model=roformer
console.log("separate_audio model=roformer");
{
  const { createHash } = await import("node:crypto");
  const { VISION_PY } = await import("../src/vision-py.ts");
  const PIN = V.ROFORMER, NAME = "mel_band_roformer";
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  // a capable machine, whatever runs the suite (a CI runner may have less than the model needs); the refusal rows set their own
  const host = { ...V.machine };
  Object.assign(V.machine, { platform: "darwin", arch: "arm64", release: "25.0.0", memory: () => 16e9 });
  const R = join(tmp, "voice-model");
  api.create(R, { preset: "reels" });
  await apply(R, [{ op: "add_clip", track: "music", src: join(m, "tone.wav"), duration: 2 }, { op: "add_clip", track: "main", src: join(m, "av.mp4"), duration: 2 }]);
  const clip = () => clipOf(R, "aud1");
  const stemFiles = () => (existsSync(join(R, ".agentcut", "cache")) ? readdirSync(join(R, ".agentcut", "cache")).filter((f) => f.startsWith("stems-")).sort() : []);

  // the default is what it was: no engine in the job, the cache name from the same formula, and naming spleeter changes nothing
  const tone = join(m, "tone.wav");
  await hashFile(tone);
  const plain = V.stemsJob(tone, { duration: 2, root: R }), named = V.stemsJob(tone, { duration: 2, root: R, model: "spleeter" }), hq = V.stemsJob(tone, { duration: 2, root: R, model: "roformer" });
  const oldName = sha(`${(await import("../src/file-hash.ts")).hashOf(tone)}|${sha(VISION_PY).slice(0, 12)}|{"cmd":"separate","models":["bdc16ab6bf61","671ace17acd3"]}`).slice(0, 20);
  check("default stems job: same cache name as before, same two models, and naming spleeter is the same job",
    plain.file.endsWith(`stems-${oldName}.voice.flac`) && named.file === plain.file && JSON.stringify(named.job) === JSON.stringify(plain.job) && !("engine" in plain.job), { plain, oldName });
  check("roformer stems job: another cache name, the pinned checkpoint and its sha256, and an estimate of work in chunks",
    hq.file !== plain.file && hq.job.engine === "roformer" && hq.job.model_sha256 === PIN.sha256 && String(hq.job.model_file).endsWith(join(NAME, NAME + ".ckpt")) && hq.frames === 2, hq);
  check("the pin is the author's checkpoint at one revision",
    PIN.bytes === 913106900 && PIN.sha256 === "87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e" && PIN.url === "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/ac9b0614ab3cd7f77219e18ba494dfd93956c348/MelBandRoformer.ckpt", PIN);

  const set = (await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "roformer" }]))[0];
  check("separate_audio model=roformer records the model and says time, memory and disk before anything runs",
    (await clip()).stem_model === "roformer" && set.model === "roformer" && set.pending === true && set.estimate.seconds > 0 && set.estimate.memory_gb >= 3 && set.estimate.disk_mb > 0, set);
  await apply(R, [{ op: "separate_audio", id: "aud1", stem: "music" }]);
  check("separate_audio without model keeps the clip's model", (await clip()).stem === "music" && (await clip()).stem_model === "roformer");
  await apply(R, [{ op: "separate_audio", id: "aud1", stem: "music", model: "spleeter" }]);
  check("model=spleeter removes the field", (await clip()).stem_model === undefined);
  await fails(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "demucs" }], "bad_value", "an unknown model is bad_value");
  const bad: any = await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "demucs" }]).catch((e) => e);
  check("  and the refusal lists the names", /spleeter, roformer/.test(bad.message), bad.message);
  await fails(R, [{ op: "update_clip", id: "aud1", set: { stem_model: "demucs" } }], "validation_failed", "update_clip stem_model: an unknown model is a validation error");
  await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "roformer" }]);
  await apply(R, [{ op: "separate_audio", id: "aud1", off: true }]);
  check("off=true removes stem and model", (await clip()).stem === undefined && (await clip()).stem_model === undefined);
  await apply(R, [{ op: "update_clip", id: "vid1", set: { stem: "voice", stem_model: "roformer" } }, { op: "detach_audio", id: "vid1" }]);
  const det = (await api.info(R, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "audio" && c.attach_to === "vid1");
  check("detach_audio moves the model with the stem", det?.stem_model === "roformer" && (await clipOf(R, "vid1")).stem_model === undefined, det);
  await apply(R, [{ op: "attach_audio", id: "vid1" }]);
  check("attach_audio brings it back", (await clipOf(R, "vid1")).stem_model === "roformer");
  await apply(R, [{ op: "update_clip", id: "vid1", set: { stem: null, stem_model: null } }, { op: "separate_audio", id: "aud1", stem: "voice", model: "roformer" }]);

  // consent: a missing model is named with its size and with what the Python packages add, and nothing runs
  const n0 = nCalls("separate");
  process.env.FAKE_NO_PACKAGES = "1"; // nothing of the model is here yet: neither its file nor its packages
  const ps: any = await api.prepareStatus(R);
  const need = ps.models_to_download[0];
  check("prepare status names the model, its size, the packages' size and the estimate",
    ps.models_to_download.length === 1 && need.model === NAME && need.approx_mb === 913.11 && need.python_packages.download_mb > 100 && need.python_packages.disk_mb > 500 && ps.missing[0].estimate.seconds > 0, ps);
  const gate: any = await api.prepare(R).catch((e) => e);
  check("prepare refuses with model_not_cached naming model, size and packages, and runs nothing",
    gate.code === "model_not_cached" && /mel_band_roformer \(~913\.11 MB/.test(gate.message) && /Python packages/.test(gate.message) && nCalls("separate") === n0, gate.message);
  seedModel2(NAME);
  try {
    const st: any = await api.prepareStatus(R), g: any = await api.prepare(R).catch((e) => e);
    check("with the model there but the packages not installed, consent is still asked, naming the packages, and nothing runs",
      st.models_to_download[0]?.approx_mb === 0 && st.models_to_download[0]?.python_packages.download_mb > 100 && g.code === "model_not_cached" && /Python packages/.test(g.message) && nCalls("separate") === n0, { st, g: g.message });
  } finally { delete process.env.FAKE_NO_PACKAGES; }

  // too little memory, or a machine the packages do not exist for: refused with the way back, before any download
  const real = { ...V.machine };
  for (const [what, fake] of [["4 GB of memory", { memory: () => 4e9 }], ["an Intel Mac", { platform: "darwin", arch: "x64" }], ["macOS 13", { platform: "darwin", arch: "arm64", release: "22.6.0" }]] as const) {
    Object.assign(V.machine, fake);
    try {
      const g: any = await api.prepare(R, { allowDownload: true }).catch((e) => e);
      check(`${what}: prepare refuses with unsupported_machine, names spleeter as the way back, and runs nothing`, g.code === "unsupported_machine" && /model=spleeter/.test(g.hint) && nCalls("separate") === n0, { code: g.code, message: g.message, hint: g.hint });
      const s: any = (await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice" }]))[0];
      check(`${what}: the op says so when the model is chosen`, typeof s.warning === "string" && /spleeter/.test(s.warning), s);
    } finally { Object.assign(V.machine, real); }
  }

  // a run that is cancelled leaves nothing
  process.env.FAKE_HANG = join(tmp, "hang.marker");
  try {
    const ac = new AbortController(), run = api.prepare(R, { signal: ac.signal }).then(() => "done", (e: any) => e.name ?? e.code);
    let early: unknown;
    run.then((x) => { early = x; });
    while (!existsSync(process.env.FAKE_HANG) && early === undefined) await sleep(20);
    if (early !== undefined) console.log("run ended early:", early);
    ac.abort();
    const how = await run;
    check("cancel stops the run and nothing is cached", how === "AbortError" && stemFiles().length === 0, { how, files: stemFiles() });
  } finally { delete process.env.FAKE_HANG; }

  const pr: any = await api.prepare(R);
  check("prepare runs the helper once for the chosen model and writes both stems", pr.computed[0]?.kind === "stems" && nCalls("separate") === n0 + 2 && stemFiles().length === 2, { pr, files: stemFiles() });
  const hqFiles = stemFiles();
  await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "spleeter" }]);
  await api.prepare(R);
  check("spleeter on the same file is a second pair beside it", stemFiles().length === 4 && hqFiles.every((f) => stemFiles().includes(f)));
  await apply(R, [{ op: "separate_audio", id: "aud1", stem: "voice", model: "roformer" }]);
  const out: any = await api.packageProject(R, { out: join(tmp, "voice-model-pack") });
  check("package_project carries the chosen model's stems", hqFiles.every((f) => existsSync(join(tmp, "voice-model-pack", ".agentcut", "cache", f))), out.omitted);
  await api.cache.prune(R);
  check("cache prune keeps the chosen model's stems and takes the other pair", JSON.stringify(stemFiles()) === JSON.stringify(hqFiles), stemFiles());
  await api.cache.prune(undefined as any).catch(() => null);
  check("the checkpoint is a downloaded model: cleanups keep it", existsSync(V.modelFile(NAME)));
  const ex: any = await api.exportTimeline(R, { out: join(tmp, "voice-model.fcpxml") });
  check("interchange export reports the separation as skipped", JSON.stringify(ex.skipped).includes("voice/music separation"), ex.skipped);

  // the download: a wrong body and a cancelled one leave no file that is later taken for the model
  rmSync(V.modelFile(NAME));
  const pinned = { ...PIN }, body = Buffer.from("not a real model: a small body for the voice model rows"), realFetch = globalThis.fetch;
  Object.assign(PIN, { sha256: sha(String(body)), bytes: body.length });
  const dir = () => (existsSync(join(V.modelFile(NAME), "..")) ? readdirSync(join(V.modelFile(NAME), "..")) : []);
  try {
    const wrong = Buffer.from(body); wrong[0] ^= 1;
    globalThis.fetch = (async () => new Response(wrong)) as unknown as typeof fetch;
    const h: any = await V.downloadModel(PIN).catch((e) => e);
    check("a body with another hash is model_download_failed and leaves nothing", h.code === "model_download_failed" && /sha256/.test(h.message) && dir().length === 0, { h: h.message, dir: dir() });
    const ac = new AbortController();
    globalThis.fetch = (async (_u: any, init: any) => new Response(new ReadableStream({ start(c) { c.enqueue(body.subarray(0, 10)); init.signal.addEventListener("abort", () => c.error(init.signal.reason)); } }))) as typeof fetch;
    const c: any = await V.downloadModel(PIN, ac.signal, undefined, (n) => { if (n) queueMicrotask(() => ac.abort()); }).catch((e) => e);
    check("a cancelled download leaves nothing", c.name === "AbortError" && dir().length === 0, { c: c.name, dir: dir() });
  } finally { globalThis.fetch = realFetch; Object.assign(PIN, pinned); }

  // the real helper text under system python3 with stand-ins for torch and bs_roformer: the chunking, the sums and the lengths are its own
  const py = spawnSync("python3", ["-B", "-c", "pass"]);
  if (py.status !== 0) check("python3 available for the voice helper rows (skipped: not found)", true);
  else {
    const { ROFORMER_PY } = await import("../src/roformer-py.ts");
    const stubs = join(tmp, "voice-stubs"), run = join(tmp, "voice-run");
    mkdirSync(stubs); mkdirSync(run);
    writeFileSync(join(stubs, "torch.py"), `import json, os
float32 = "f32"
class T:
    def __init__(s, b): s.b = bytes(b)
    def same(s, *a, **k): return s
    reshape = t = contiguous = cpu = to = numpy = same
    def __getitem__(s, i): return s
    def tobytes(s): return s.b
def frombuffer(b, dtype): return T(b)
def load(path, map_location=None, weights_only=False):
    open(os.environ["STUB_OUT"], "a").write(json.dumps({"weights_only": weights_only}) + "\\n")
    return {}
class inference_mode:
    def __enter__(s): pass
    def __exit__(s, *a): pass
class backends:
    class mps:
        is_available = staticmethod(lambda: False)
`);
    // voice = a quarter of the chunk; STUB_EDGE spoils the chunk's first and last 1000 frames, as a model that knows less there
    writeFileSync(join(stubs, "bs_roformer.py"), `import array, os, torch
class MelBandRoformer:
    def __init__(s, **kw): pass
    def load_state_dict(s, d): pass
    def eval(s): return s
    def to(s, d): return s
    def __call__(s, x):
        a = array.array("f", (v * 0.25 for v in array.array("f", x.b)))
        if os.environ.get("STUB_EDGE"):
            for i in range(2000): a[i] += 0.5; a[-1 - i] += 0.5
        return torch.T(a.tobytes())
`);
    const ckpt = join(run, "fixture.ckpt");
    writeFileSync(ckpt, "small checkpoint fixture");
    const script = join(run, "helper.py");
    writeFileSync(script, ROFORMER_PY);
    const boot = "import sys, runpy; sys.path.insert(0, sys.argv[1]); s = sys.argv[2]; sys.argv = sys.argv[2:]; runpy.run_path(s, run_name='__main__')";
    const floats = (f: string) => { const b = spawnSync("ffmpeg", ["-v", "error", "-i", f, "-f", "f32le", "-ac", "2", "-ar", "44100", "-"], { maxBuffer: 1 << 28 }).stdout; return new Float32Array(Uint8Array.from(b).buffer); };
    const separate = (name: string, src: string[], env: Record<string, string> = {}, sum = sha("small checkpoint fixture")) => {
      const input = join(run, name + ".wav"), v = join(run, name + ".voice.flac"), mu = join(run, name + ".music.flac");
      ff(...src, "-ar", "44100", "-c:a", "pcm_f32le", input);
      const r = spawnSync("python3", ["-I", "-S", "-B", "-c", boot, stubs, script, JSON.stringify({ cmd: "separate", path: input, model_file: ckpt, model_sha256: sum, out: v, out_music: mu })],
        { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: join(run, "home"), STUB_OUT: join(run, "load.log"), ...env } });
      if (r.status !== 0) return { status: r.status, stderr: r.stderr.slice(-400) };
      const x = floats(input), a = floats(v), b = floats(mu);
      let gain = 0, sumErr = 0;
      for (let i = 0; i < x.length; i++) { gain = Math.max(gain, Math.abs(a[i] - 0.25 * x[i])); sumErr = Math.max(sumErr, Math.abs(a[i] + b[i] - x[i])); }
      return { status: 0, stderr: r.stderr, res: JSON.parse(r.stdout), n: x.length / 2, voice: a.length / 2, music: b.length / 2, gain, sumErr };
    };
    const noise = (s: number, ch = 2) => ["-f", "lavfi", "-i", `anoisesrc=d=${s}:a=0.5:r=44100:seed=7`, "-ac", String(ch)];
    const exact = (o: any, n: number) => o.status === 0 && o.n === n && o.voice === n && o.music === n && o.gain < 1e-4 && o.sumErr < 1e-4;
    const long: any = separate("long", noise(21));
    check("helper: over several chunks the voice is sample for sample the model's, at the same start and length, and voice + music is the input",
      exact(long, 21 * 44100) && long.res.samples === 21 * 44100 && (long.stderr.match(/AGENTCUT_PROGRESS/g) ?? []).length === 7, long);
    check("helper: the checkpoint is loaded weights-only", readFileSync(join(run, "load.log"), "utf8").trim().split("\n").every((l) => JSON.parse(l).weights_only === true));
    const edge: any = separate("edge", noise(21), { STUB_EDGE: "1" });
    check("helper: what a model gets wrong at a chunk's edges is faded out by the neighbouring chunk (no seam at the borders)", edge.status === 0 && edge.gain < 0.01, edge);
    for (const [name, src, n] of [["exact-hop", noise(4), 176400], ["short", noise(100 / 44100), 100], ["mono", noise(5, 1), 220500], ["silent", ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "5"], 220500]] as const) {
      const o: any = separate(name, [...src]);
      check(`helper: ${name} input gives stems of the input's length that add up to it`, exact(o, n), o);
    }
    const other: any = separate("other-sha", noise(1), {}, sha("other bytes"));
    check("helper: a checkpoint that is not the pinned file is refused before it is loaded", other.status !== 0 && /does not match its pinned sha256/.test(other.stderr), other);
  }
  Object.assign(V.machine, host);
}


// ---------------------------------------------------------------- helper location
// A recording uv: logs where the helper script lives (and its hash), the spawn's cwd and argv, then hands over to the fake above.
console.log("the vision helper always runs from a private per-user dir");
{
  const { VISION_PY } = await import("../src/vision-py.ts");
  const { createHash } = await import("node:crypto");
  const { chmodSync: chmod, lstatSync, realpathSync, statSync, symlinkSync } = await import("node:fs");
  const { dirname, basename, isAbsolute, relative, sep } = await import("node:path");
  const want = createHash("sha256").update(VISION_PY).digest("hex");
  const log = join(tmp, "helper-runs.jsonl");
  const rec = fakePath(join(tmp, "recording-uv"));
  writeFake(rec, `#!/usr/bin/env node
import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
const argv = process.argv.slice(2), script = argv.at(-2);
let sha = null; try { sha = createHash("sha256").update(readFileSync(script)).digest("hex"); } catch {}
let mode = null; try { mode = statSync(dirname(script)).mode & 0o777; } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, script, sha, mode, cwd: process.cwd() }) + "\\n");
if (process.env.FAKE_UV_FAIL) { process.stderr.write("boom\\n"); process.exit(3); }
if (process.env.FAKE_UV_HANG) setInterval(() => {}, 1000), await new Promise(() => {});
if (process.env.FAKE_UV_LOCK) chmodSync(dirname(script), 0o500); // the run dir can no longer be emptied
if (process.env.FAKE_UV_LOCK_OUT) { // writes the matte temp, records its folder in the named file, makes that folder read-only and fails
  const out = JSON.parse(argv.at(-1)).out;
  writeFileSync(out, "x"); appendFileSync(process.env.FAKE_UV_LOCK_OUT, dirname(out)); chmodSync(dirname(out), 0o500);
  process.stderr.write("boom\\n"); process.exit(3);
}
const r = spawnSync(${JSON.stringify(fake)}, argv, { encoding: "utf8" });
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status ?? 1);
`);
  type Run = { argv: string[]; script: string; sha: string | null; mode: number | null; cwd: string };
  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as Run[];
  const within = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  const posix = process.platform !== "win32";
  const staleScript = "# stale helper\nraise SystemExit(99)\n", oldPath = (dir: string) => join(dir, `vision-${want.slice(0, 12)}.py`);
  const cacheEnv = process.env.AGENTCUT_CACHE!;
  mkdirSync(cacheEnv, { recursive: true });
  /** analyze_subject against its own user cache dir `cache` (a fresh cache never hits a stored result); resolves to "ok" or the error code */
  const subjectErr = async (cache: string, fps = 5, seed = true) => {
    const keep = process.env.AGENTCUT_CACHE;
    if (seed) seedFaceIn(cache);
    process.env.AGENTCUT_CACHE = cache;
    try { await api.analyze.subject(join(m, "rb.mp4"), fps); return undefined; } catch (e: any) { return e; } finally { process.env.AGENTCUT_CACHE = keep; }
  };
  const subject = async (cache: string, fps = 5, seed = true) => (await subjectErr(cache, fps, seed) as any)?.code ?? "ok";
  const fresh = (name: string) => { const d = join(tmp, `hc-${name}`); mkdirSync(d, { recursive: true }); return d; };
  process.env.AGENTCUT_UV = rec;
  try {
    // with a project: a file at the old cache path is not used and not changed; the helper lives under the per-user root
    const H = join(tmp, "helper-proj"), root = join(realpathSync(cacheEnv), "helper-runs");
    api.create(H, { preset: "reels" });
    await apply(H, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }, { op: "auto_reframe", id: "vid1" }]);
    mkdirSync(join(H, ".agentcut", "cache"), { recursive: true });
    writeFileSync(oldPath(join(H, ".agentcut", "cache")), staleScript);
    await api.prepare(H);
    const r1 = runs()[0];
    check("project: the helper ran once", runs().length === 1, runs());
    check("project: script is outside the project and the cache dirs and is not the old cache path", !!r1 && !within(r1.script, H) && !within(r1.script, join(cacheEnv, "vision")) && r1.script !== oldPath(join(H, ".agentcut", "cache")), r1?.script);
    check("project: the script that ran is exactly the embedded helper", r1?.sha === want, r1?.sha);
    check("project: a pre-existing file at the old cache path is not modified", readFileSync(oldPath(join(H, ".agentcut", "cache")), "utf8") === staleScript);
    check("project: the run dir is <cache>/helper-runs/vision-<pid>-xxxxxx, the script and cwd are absolute paths in it",
      !!r1 && dirname(dirname(r1.script)) === root && basename(dirname(r1.script)).startsWith(`vision-${process.pid}-`) && isAbsolute(r1.script) && r1.cwd === dirname(r1.script), r1);
    check("project: uv is told not to read config files", !!r1 && r1.argv.includes("--no-config"), r1?.argv);
    if (posix) check("project: the run dir is mode 0700", r1?.mode === 0o700, r1?.mode?.toString(8));
    if (posix) check("project: helper-runs is mode 0700", existsSync(root) && (lstatSync(root).mode & 0o777) === 0o700);
    check("project: the run dir is removed after the run", !!r1 && !existsSync(dirname(r1.script)), r1?.script);

    // no helper script is written to a project cache: a project with no file there to begin with
    const H2 = join(tmp, "helper-proj-clean");
    api.create(H2, { preset: "reels" });
    await apply(H2, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }, { op: "auto_reframe", id: "vid1" }]);
    await api.prepare(H2);
    check("project: no helper script is written to the project cache", runs().length === 2 && readdirSync(join(H2, ".agentcut", "cache")).every((f) => !f.endsWith(".py")), readdirSync(join(H2, ".agentcut", "cache")));

    // without a project (analyze_subject): same, against the user cache
    const userCache = join(cacheEnv, "vision");
    mkdirSync(userCache, { recursive: true });
    writeFileSync(oldPath(userCache), staleScript);
    const s: any = await api.analyze.subject(join(m, "rb.mp4"), 3);
    const r2 = runs()[2];
    check("no project: analyze_subject computed through the helper", s.cached === false && runs().length === 3, s);
    check("no project: script is in the per-user root, unchanged, and not the old cache path", !!r2 && dirname(dirname(r2.script)) === root && r2.sha === want && r2.script !== oldPath(userCache), r2);
    check("no project: a pre-existing file at the old cache path is not modified", readFileSync(oldPath(userCache), "utf8") === staleScript);
    check("no project: the run dir is removed after the run", !!r2 && !existsSync(dirname(r2.script)));

    // the run dir does not depend on the temp dir
    const otherTmp = fresh("tmpdir"), keepTmp = process.env.TMPDIR;
    process.env.TMPDIR = otherTmp;
    const codeTmp = await subject(fresh("c-tmpdir"));
    process.env.TMPDIR = keepTmp;
    const rt = runs().at(-1)!;
    check("a different TMPDIR changes nothing: the script and cwd are not under it", codeTmp === "ok" && !within(rt.script, otherTmp) && !within(rt.cwd, otherTmp), { codeTmp, rt });

    // a relative AGENTCUT_CACHE is resolved once: the checked path and the run path are the same absolute string
    const relCache = fresh("c-rel"), before = runs().length;
    const codeRel = await subject(relative(process.cwd(), relCache));
    const rr = runs().at(-1)!;
    check("relative AGENTCUT_CACHE: one absolute script path, checked and run", codeRel === "ok" && runs().length === before + 1 && isAbsolute(rr.script) && isAbsolute(rr.cwd) && rr.sha === want && within(rr.script, join(realpathSync(relCache), "helper-runs")), { codeRel, rr });

    // refusals come before anything is written and before uv runs
    const refused = async (name: string, cache: string, watch: string[]) => {
      const n = runs().length, err: any = await subjectErr(cache, 5, false), code = err?.code;
      check(`${name}: refused with unsafe_helper_dir, uv not run, nothing written`, code === "unsafe_helper_dir" && runs().length === n && watch.every((d) => !existsSync(d) || readdirSync(d).length === 0), { code, ran: runs().length - n });
      return err?.hint as string | undefined;
    };
    if (posix) {
      // each cause has its own hint, and applying it makes the next run pass (the not-owned-by-you cause needs another user, so no row builds it)
      const cSym = fresh("c-symlink"), elsewhere = fresh("elsewhere"), symRoot = join(realpathSync(cSym), "helper-runs");
      symlinkSync(elsewhere, join(cSym, "helper-runs"));
      const symHint = await refused("helper-runs is a symlink", cSym, [elsewhere]);
      check("helper-runs is a symlink: the hint is to remove the link (no chmod), and doing so makes the next run pass", symHint?.includes(`(rm ${symRoot})`) === true && !symHint.includes("chmod")
        && spawnSync("rm", [symRoot]).status === 0 && await subject(cSym) === "ok" && readdirSync(elsewhere).length === 0, { hint: symHint });
      const cMode = fresh("c-mode"), modeRoot = join(realpathSync(cMode), "helper-runs");
      mkdirSync(join(cMode, "helper-runs"));
      chmod(join(cMode, "helper-runs"), 0o755);
      const modeHint = await refused("helper-runs has mode 0755", cMode, [join(cMode, "helper-runs")]);
      check("helper-runs with mode 0755: the hint is chmod 700 on it, and running it makes the next run pass", modeHint?.endsWith(`with: chmod 700 ${modeRoot}`) === true
        && spawnSync("chmod", ["700", modeRoot]).status === 0 && await subject(cMode) === "ok", { hint: modeHint });
      const open = fresh("open");
      mkdirSync(join(open, "sub"));
      chmod(open, 0o777);
      const under = (name: string) => join(open, "sub", name); // each case gets its own cache path, so a red result is never read through a cached one
      await refused("an ancestor is world-writable without the sticky bit", under("cache-open"), [under("cache-open")]);
      chmod(open, 0o1777);
      await refused("an ancestor that is world-writable with the sticky bit", under("cache-sticky"), [under("cache-sticky")]);
      chmod(open, 0o775);
      await refused("an ancestor that is group-writable", under("cache-group"), [under("cache-group")]);
      chmod(open, 0o755);
      if (existsSync("/tmp") && (statSync("/tmp").mode & 0o022) !== 0) { // the shared temp dir itself: refused, and the check never creates anything there
        const shared = join("/tmp", `agentcut-never-created-${process.pid}`);
        try { await refused("a cache dir under the shared /tmp", shared, [shared]); }
        finally { rmSync(shared, { recursive: true, force: true }); } // if the refusal ever regresses, nothing is left in the real /tmp
      }
    }

    // without AGENTCUT_CACHE the root is ~/.cache/agentcut/helper-runs; the walk continues to "/", and only the home dir itself may be
    // group-writable (not world-writable). A child process: the runtime reads HOME at start, and this suite must never touch the real home.
    if (posix) {
      const home = fresh("home"), cli = CLI_TS;
      const inHome = (h = home, seed = false) => {
        if (seed) seedFaceIn(join(h, ".cache", "agentcut"));
        const e: Record<string, string | undefined> = { ...process.env, HOME: h, AGENTCUT_UV: rec };
        delete e.AGENTCUT_CACHE;
        return JSON.parse(spawnSync(process.execPath, [cli, "subject", join(m, "rb.mp4"), "--fps", "7"], { encoding: "utf8", env: e as NodeJS.ProcessEnv }).stdout || "{}");
      };
      chmod(home, 0o775);
      const nHome = runs().length, okHome = inHome(home, true), rh = runs().at(-1)!;
      check("default root: ~/.cache/agentcut/helper-runs under a group-writable home", okHome.ok === true && runs().length === nHome + 1 && dirname(dirname(rh.script)) === join(realpathSync(home), ".cache", "agentcut", "helper-runs"), { okHome, rh });
      chmod(home, 0o777);
      rmSync(join(home, ".cache"), { recursive: true, force: true });
      const openHome = inHome();
      check("default root: a world-writable home dir is refused (unsafe_helper_dir), nothing created", openHome.ok === false && openHome.error?.code === "unsafe_helper_dir" && !existsSync(join(home, ".cache", "agentcut", "helper-runs")), openHome);
      chmod(home, 0o755);
      // the walk does not stop at the home dir: a writable directory above it counts too
      const open2 = fresh("open-above-home"), home2 = join(open2, "home");
      mkdirSync(home2);
      chmod(home2, 0o755);
      chmod(open2, 0o777);
      const n2 = runs().length, above = inHome(home2);
      check("default root: a world-writable directory above the home dir is refused (unsafe_helper_dir), uv not run, nothing created",
        above.ok === false && above.error?.code === "unsafe_helper_dir" && runs().length === n2 && !existsSync(join(home2, ".cache", "agentcut", "helper-runs")), above);
      chmod(open2, 0o755);

      // under umask 002 (a child: the umask is set at spawn, never in this process) the font-family cache creates the user cache dir first;
      // a later vision run must still accept it, and a group-writable dir that already exists is refused with a hint that says how to fix it
      const um = fresh("umask"), umCache = join(um, "agentcut"), umHome = fresh("umask-home"), umScript = join(tmp, "umask-child.ts"), src = (f: string) => join(import.meta.dir, "../src", f);
      writeFileSync(umScript, `import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [cache, media, face, canvas, fonts, api] = JSON.parse(process.argv[2]);
process.umask(0o002);
await (await import(canvas)).loadCanvas();
(await import(fonts)).fontsKnown();               // writes <cache>/font-families.json, creating <cache>
mkdirSync(join(cache, "models", face), { recursive: true }); writeFileSync(join(cache, "models", face, face + ".onnx"), "");
const a = await import(api), run = async (fps) => { try { await a.analyze.subject(media, fps); return {}; } catch (e) { return { code: e.code, hint: e.hint }; } };
const first = await run(5), mode = statSync(cache).mode & 0o777;
chmodSync(cache, 0o775);
const loose = await run(7);
process.stdout.write(JSON.stringify({ first, mode, loose }));
`);
      const nUm = runs().length;
      const ur = spawnSync(process.execPath, ["--no-install", umScript, JSON.stringify([umCache, join(m, "rb.mp4"), FACE, src("canvas.ts"), src("fonts.ts"), src("api.ts")])],
        { encoding: "utf8", env: { ...process.env, HOME: umHome, AGENTCUT_CACHE: umCache, AGENTCUT_UV: rec } as NodeJS.ProcessEnv });
      const uj = JSON.parse(ur.stdout || "{}");
      check("umask 002: the font cache creates the user cache dir private (0700) and the vision run is accepted", uj.mode === 0o700 && uj.first && !uj.first.code && runs().length === nUm + 1, { uj, status: ur.status, err: ur.stderr.slice(-300) });
      check("umask 002: an existing group-writable cache dir is still refused, and the hint says how to make it private", uj.loose?.code === "unsafe_helper_dir" && /chmod go-w /.test(uj.loose.hint) && uj.loose.hint.includes(umCache) && runs().length === nUm + 1, uj.loose);
    }

    // the check run before every spawn refuses any file that is not the embedded helper
    const odd = join(tmp, "odd-helper.py");
    writeFileSync(odd, VISION_PY);
    V.checkHelper(odd);
    writeFileSync(odd, VISION_PY + "\n# extra\n");
    const refuse = (f: string) => { try { V.checkHelper(f); return "ran"; } catch (e: any) { return e.code; } };
    check("checkHelper: a changed file and a missing file are refused (unsafe_helper)", refuse(odd) === "unsafe_helper" && refuse(join(tmp, "no-such.py")) === "unsafe_helper");

    // a failing helper run still removes its dir
    process.env.FAKE_UV_FAIL = "1";
    await apply(H, [{ op: "auto_reframe", id: "vid1", fps: 2 }]);
    let code = "";
    try { await api.prepare(H); } catch (e: any) { code = e.code; }
    delete process.env.FAKE_UV_FAIL;
    const r3 = runs().at(-1)!;
    check("project: a failed run reports vision_failed and removes the helper dir", code === "vision_failed" && !existsSync(dirname(r3.script)), { code, r3 });
    await undoLatest(H);

    // an aborted run rejects with the abort reason and removes its dir
    process.env.FAKE_UV_HANG = "1";
    await apply(H, [{ op: "auto_reframe", id: "vid1", fps: 2 }]);
    const n0 = runs().length, ac = new AbortController(), pr = api.prepare(H, { signal: ac.signal }).then(() => "done", (e: any) => e.name ?? e.code);
    for (let i = 0; i < 100 && runs().length === n0; i++) await sleep(50);
    await sleep(300);
    ac.abort();
    const outcome = await pr;
    delete process.env.FAKE_UV_HANG;
    const r4 = runs().at(-1)!;
    check("project: an aborted run rejects (not a cleanup error) and removes the helper dir", outcome === "AbortError" && !existsSync(dirname(r4.script)) && runs().length === n0 + 1, { outcome, r4 });
    await undoLatest(H);

    // a cleanup that fails (the run dir cannot be emptied) never replaces the result
    if (posix && process.getuid?.() !== 0) {
      process.env.FAKE_UV_LOCK = "1";
      const codeLock = await subject(fresh("c-lock"));
      delete process.env.FAKE_UV_LOCK;
      const r5 = runs().at(-1)!, left = existsSync(dirname(r5.script));
      if (left) { chmod(dirname(r5.script), 0o700); rmSync(dirname(r5.script), { recursive: true, force: true }); }
      check("a failing cleanup does not mask the result", codeLock === "ok" && left, { codeLock, left });
    }
    // the matte temp the helper wrote cannot be removed (its folder read-only, as Windows holds a file a moment after its writer exited):
    // prepare keeps the helper's own error, and the temp stays
    if (posix && process.getuid?.() !== 0) {
      const lockedLog = join(tmp, "locked-out.txt");
      process.env.FAKE_UV_LOCK_OUT = lockedLog;
      await apply(H, [{ op: "remove_background", id: "vid1" }]);
      let code = "";
      try { await api.prepare(H); } catch (e: any) { code = e.code; } finally { delete process.env.FAKE_UV_LOCK_OUT; }
      const locked = existsSync(lockedLog) ? readFileSync(lockedLog, "utf8") : "";
      if (locked) chmod(locked, 0o700);
      const left = locked ? readdirSync(locked).filter((f) => f.includes(".part-")) : [];
      check("a matte temp that cannot be removed keeps the helper's own error (vision_failed); the temp stays", code === "vision_failed" && left.length > 0, { code, locked, left });
      await undoLatest(H);
    }
  } finally { process.env.AGENTCUT_UV = fake; delete process.env.FAKE_UV_FAIL; delete process.env.FAKE_UV_HANG; delete process.env.FAKE_UV_LOCK; delete process.env.FAKE_UV_LOCK_OUT; }
}

// ---------------------------------------------------------------- asset values are typed and validated before they reach ffmpeg
console.log("asset record");
{
  const { FrameSource } = await import("../src/media.ts");
  const W = join(tmp, "assetfps");
  api.create(W, { preset: "720p" });
  await apply(W, [{ op: "add_clip", track: "main", src: join(m, "green.mp4"), duration: 2 }, { op: "remove_background", id: "vid1" }]);
  const file = join(W, "project.json"), good = readFileSync(file, "utf8"), tlj = JSON.parse(good), aid = Object.keys(tlj.assets)[0];
  const rev0 = (await api.info(W, "json")).revision;
  // 1. validate types the asset record; apply and replace_timeline reject the batch and change nothing
  const badFps = { ...tlj, assets: { [aid]: { ...tlj.assets[aid], fps: "30,more" } } };
  const rejected = await applyLatest(W, [{ op: "replace_timeline", timeline: badFps }]).catch((e) => e);
  check("a non-numeric asset fps is rejected by replace_timeline and nothing changes", rejected.code === "validation_failed" && rejected.details?.issues?.some((i: any) => i.path === `$.assets.${aid}.fps`) && (await api.info(W, "json")).revision === rev0, rejected.details ?? rejected);
  for (const [what, patch, key] of [["a zero fps", { fps: 0 }, "fps"], ["a fractional width", { width: 320.5 }, "width"], ["a negative duration", { duration: -1 }, "duration"],
    ["an unknown kind", { kind: "movie" }, "kind"], ["a string sample rate", { sample_rate: "48000" }, "sample_rate"], ["an unknown asset field", { zoom: 2 }, "zoom"]] as const) {
    const r = await applyLatest(W, [{ op: "replace_timeline", timeline: { ...tlj, assets: { [aid]: { ...tlj.assets[aid], ...patch } } } }]).catch((e) => e);
    check(`${what} in the asset record is rejected`, r.code === "validation_failed" && r.details?.issues?.some((i: any) => i.path === `$.assets.${aid}.${key}`), r.details ?? r);
  }
  check("a valid asset record has no asset issues", (await api.validate(W)).valid === true);
  // 2. a project.json edited by hand: validate reports it, prepare refuses before any job is built
  const calls0 = nCalls();
  writeFileSync(file, JSON.stringify({ ...tlj, assets: { [aid]: { ...tlj.assets[aid], fps: "30,more" } } }));
  check("validate reports a non-numeric asset fps in project.json", (await api.validate(W)).valid === false);
  const pe: any = await api.prepare(W).catch((e) => e);
  check("prepare refuses an invalid asset record before any job is built", pe.code === "invalid_timeline" && nCalls() === calls0, { code: pe.code, calls: nCalls() - calls0 });
  const ps: any = await (async () => { try { return await api.prepareStatus(W); } catch (e) { return e; } })();
  check("prepare status refuses the same record", ps.code === "invalid_timeline", ps);
  const rf: any = await api.frame(W, 0.5, { scale: 0.25 }).catch((e) => e);
  check("preview refuses the same record", rf.code === "invalid_timeline", rf);
  writeFileSync(file, good);
  check("the restored project prepares again", (await api.prepare(W)).ready === true);
  // 3. fail closed where the values are built, whatever validate saw
  const code = (f: () => unknown) => { try { f(); return "none"; } catch (e: any) { return e.code; } };
  const base = { srcW: 640, srcH: 360, container_start: 0, pre: 0.25, video_start: 0 };
  for (const bad of ["30,more", Number.NaN, Infinity, 0, -5]) {
    check(`matteJob refuses fps ${String(bad)}`, code(() => V.matteJob(join(m, "green.mp4"), { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: bad as any, duration: 2, ...base })) === "bad_media");
    check(`subjectJob refuses fps ${String(bad)}`, code(() => V.subjectJob(join(m, "green.mp4"), { start: 0, duration: 2, fps: bad as any, ...base })) === "bad_media");
    check(`trackJob refuses fps ${String(bad)}`, code(() => V.trackJob(join(m, "green.mp4"), { start: 0, duration: 2, at: 0, shown: 0, box: [0, 0, 0.1, 0.1], fps: bad as any, ...base })) === "bad_media");
    check(`FrameSource refuses rate ${String(bad)}`, code(() => new FrameSource({ path: join(m, "green.mp4"), kind: "video", ...base, rate: bad as any, fit: "fill", box: [64, 64] })) === "bad_media");
  }
  check("subjectJob refuses a non-numeric start", code(() => V.subjectJob(join(m, "green.mp4"), { start: "1,more" as any, duration: 2, fps: 6, ...base })) === "bad_media");
  check("subjectJob refuses a video read at a frame rate with no container_start", code(() => V.subjectJob(join(m, "green.mp4"), { start: 0, duration: 2, fps: 6, pre: 0.25, video_start: 0, srcW: 640, srcH: 360 })) === "bad_media");
  check("subjectJob refuses a video range read at a frame rate with no pre-roll", code(() => V.subjectJob(join(m, "green.mp4"), { start: 0, duration: 2, fps: 6, container_start: 0, video_start: 0, srcW: 640, srcH: 360 })) === "bad_media");
  for (const f of ["still.png", "green.mp4"]) await hashFile(join(m, f));
  check("matteJob keeps null fps for an image and a finite fps for video", V.matteJob(join(m, "still.png"), { kind: "image", fps: null, ...base }).job.fps === null && V.matteJob(join(m, "green.mp4"), { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: null, duration: 2, ...base }).job.fps === 30);
}

// ---------------------------------------------------------------- matte models are downloaded only on request
console.log("matte models: prepare refuses an uncached model unless allow_download is set");
{
  const gateLog = join(tmp, "gate-runs.jsonl"), gateUv = fakePath(join(tmp, "gate-uv"));
  // records whether the job holds allow_download, its model_sha256 and the U2NET_HOME variable only, then hands over to the fake above
  writeFake(gateUv, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
appendFileSync(${JSON.stringify(gateLog)}, JSON.stringify({ cmd: job.cmd, hasAllow: "allow_download" in job, sha: job.model_sha256 ?? null, home: process.env.U2NET_HOME ?? null, ort: process.env.ORT_DISABLE_TELEMETRY ?? null }) + "\\n");
const r = spawnSync(${JSON.stringify(fake)}, process.argv.slice(2), { encoding: "utf8" });
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status ?? 1);
`);
  const gateRuns = () => (existsSync(gateLog) ? readFileSync(gateLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as { cmd: string; hasAllow: boolean; sha: string | null; home: string | null; ort: string | null }[];
  const MODEL = "u2net_human_seg", cacheRoot = process.env.AGENTCUT_CACHE!, modelDir = join(cacheRoot, "models");
  const G = join(tmp, "gate");
  api.create(G, { preset: "720p" });
  await apply(G, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }, { op: "remove_background", id: "vid1", model: MODEL }]);
  process.env.AGENTCUT_UV = gateUv;
  try {
    const caps = () => (api.capabilities() as any).matte_models as { name: string; approx_mb: number; cached: boolean }[];
    check("capabilities lists the 6 matte models with their size in whole MB and cached flags, and RVM's licence", caps()?.map((x) => `${x.name}:${x.approx_mb}`).join() === "u2netp:5,u2net:176,u2net_human_seg:176,isnet-general-use:179,silueta:44,rvm_mobilenetv3:15"
      && caps().find((x) => x.name === "u2netp")?.cached === true && caps().find((x) => x.name === MODEL)?.cached === false
      && caps().filter((x: any) => x.licence).map((x: any) => `${x.name}:${x.licence}`).join() === "rvm_mobilenetv3:GPL-3.0 (weights; downloaded on request, never bundled)", caps());
    const st: any = await api.prepareStatus(G);
    check("prepare status lists the model that would be downloaded", st.models_to_download?.length === 1 && st.models_to_download[0].model === MODEL && st.models_to_download[0].approx_mb === 176
      && st.models_to_download[0].path === modelFile(MODEL), st);
    const nf: any = await api.prepare(G).catch((e) => e);
    check("uncached model -> model_not_cached naming the model", nf.code === "model_not_cached" && nf.message.includes(MODEL), { code: nf.code, message: nf.message });
    check("  the hint has the size, the cache path and allow_download", nf.hint?.includes("176") && nf.hint.includes(modelFile(MODEL)) && nf.hint.includes("allow_download"), nf.hint);
    check("  the helper never ran and nothing was written to the models dir", gateRuns().length === 0 && !existsSync(join(modelDir, MODEL)), { runs: gateRuns(), listing: existsSync(modelDir) ? readdirSync(modelDir) : null });
    { // every matte model has a size: the text is whole MB, never a placeholder
      const U = join(tmp, "gate-size");
      api.create(U, { preset: "720p" });
      await apply(U, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }, { op: "remove_background", id: "vid1", model: "isnet-general-use" }]);
      const un: any = await api.prepare(U).catch((e) => e), us: any = await api.prepareStatus(U);
      check("uncached isnet-general-use: model_not_cached says '~179 MB', the status size is 179", un.code === "model_not_cached" && un.message.includes("isnet-general-use (~179 MB)") && un.hint.includes("~179 MB")
        && !/null|undefined|NaN/.test(un.message + un.hint) && us.models_to_download[0]?.approx_mb === 179 && gateRuns().length === 0, { code: un.code, message: un.message, hint: un.hint, us: us.models_to_download });
    }
    seedModel(MODEL);
    check("cached model: capabilities say so and prepare status lists nothing to download", caps().find((x) => x.name === MODEL)?.cached === true && (await api.prepareStatus(G) as any).models_to_download.length === 0);
    process.env.ORT_DISABLE_TELEMETRY = "0"; // an inherited value must not win over the helper's own
    let ok: any;
    try { ok = await api.prepare(G); } finally { delete process.env.ORT_DISABLE_TELEMETRY; }
    const run = gateRuns();
    check("cached model: the gate passes, the helper ran with the model's sha256, no allow_download, and U2NET_HOME = the user cache (models live in <cache>/models)",
      ok.computed[0]?.kind === "matte" && run.length === 1 && run[0].hasAllow === false && run[0].sha === M.MATTE_PINS[MODEL].sha256 && run[0].home === cacheRoot, { ok: ok.ready, run });
    check("the helper is spawned with ORT_DISABLE_TELEMETRY=1, whatever the inherited value", run[0].ort === "1", run);
    rmSync(modelFile(MODEL)); rmSync(join(G, ".agentcut", "cache"), { recursive: true });
    // the download is stubbed (no network): this row's pin is a small body, restored below
    const pin = M.MATTE_PINS[MODEL], pinned = { ...pin }, body = Buffer.from("not a real model: a small body for the allow_download row"), realFetch = globalThis.fetch, asked: string[] = [];
    const bodySha = (await import("node:crypto")).createHash("sha256").update(body).digest("hex");
    Object.assign(pin, { sha256: bodySha, bytes: body.length });
    globalThis.fetch = (async (u: any) => { asked.push(String(u)); return new Response(body); }) as typeof fetch;
    let al: any;
    const calls: { done: number; download?: { bytes: number; total_bytes: number }; ran: number }[] = [];
    try { al = await api.prepare(G, { allowDownload: true, progress: (done, _total, download) => { calls.push({ done, download, ran: gateRuns().length }); } }); } finally { globalThis.fetch = realFetch; Object.assign(pin, pinned); }
    check("allow_download with the model missing: AgentCut fetches and verifies it, then the helper runs on the verified file with its sha256 and no allow_download",
      al.computed[0]?.kind === "matte" && asked.join() === pinned.url && readFileSync(modelFile(MODEL)).equals(body) && gateRuns().length === 2 && gateRuns()[1].hasAllow === false && gateRuns()[1].sha === bodySha, { al: al.ready, asked, run: gateRuns() });
    const full = calls.findIndex((c) => c.download && c.download.bytes === c.download.total_bytes), nextCall = calls[full + 1];
    check("prepare reports no download once the model is stored, before the helper runs: the call after the full-size one has no download, done 0, and the helper has not run yet",
      full >= 0 && !!nextCall && nextCall.download === undefined && nextCall.done === 0 && nextCall.ran === calls[full].ran, { calls });
    { // the matrix a picture is read with reaches the helper's job as `matrix` for a video (the asset's own name, else bt2020nc for converted BT.2020 primaries, else bt709 for HD, else none) and is part of the cache key
      await hashFile(join(m, "rb.mp4"));
      const mj = (w: number, h: number, colorSpace?: string, kind = "video", tags: [string?, string?] = ["unknown", "unknown"]) => V.matteJob(join(m, "rb.mp4"), { kind, fps: 30, duration: 2, container_start: 0, srcW: w, srcH: h, model: MODEL, root: G, ...(colorSpace ? { colorSpace } : {}),
        ...(tags[0] ? { colorPrimaries: tags[0] } : {}), ...(tags[1] ? { colorTransfer: tags[1] } : {}) });
      const refuses = (f: () => unknown) => { try { f(); return "none"; } catch (e: any) { return e.code; } };
      const hdUntagged = mj(1920, 1080, "unknown"), hdNamed = mj(1920, 1080, "bt470bg"), sdNamed = mj(640, 360, "bt709"), sdUntagged = mj(640, 360, "unknown");
      const wideUntagged = mj(640, 360, "reserved", "video", ["bt2020", "bt709"]);
      const pixelJob = (pixFmt: string, colorSpace = "unknown") => V.matteJob(join(m, "rb.mp4"), { kind: "video", fps: 30, duration: 2, container_start: 0, srcW: 1920, srcH: 1080, pixFmt, colorSpace, colorPrimaries: "unknown", colorTransfer: "unknown", model: MODEL, root: G });
      check("matte job: RGB and palette formats carry no matrix, even when named; YUV keeps its matrix", ["rgb24", "rgba", "pal8", "gbrp"].every((fmt) => !("matrix" in pixelJob(fmt).job) && !("matrix" in pixelJob(fmt, "bt709").job)) && pixelJob("yuv420p").job.matrix === "bt709");
      check("matte job: the job carries the matrix the picture is read with (untagged HD: bt709; untagged with BT.2020 primaries converted: bt2020nc at any size; a name on the asset: that name, at any size; untagged SD or an image: none)",
        hdUntagged.job.matrix === "bt709" && wideUntagged.job.matrix === "bt2020nc" && hdNamed.job.matrix === "bt470bg" && sdNamed.job.matrix === "bt709" && !("matrix" in sdUntagged.job) && !("matrix" in mj(1920, 1080, "unknown", "image").job),
        { hd: hdUntagged.job.matrix, wide: wideUntagged.job.matrix, named: hdNamed.job.matrix, sd: sdNamed.job.matrix, sdUntagged: sdUntagged.job.matrix });
      check("matte job: a different matrix is a different cache file, and an image's file does not depend on the colour name",
        new Set([hdUntagged.file, hdNamed.file, sdNamed.file, sdUntagged.file]).size === 4 && mj(1920, 1080, "bt709", "image").file === mj(1920, 1080, undefined, "image").file);
      check("matte job: a video without its color_space, or with a name outside the list, is refused before a job is made",
        refuses(() => mj(1920, 1080)) === "bad_media" && refuses(() => mj(1920, 1080, "bt.709")) === "bad_media" && refuses(() => mj(640, 360, "bt709,format=gray")) === "bad_media");
      // the conversion a source needs (PQ, HLG, BT.2020 primaries with an SDR curve) reaches the helper's job as `convert` and is part of the cache key; a source that needs none carries nothing
      const pq = mj(1920, 1080, "bt2020nc", "video", ["bt2020", "smpte2084"]), hlg = mj(1920, 1080, "bt2020nc", "video", ["bt2020", "arib-std-b67"]), wide = mj(1920, 1080, "bt2020nc", "video", ["bt2020", "bt709"]);
      const sdr = mj(1920, 1080, "bt709", "video", ["bt709", "bt709"]), plain = mj(1920, 1080, "bt709"), still = mj(1920, 1080, "unknown", "image", ["bt2020", "smpte2084"]);
      check("matte job: PQ, HLG and BT.2020 primaries with an SDR curve each carry their own `convert` and cache file, a PQ-tagged still too; an SDR BT.709 source and an untagged one carry none and share the file, as untagged images do",
        new Set([pq, hlg, wide].map((d) => d.job.convert)).size === 3 && [pq, hlg, wide].every((d) => typeof d.job.convert === "string") && new Set([pq.file, hlg.file, wide.file, plain.file]).size === 4
        && !("convert" in sdr.job) && !("convert" in plain.job) && sdr.file === plain.file
        && still.job.convert === "pq+2020" && still.job.matrix === "bt2020nc" && still.file !== mj(1920, 1080, "unknown", "image").file && mj(1920, 1080, "bt709", "image").file === mj(1920, 1080, undefined, "image").file,
        { pq: pq.job.convert, hlg: hlg.job.convert, wide: wide.job.convert, sdr: sdr.job.convert });
      // a PQ or HLG conversion runs through a generated LUT: its hash is in the job (so in the cache key), and a changed curve is another file; the exact BT.2020 SDR one has none
      const { lutSha } = await import("../src/hdr-lut.ts");
      check("matte job: a PQ and an HLG job carry their LUT's hash, the BT.2020 SDR one none",
        pq.job.convert_lut === lutSha(String(pq.job.convert))!.slice(0, 16) && hlg.job.convert_lut === lutSha(String(hlg.job.convert))!.slice(0, 16) && pq.job.convert_lut !== hlg.job.convert_lut && !("convert_lut" in wide.job),
        { pq: pq.job.convert_lut, hlg: hlg.job.convert_lut, wide: wide.job.convert_lut });
      check("matte job: a video without its primaries or its transfer is refused before a job is made",
        refuses(() => mj(1920, 1080, "bt709", "video", [undefined, "unknown"])) === "bad_media" && refuses(() => mj(1920, 1080, "bt709", "video", ["unknown", undefined])) === "bad_media");
    }
    check("allow_download is not part of the matte cache key", V.matteJob(join(m, "rb.mp4"), { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: 30, duration: 2, container_start: 0, srcW: 640, srcH: 360, model: MODEL, root: G }).file === al.computed[0].file);

    // the CLI spelling reaches the same gate; its child runs with a stub fetch loaded by --preload (the test's own file): it records the URL and answers 404
    rmSync(join(G, ".agentcut", "cache"), { recursive: true }); rmSync(modelFile(MODEL));
    const cliFetchLog = join(tmp, "gate-cli-fetch.log"), cliFetchStub = join(tmp, "gate-cli-fetch-stub.ts");
    writeFileSync(cliFetchStub, `import { appendFileSync } from "node:fs";\nglobalThis.fetch = (async (u: unknown) => { appendFileSync(${JSON.stringify(cliFetchLog)}, String(u) + "\\n"); return new Response("no", { status: 404 }); }) as typeof fetch;\n`);
    const cli = (...a: string[]) => spawnSync(process.execPath, ["--no-install", "--preload", cliFetchStub, CLI_TS, "prepare", "-p", G, "--quiet", ...a], { encoding: "utf8", env: cliEnv("vision-test") });
    const c1 = cli(), c1j = JSON.parse(c1.stdout || "{}");
    check("CLI prepare without --allow-download: model_not_cached, non-zero exit", c1.status !== 0 && c1j.error?.code === "model_not_cached", { status: c1.status, out: c1.stdout.slice(0, 300) });
    const c2 = cli("--allow-download"), c2j = JSON.parse(c2.stdout || "{}");
    check("CLI prepare --allow-download passes the gate and reaches the model download (stub answers 404 -> model_download_failed), the helper not started",
      c2.status !== 0 && c2j.error?.code === "model_download_failed" && existsSync(cliFetchLog) && readFileSync(cliFetchLog, "utf8").trim() === pinned.url && gateRuns().length === 2, { status: c2.status, out: c2.stdout.slice(0, 300), runs: gateRuns().length });

    // byte progress on the CLI: the child serves the model from a stub (small body in three chunks, this model's pin patched to it) and runs the fake uv helper
    const progStub = join(tmp, "gate-cli-progress-stub.ts");
    writeFileSync(progStub, `import { createHash } from "node:crypto";
import { MATTE_PINS } from ${JSON.stringify(join(import.meta.dir, "../src/model.ts"))};
const parts = ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"].map((s) => Buffer.from(s)), body = Buffer.concat(parts);
Object.assign(MATTE_PINS[${JSON.stringify(MODEL)}], { sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length });
globalThis.fetch = (async () => new Response(new ReadableStream({ async start(c) { for (const p of parts) { c.enqueue(p); await new Promise((r) => setTimeout(r, 30)); } c.close(); } }))) as typeof fetch;
`);
    const progCli = (...a: string[]) => {
      rmSync(modelFile(MODEL), { force: true }); rmSync(join(G, ".agentcut", "cache"), { recursive: true, force: true });
      return spawnSync(process.execPath, ["--no-install", "--preload", progStub, CLI_TS, "prepare", "-p", G, ...a], { encoding: "utf8", env: cliEnv("vision-test") });
    };
    const lines = (t: string) => t.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const p1 = progCli("--allow-download"), dls = lines(p1.stderr).filter((l) => l.download);
    check("CLI prepare --allow-download: stderr has progress lines with download, the last one at the model's full size", p1.status === 0 && dls.length >= 1 && dls.every((l) => l.download.model === MODEL && l.download.total_bytes === 30) && dls.at(-1).download.bytes === 30, { status: p1.status, stderr: p1.stderr.slice(0, 400) });
    const p2 = progCli("--allow-download", "--quiet");
    check("CLI prepare --allow-download --quiet prints nothing on stderr and still downloads", p2.status === 0 && p2.stderr === "" && existsSync(modelFile(MODEL)), { status: p2.status, stderr: p2.stderr.slice(0, 200) });

    // a matte helper that fails with the model file present: the hint names it
    {
      const failUv = fakePath(join(tmp, "fail-uv"));
      writeFake(failUv, `#!/usr/bin/env node\nprocess.stderr.write("stub load failure\\n"); process.exit(1);\n`);
      const F = join(tmp, "gate-fail");
      api.create(F, { preset: "720p" });
      await apply(F, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }, { op: "remove_background", id: "vid1", model: MODEL }]);
      process.env.AGENTCUT_UV = failUv;
      seedModel(MODEL);
      const bad: any = await api.prepare(F).catch((e) => e);
      check("matte helper fails with the model file present: vision_failed, the hint names the file and allow_download", bad.code === "vision_failed" && bad.hint.includes(modelFile(MODEL)) && bad.hint.includes("if the error is about loading the model, the model file " + modelFile(MODEL) + " may be damaged") && bad.hint.includes("allow_download=true"), { code: bad.code, hint: bad.hint });
      check("  the original hint text is kept", /probe_media/.test(bad.hint), bad.hint);
      process.env.AGENTCUT_UV = gateUv;
    }

    // the helper itself: it points the HTTP clients at an unreachable proxy before importing rembg, whatever the job holds.
    // The real helper text runs under system python3 against stub numpy / PIL / rembg modules; the stub rembg records the proxy
    // variables it sees when it is imported, so nothing here reaches a network.
    const py = spawnSync("python3", ["-B", "-c", "pass"]);
    if (py.status !== 0) check("python3 available for the helper guard check (skipped: not found)", true);
    else {
      const stubs = join(tmp, "stubs"), run = join(tmp, "stub-run");
      mkdirSync(join(stubs, "PIL"), { recursive: true }); mkdirSync(run);
      writeFileSync(join(stubs, "numpy.py"), "");
      writeFileSync(join(stubs, "PIL", "__init__.py"), "");
      writeFileSync(join(stubs, "PIL", "Image.py"), "");
      writeFileSync(join(stubs, "rembg.py"), `import json, os
open(os.environ["STUB_OUT"], "w").write(json.dumps({k: os.environ.get(k) for k in ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "NO_PROXY", "no_proxy"]}))
def new_session(model): raise SystemExit("stub rembg: " + model)
def remove(*a, **k): raise SystemExit("stub rembg")
`);
      const { VISION_PY } = await import("../src/vision-py.ts");
      const script = join(run, "helper.py");
      writeFileSync(script, VISION_PY);
      // python -I -S (no PYTHON* variables, no user site, no site-packages, no script dir) + only the stub dir on sys.path: the stub rembg is the only rembg; onnxruntime is not findable at all.
      // HOME is set at spawn into the test tmp; the environment is spelled out key by key.
      const boot = "import sys, runpy; sys.path.insert(0, sys.argv[1]); s = sys.argv[2]; sys.argv = sys.argv[2:]; runpy.run_path(s, run_name='__main__')";
      const childEnv = (extra: Record<string, string>) => ({ PATH: process.env.PATH ?? "", HOME: join(run, "home"), ...extra });
      const guarded = () => {
        const out = join(run, "seen-proxy.json");
        const job = JSON.stringify({ cmd: "matte", kind: "image", model: "u2netp", w: 2, h: 2, path: "x", out: join(run, "o.png"), allow_download: true });
        const r = spawnSync("python3", ["-I", "-S", "-B", "-c", boot, stubs, script, job], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
          env: childEnv({ STUB_OUT: out, HTTPS_PROXY: "http://allowed.example:3128", HTTP_PROXY: "http://allowed.example:3128", NO_PROXY: "*" }) });
        return { status: r.status, seen: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null, stderr: r.stderr.slice(-200) };
      };
      mkdirSync(join(run, "home"));
      const noStubs = spawnSync("python3", ["-I", "-S", "-B", "-c", "import importlib.util as u; print(u.find_spec('onnxruntime'), u.find_spec('rembg'))"], { cwd: run, encoding: "utf8", env: childEnv({}) });
      check("the helper child cannot find the real onnxruntime or rembg without the stub dir", noStubs.status === 0 && noStubs.stdout.trim() === "None None", { out: noStubs.stdout, err: noStubs.stderr });
      const closed = guarded();
      const dead = (v: string | null) => typeof v === "string" && /^http:\/\/127\.0\.0\.1:9\/?$/.test(v);
      check("helper: the proxy variables point at an unreachable address and NO_PROXY is cleared when rembg is imported, whatever the environment says",
        !!closed.seen && ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].every((k) => dead(closed.seen[k])) && !closed.seen.NO_PROXY && !closed.seen.no_proxy, closed);

      { // a pinned model is hashed where the helper loads it: the right bytes reach the stub loader, other bytes are refused before it
        const { createHash } = await import("node:crypto");
        writeFileSync(join(stubs, "cv2.py"), "class FaceDetectorYN:\n  @staticmethod\n  def create(*a): raise SystemExit('stub yunet')\n");
        const fixture = join(run, "fixture.onnx"), sha = (b: string) => createHash("sha256").update(b).digest("hex");
        writeFileSync(fixture, "small model fixture");
        const load = (job: Record<string, unknown>) => spawnSync("python3", ["-I", "-S", "-B", "-c", boot, stubs, script, JSON.stringify(job)], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: childEnv({ STUB_OUT: join(run, "seen-load.json") }) });
        const matteJob = (extra: Record<string, unknown>) => ({ cmd: "matte", kind: "image", model: "u2netp", w: 2, h: 2, path: "x", out: join(run, "o.png"), model_file: fixture, ...extra });
        const subjectJob = (extra: Record<string, unknown>) => ({ cmd: "subject", w: 2, h: 2, fps: 1, face_min: 0.6, path: "x", face_model: fixture, ...extra });
        const refused = (r: { status: number | null; stderr: string }, stub: string) => r.status !== 0 && /does not match its pinned sha256/.test(r.stderr) && !r.stderr.includes(stub);
        const reached = (r: { stderr: string }, stub: string) => r.stderr.includes(stub) && !/does not match/.test(r.stderr);
        const okSha = sha("small model fixture"), badSha = sha("other bytes");
        check("helper, matte: a model file with the job's sha256 reaches the loader; other bytes are refused before it", reached(load(matteJob({ model_sha256: okSha })), "stub rembg: u2netp") && refused(load(matteJob({ model_sha256: badSha })), "stub rembg"));
        const noSha = [load(matteJob({})), load(subjectJob({}))];
        check("helper: a matte job and a subject job with no sha256 are refused before the loader", noSha.every((r) => r.status !== 0 && /no sha256/.test(r.stderr) && !/stub (rembg|yunet)/.test(r.stderr)), noSha.map((r) => r.stderr.slice(-200)));
        check("helper, subject: the face model with the job's sha256 reaches the detector; other bytes are refused before it", reached(load(subjectJob({ model_sha256: okSha })), "stub yunet") && refused(load(subjectJob({ model_sha256: badSha })), "stub yunet"));
        writeFileSync(join(stubs, "cv2.py"), "");
      }

      // the decoder child: a fake ffmpeg (first on PATH) and a stub numpy; the `track` command reads every frame with the real helper text
      writeFileSync(join(stubs, "numpy.py"), "uint8 = 0\nclass _A:\n  def __init__(s, b): s.b = b\n  def reshape(s, *a): return s\ndef frombuffer(b, t): return _A(b)\n");
      writeFileSync(join(stubs, "cv2.py"), "");
      const bin = join(tmp, "fake-ffmpeg-bin");
      const fakeFfmpeg = (body: string) => fakeBin(bin, "ffmpeg", ARGS + body);
      const decode = (timeout: number) => {
        const job = JSON.stringify({ cmd: "track", path: "x", w: 2, h: 2, fps: 1, container_start: 0, seek: null, start: 0, duration: 2, at: 0, box: [0, 0, 0.5, 0.5] });
        const r = spawnSync("python3", ["-I", "-S", "-B", "-c", boot, stubs, script, job], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout,
          env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, HOME: join(run, "home") } });
        return { status: r.status, signal: r.signal, stderr: r.stderr.slice(-300) };
      };
      // a decoder that dies with no error text after two frames (2x2 bgr24 = 12 bytes a frame)
      fakeFfmpeg("process.stdout.write(Buffer.alloc(24)); process.exitCode = 1;");
      const silent = decode(20_000);
      check("helper: a decoder that exits non-zero with empty stderr fails the run (no short result)", silent.status !== 0 && silent.signal === null && /ffmpeg exited 1/.test(silent.stderr), silent);
      // a decoder that writes far more than a pipe holds to stderr before it writes any frame
      fakeFfmpeg(`process.stderr.write("x\\n".repeat(200000));`);
      const flood = decode(8_000);
      check("helper: a decoder that fills stderr does not block the run (finishes, no timeout)", flood.signal === null && flood.status !== null && /no frames decoded/.test(flood.stderr), flood);

      { // colour: the helper's frame reader and FrameSource read an untagged HD source the same way. The real reader text runs against the real ffmpeg; only numpy is the stub above (it keeps the bytes).
        const hd = join(m, "hd709-untagged.mp4");
        ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=1280x720:r=24:d=1,format=rgba", "-vf", "scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown:range=unknown,format=yuv420p", "-c:v", "libx264", hd);
        const driver = join(run, "reader.py");
        writeFileSync(driver, `import json, sys
sys.path.insert(0, sys.argv[1])
g = {"__name__": "helper"}
exec(compile(open(sys.argv[2]).read().split("\\njob = json.loads(")[0], "helper", "exec"), g)
a = json.loads(sys.argv[3])
sys.stdout.buffer.write(next(g["frames"](a["path"], None, None, None, 64, 36, "rgb24", **a["kw"])).b)
`);
        const read = (kw: Record<string, unknown>, path = hd) => {
          const r = spawnSync("python3", ["-I", "-S", "-B", driver, stubs, script, JSON.stringify({ path, kw })], { cwd: run, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: join(run, "home") } });
          const b = r.stdout as Buffer, o = (18 * 64 + 32) * 3;
          return r.status === 0 && b.length >= o + 3 ? [b[o], b[o + 1], b[o + 2]] : { status: r.status, err: r.stderr.toString().slice(-300) };
        };
        const { FrameSource } = await import("../src/media.ts");
        const info = (await api.probe(hd)), src = new FrameSource({ path: hd, kind: "video", srcW: info.width, srcH: info.height, rate: 24, fit: "fill", box: [64, 36], facts: info as any });
        const fs = await src.readAt(0); src.close();
        const mine = [fs[(18 * 64 + 32) * 4], fs[(18 * 64 + 32) * 4 + 1], fs[(18 * 64 + 32) * 4 + 2]], withRule = read({ matrix: "bt709" }), without = read({});
        const same = (a: unknown) => Array.isArray(a) && a.every((x, i) => Math.abs(x - mine[i]) <= 6); // swscale's rgb24 and rgba paths can differ by 5 levels.
        check("helper: the frame reader, told to read with bt709, gives the same RGB as FrameSource for an untagged HD source (green); told nothing it keeps the BT.601 read (R 20, B 9)",
          same(withRule) && Array.isArray(without) && without[0] >= 12 && without[2] >= 5, { fs: mine, withRule, without });
        const run1 = (job: object) => spawnSync("python3", ["-I", "-S", "-B", driver, stubs, script, JSON.stringify({ path: hd, ...job })], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: join(run, "home") } });
        const refused = ["bt709,format=gray", "bt2020c"].map((matrix) => run1({ kw: { matrix } }));
        check("helper: a matrix name outside the project's list (an injected filter, a name the scaler cannot convert) is refused before ffmpeg starts",
          refused.every((r) => r.status !== 0 && /not a name this helper reads with/.test(r.stderr)), refused.map((r) => ({ status: r.status, err: r.stderr.slice(-200) })));
        // PQ: the same conversion, by the key the matte job carries; the real reader text against the real ffmpeg again. A PQ or HLG key reads its LUT from the run dir
        // (the helper's cwd), where vision.ts writes it before a run: written here the same way
        const pqFile = join(m, "pq-flat.mp4");
        ff("-f", "lavfi", "-i", "color=c=0x7a9ec8:s=1280x720:r=24:d=1,format=rgba", "-vf", "scale=out_color_matrix=bt2020:out_range=tv,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084:range=tv,format=yuv420p", "-c:v", "libx264", pqFile);
        await hashFile(join(m, "rb.mp4"));
        const keyFor = (primaries: string, transfer: string) => V.matteJob(join(m, "rb.mp4"), { kind: "video", fps: 30, duration: 2, container_start: 0, srcW: 1280, srcH: 720, colorSpace: "bt2020nc", colorPrimaries: primaries, colorTransfer: transfer }).job.convert as string;
        const pqKey = keyFor("bt2020", "smpte2084"), pqInfo = (await api.probe(pqFile)), pqSrc = new FrameSource({ path: pqFile, kind: "video", srcW: pqInfo.width, srcH: pqInfo.height, rate: 24, fit: "fill", box: [64, 36], facts: pqInfo as any });
        const pqFs = await pqSrc.readAt(0); pqSrc.close();
        const { lutText } = await import("../src/hdr-lut.ts"), { HELPER_LUT } = await import("../src/vision-py.ts");
        writeFileSync(join(run, HELPER_LUT), lutText(pqKey));
        const pqMine = [pqFs[(18 * 64 + 32) * 4], pqFs[(18 * 64 + 32) * 4 + 1], pqFs[(18 * 64 + 32) * 4 + 2]], pqHelper = read({ matrix: "bt2020nc", convert: pqKey }, pqFile), pqPlain = read({ matrix: "bt2020nc" }, pqFile);
        check("helper: the frame reader, given the PQ conversion key, gives the same RGB as FrameSource for a PQ source; without the key it gives the unconverted picture",
          Array.isArray(pqHelper) && pqHelper.every((x, i) => Math.abs(x - pqMine[i]) <= 3) && Array.isArray(pqPlain) && pqPlain.some((x, i) => Math.abs(x - pqMine[i]) > 20), { fs: pqMine, withKey: pqHelper, without: pqPlain });
        const keys = [pqKey, keyFor("bt2020", "arib-std-b67"), keyFor("bt2020", "bt709")], unknownKey = read({ convert: "pq,format=gray" }, pqFile) as any;
        check("helper: every key a matte job carries is one the helper has, and a key it does not have is refused before ffmpeg starts",
          keys.every((k) => typeof k === "string" && Array.isArray(read({ matrix: "bt2020nc", convert: k }, pqFile))) && unknownKey.status !== 0 && /convert/.test(unknownKey.err), { keys, unknownKey });
      }

      { // samples carry the source time of the frame they read: the real reader text against the real ffmpeg, on files whose picture starts after the sound (lateTs, lateMkv above)
        const sdriver = join(run, "slots.py");
        writeFileSync(sdriver, `import json, sys
sys.path.insert(0, sys.argv[1])
g = {"__name__": "helper"}
exec(compile(open(sys.argv[2]).read().split("\\njob = json.loads(")[0], "helper", "exec"), g)
a = json.loads(sys.argv[3])
print(json.dumps([sum(1 << k for k in range(16) if f.b[(2 * 160 + 10 * k + 5) * 3] > 127) for f in g["frames"](a["path"], a["start"], a["dur"], a["fps"], 160, 120, container_start=a["cs"], seek=a["seek"])]))
`);
        // the frame number each sample shows, the way the helper's subject job reads: start and duration in source seconds, fps samples a second
        const slots = async (path: string, start: number | null, dur: number | null, fps: number): Promise<number[] | string> => {
          const p = await api.probe(path), seek = start === null ? null : inputSeek(start, preRoll(p as any, p.fps), p.video_start); // the seek the job builder puts in a range job
          const r = spawnSync("python3", ["-I", "-S", "-B", sdriver, stubs, script, JSON.stringify({ path, start, dur, fps, cs: p.container_start, seek })], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: join(run, "home") } });
          return r.status === 0 ? JSON.parse(r.stdout) : r.stderr.slice(-300);
        };
        // sample i is at start + i / fps on the clip clock; the picture's frame n is at video_start + n / 25 there, and the held first picture shows before it; a slot is within 3 frames of that
        const wrong = async (got: number[] | string, path: string, start: number, fps: number, count: number) => {
          if (typeof got === "string") return got;
          const vs = (await api.probe(path)).video_start;
          const bad = got.map((n, i) => ({ i, n, want: Math.min(99, Math.max(0, Math.round((start + i / fps - vs) * 25))) })).filter((x) => Math.abs(x.n - x.want) > 3);
          return got.length === count && !bad.length ? null : { count: got.length, want: count, n: bad.length, first: bad.slice(0, 3) };
        };
        for (const [what, file, start] of [["an mpegts that starts at its sound", lateTs, 0], ["an mpegts that starts at its sound, in-point before the picture", lateTs, 0.3], ["an mkv with the picture 1.4 s late, in-point before the picture", lateMkv, 0.5], ["an mkv with the picture 1.4 s late, in-point after it", lateMkv, 2], ["an mpegts with a keyframe every second, in-point after the first keyframe", keyTs, 2], ["an mpegts with one keyframe, in-point after it", lateTs, 2], ["an flv with h264 and sound, whose seek near the picture's start does not land", nsFlv, 0], ["an avi with mpeg4 B-frames, whose seek near the picture's start does not land", nsAvi, 0]] as const) {
          const bad = (await wrong((await slots(file, start, 2, 6)), file, start, 6, 12));
          check(`helper: ${what} (in ${start}): 12 samples at 6 a second for 2 s, each the frame of its own time`, bad === null, bad);
        }
        // a range's slots start at the in-point and there are round(duration * fps) of them: a half-slot start phase (15 a second from 0.5 s) and a length of 2.1 s at 6 a second (12.6 slots)
        const half = (await wrong((await slots(lateMkv, 0.5, 2, 15)), lateMkv, 0.5, 15, 30)), frac = (await wrong((await slots(lateMkv, 0.5, 2.1, 6)), lateMkv, 0.5, 6, 13));
        check("helper: a range has round(duration * fps) samples: 30 for 2 s at 15 a second from 0.5 s, 13 for 2.1 s at 6 a second", half === null && frac === null, { half, frac });
        // the end of the file: the picture's last frame (99, at 1.4 + 3.96 s) is the last sample of a range that reaches the end; fps's default drops the slot of a frame that ends the file
        const tail = (await slots(lateMkv, 3, 2.5, 6));
        check("helper: a range that reaches the end of the file keeps the slot of the last frame (3 s, 2.5 s long at 6 a second: 15 samples, the last is frame 99)", Array.isArray(tail) && tail.length === 15 && tail.at(-1) === 99, tail);
        // the whole file, as the matte reads it (no start, no length): the gap before the picture is filled from 0, so the matte's frame i is at i / fps
        const whole = (await slots(lateTs, null, null, 6)), vsTs = (await api.probe(lateTs)).video_start;
        check("helper: a read of the whole file (the matte) starts at the clip clock's 0: the first samples are the first picture, held to its start, and the count covers the picture's end",
          Array.isArray(whole) && whole[0] === 0 && whole[Math.floor(vsTs * 6) - 1] === 0 && Math.abs(whole.length - (vsTs + 4) * 6) <= 1, { whole, vs: vsTs });
      }

      { // shot changes come from the same decode as the samples: the real reader text against the real ffmpeg
        const cdriver = join(run, "cuts.py"), cutFile = join(m, "cuts.mp4");
        // flat grey levels 40, 200 and 90, changing at frame 37 (1.48 s) and frame 83 (3.32 s) of 25 a second: between two samples at 6 a second
        ff("-f", "lavfi", "-i", "color=c=gray:s=320x180:r=25:d=4,format=yuv420p,geq=lum='if(lt(N,37),40,if(lt(N,83),200,90))':cb=128:cr=128", "-c:v", "libx264", "-preset", "veryfast", "-g", "250", cutFile);
        writeFileSync(cdriver, `import json, sys
sys.path.insert(0, sys.argv[1])
g = {"__name__": "helper"}
exec(compile(open(sys.argv[2]).read().split("\\njob = json.loads(")[0], "helper", "exec"), g)
a = json.loads(sys.argv[3])
cuts = []
read = lambda **kw: [f.b[0] for f in g["frames"](a["path"], a["start"], a["dur"], 6, 160, 90, container_start=a["cs"], seek=a["seek"], **kw)]
print(json.dumps({"with": read(cuts=cuts), "without": read(), "cuts": cuts}))
`);
        const p = await api.probe(cutFile);
        const shots = (start: number, dur: number) => {
          const r = spawnSync("python3", ["-I", "-S", "-B", cdriver, stubs, script, JSON.stringify({ path: cutFile, start, dur, cs: p.container_start, seek: inputSeek(start, preRoll(p as any, p.fps), p.video_start) })], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: join(run, "home") } });
          return r.status === 0 ? JSON.parse(r.stdout) : { err: r.stderr.slice(-300) };
        };
        const whole = shots(0, 4), part = shots(2, 2), still = shots(1.6, 1.4);
        check("helper: the shot changes of a range are the first frames of the new shots, in seconds from its start; one before the range or after it is left out",
          [[whole, [1.48, 3.32]], [part, [1.32]], [still, []]].every(([got, want]: any) => got.cuts?.length === want.length && got.cuts.every((c: number, i: number) => near(c, want[i])) && JSON.stringify(got.with) === JSON.stringify(got.without)),
          { whole, part, still });
      }

      { // a box is tracked only through the shot it was drawn in: the real track() against the real ffmpeg; the stub tracker finds its box in every frame it is given
        const tdriver = join(run, "track.py"), cutFile = join(m, "track-cuts.mp4");
        // grey 40, 200 and 90, changing at frame 31 (1.033333 s: half a sample step after sample 15 at 15 a second, which already pictures it) and frame 83 (2.767 s) of 30 a second
        ff("-f", "lavfi", "-i", "color=c=gray:s=320x180:r=30:d=4,format=yuv420p,geq=lum='if(lt(N,31),40,if(lt(N,83),200,90))':cb=128:cr=128", "-c:v", "libx264", "-preset", "veryfast", "-g", "250", cutFile);
        writeFileSync(tdriver, `import json, sys, types
sys.path.insert(0, sys.argv[1])
seen = []
class T:
  def init(s, f, b): s.b = b; seen.append(f.b[0])
  def update(s, f): return True, s.b
sys.modules["cv2"] = types.SimpleNamespace(TrackerCSRT_create=T, TrackerKCF_create=T)
g = {"__name__": "helper"}
exec(compile(open(sys.argv[2]).read().split("\\njob = json.loads(")[0], "helper", "exec"), g)
r = g["track"](json.loads(sys.argv[3]))
print(json.dumps({"n": [round(x["t"] * 15) for x in r["samples"]], "ok": all(x["ok"] for x in r["samples"]), "shot": r.get("shot"), "init": seen}))
`);
        const p = await api.probe(cutFile);
        const track = (at: number, shown: number) => {
          const r = spawnSync("python3", ["-I", "-S", "-B", tdriver, stubs, script, JSON.stringify({ path: cutFile, start: 0, duration: 4, at, shown, box: [0.4, 0.4, 0.2, 0.2], fps: 15, container_start: p.container_start, seek: null, w: 320, h: 180 })], { cwd: run, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: join(run, "home") } });
          return r.status === 0 ? JSON.parse(r.stdout) : { err: r.stderr.slice(-300) };
        };
        // the box drawn in the first, the middle and the last shot; then at 1.015 s, where the picture on screen is still the first shot's
        const got = [track(0.2, 0.22), track(2, 2.02), track(3.5, 3.52), track(1.03, 1.02)];
        const want = [[0, 14, null, 1.033333], [15, 41, 1.033333, 2.766667], [42, 59, 2.766667, null], [0, 14, null, 1.033333]] as const, shade = [(v: number) => v < 100, (v: number) => v > 150, (v: number) => v >= 70 && v < 130, (v: number) => v < 100];
        check("helper: a box is tracked only through the shot it was drawn in (forwards and backwards from 'at'), and starts on a frame of that shot",
          got.every((r: any, n) => { const [a, b, from, to] = want[n]; return r.ok && r.n?.join() === Array.from({ length: b - a + 1 }, (_, i) => a + i).join() && JSON.stringify(r.shot) === JSON.stringify([from, to]) && r.init.every(shade[n]); }), got);
      }

      // stdin closed while a decode and an encode are in flight: the helper stops both ffmpeg children before it exits, so the
      // encoder cannot finish writing `out` afterwards. The fake decoder never writes a frame; the fake encoder writes `out` one second after its stdin ends.
      writeFileSync(join(stubs, "rembg.py"), "def new_session(model): return None\ndef remove(*a, **k): raise SystemExit('stub rembg')\n");
      const pids = join(run, "children.pids"), late = join(run, "late.mov");
      // the encoder (reads pipe:0) writes its output 1 s after its input ends; the decoder waits 30 s
      fakeFfmpeg(`fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
if (args.includes("pipe:0")) { process.stdin.resume(); process.stdin.on("end", () => setTimeout(() => fs.writeFileSync(args.at(-1), "late\\n"), 1000)); }
else setTimeout(() => {}, 30000);`);
      const unused = join(run, "unused.onnx");
      writeFileSync(unused, "small model fixture");
      const matteJob = JSON.stringify({ cmd: "matte", kind: "video", model: "u2netp", w: 2, h: 2, fps: 1, container_start: 0, path: "x", out: late, model_file: unused, model_sha256: (await import("node:crypto")).createHash("sha256").update("small model fixture").digest("hex") });
      const kids = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : []);
      for (const how of ["stdin closed", "SIGTERM"] as const) {
        rmSync(pids, { force: true }); rmSync(late, { force: true });
        const h = spawn("python3", ["-I", "-S", "-B", "-c", boot, stubs, script, matteJob], { cwd: run, stdio: ["pipe", "ignore", "ignore"], env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, HOME: join(run, "home") } });
        const exited = new Promise<number | null>((res) => h.on("exit", (c) => res(c)));
        try {
          for (let i = 0; i < 200 && kids().length < 2; i++) await sleep(50);
          const started = kids().length;
          if (how === "SIGTERM") h.kill("SIGTERM"); else h.stdin!.end();
          const code = await Promise.race([exited, sleep(10_000).then(() => "timeout" as const)]);
          for (let i = 0; i < 60 && kids().some(isAlive); i++) await sleep(50);
          await sleep(1500); // longer than the fake encoder's delay
          check(`helper: ${how} during a decode and an encode: both ffmpeg children are gone and no output is written afterwards`,
            started === 2 && code !== "timeout" && !kids().some(isAlive) && !existsSync(late), { started, code, alive: kids().filter(isAlive), late: existsSync(late) });
        } finally { for (const pid of kids()) if (isAlive(pid)) process.kill(pid, "SIGKILL"); if (h.exitCode === null) h.kill("SIGKILL"); }
      }
    }
  } finally { process.env.AGENTCUT_UV = fake; }
}

// ---------------------------------------------------------------- the face model and what a subject result says it followed
console.log("subject results: what was followed");
{
  const face = (score: number, faces = 1) => ({ t: 0, x: 0.5, y: 0.5, w: 0.2, h: 0.3, kind: "face", score, faces });
  const sal = { t: 0, x: 0.5, y: 0.5, kind: "saliency", score: 0.5 }, none = { t: 0, kind: "none", score: 0 };
  const WARN = {
    saliency: "no face found: followed the most salient region; check the framing with preview_frame and set focus by hand if it is wrong",
    none: "nothing to follow was found: the focus stays at the centre",
    mixed: (k: number, n: number) => `a face was found in ${k} of ${n} samples; the others follow the most salient region`,
    low: (s: number) => `lowest face confidence ${s} (under 0.9): it may not be a face; check with preview_frame`,
    several: (n: number) => `up to ${n} faces in frame: following the largest`,
  };
  const shape = (subject: string, warnings: string[]) => JSON.stringify(warnings.length ? { subject, warnings } : { subject });
  const attempt = (f: () => unknown) => { try { return f(); } catch (e: any) { return { threw: String(e.message ?? e) }; } };
  for (const [name, samples, subject, warnings] of [
    ["faces at or above 0.9", [face(0.9), face(0.97)], "face", []],
    ["no face, saliency (and an empty sample)", [sal, sal, none], "saliency", [WARN.saliency]],
    ["some faces, the rest saliency", [face(0.95), sal, sal, face(0.95)], "mixed", [WARN.mixed(2, 4)]],
    ["faces and an empty sample", [face(0.95), none], "mixed", ["a face was found in 1 of 2 samples; 0 follow the most salient region and 1 found nothing to follow"]],
    ["a face, one saliency and an empty sample (singular)", [face(0.95), sal, none], "mixed", ["a face was found in 1 of 3 samples; 1 follows the most salient region and 1 found nothing to follow"]],
    ["a face under 0.9", [face(0.95), face(0.62), face(0.7)], "face", [WARN.low(0.62)]],
    ["several faces in a frame", [face(0.95), face(0.95, 3), face(0.95, 2)], "face", [WARN.several(3)]],
    ["only empty samples", [none, none], "none", [WARN.none]],
    ["mixed with a weak face and several faces", [face(0.5, 2), sal], "mixed", [WARN.mixed(1, 2), WARN.low(0.5), WARN.several(2)]],
  ] as [string, any[], string, string[]][])
    check(`subjectSummary: ${name} -> ${subject}${warnings.length ? ` + ${warnings.length} warning(s)` : ", no warnings"}`, JSON.stringify(attempt(() => V.subjectSummary(samples))) === shape(subject, warnings), attempt(() => V.subjectSummary(samples)));

  // the same summary in the three results that carry it (the fake detector reports the scenario for every sample)
  const S = join(tmp, "summary-reel"), T = join(tmp, "summary-yt");
  api.create(S, { preset: "reels" });
  api.create(T, { preset: "youtube" });
  await apply(S, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }]);
  await apply(T, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }, { op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [40, 40], fill: "white", at: 0, duration: 4 }]);
  try {
    // fps 2.5 over 4 s = 10 samples; each scenario has its own fps, so no result is read from another one's cache
    for (const [sc, fps, subject, warnings] of [
      ["faces", 1.5, "face", []], ["saliency", 2, "saliency", [WARN.saliency]], ["mixed", 2.5, "mixed", [WARN.mixed(5, 10)]],
      ["low", 3.5, "face", [WARN.low(0.62)]], ["several", 4.5, "face", [WARN.several(3)]], ["none", 5.5, "none", [WARN.none]],
    ] as [string, number, string, string[]][]) {
      process.env.FAKE_SUBJECT = sc;
      const a: any = await api.analyze.subject(join(m, "rb.mp4"), fps).catch((e) => e);
      const r: any = (await applyPrep(S, [{ op: "auto_reframe", id: "vid1", fps }]).catch((e) => [e]))[0];
      delete process.env.FAKE_SUBJECT;
      check(`${sc}: analyze_subject says ${subject}${warnings.length ? " with its warning" : " without warnings"}`, shape(a.subject, a.warnings ?? []) === shape(subject, warnings) && a.samples?.length === Math.round(4 * fps) && "cached" in a && a.fps === fps, a);
      check(`${sc}: auto_reframe says the same, counts its samples and its face samples (not "faces")`, shape(r.subject, r.warnings ?? []) === shape(subject, warnings) && r.samples === a.samples?.length && r.face_samples === (subject === "face" ? r.samples : subject === "mixed" ? r.samples / 2 : 0) && !("faces" in r) && r.id === "vid1", r);
    }
    process.env.FAKE_SUBJECT = "mixed";
    const tt: any = (await applyPrep(T, [{ op: "track_to", id: "shp1", target: "vid1", fps: 4 }]).catch((e) => [e]))[0];
    delete process.env.FAKE_SUBJECT;
    check("track_to without a box says what it followed", shape(tt.subject, tt.warnings ?? []) === shape("mixed", [WARN.mixed(8, 16)]) && tt.target === "vid1" && tt.attached_to === "vid1", tt);
    // the summary covers the samples inside the follower's overlap only (the cached analysis spans 0..4 s: samples 0..7 are faces, 8..15 saliency, 4 per second)
    const dot = (id: string, at: number) => ({ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [40, 40], fill: "white", at, duration: 1, id });
    for (const [id, at, subject, warnings] of [
      ["shp2", 3, "saliency", [WARN.saliency]], ["shp3", 0, "face", []], ["shp4", 1.5, "mixed", [WARN.mixed(2, 5)]],
    ] as [string, number, string, string[]][]) {
      process.env.FAKE_SUBJECT = "mixed";
      const o: any = (await applyPrep(T, [dot(id, at), { op: "track_to", id, target: "vid1", fps: 4 }]).catch((e) => [e]))[1];
      delete process.env.FAKE_SUBJECT;
      check(`track_to without a box over ${at}-${at + 1} s: the summary describes the samples it followed (${subject})`, shape(o.subject, o.warnings ?? []) === shape(subject, warnings) && o.attached_to === "vid1", o);
    }
    const tb: any = (await applyPrep(T, [{ op: "track_to", id: "shp1", target: "vid1", box: [400, 400, 200, 200], at: 1, fps: 10 }]).catch((e) => [e]))[0];
    check("track_to with a box has no subject fields", tb.subject === undefined && tb.warnings === undefined && tb.attached_to === "vid1", tb);
  } finally { delete process.env.FAKE_SUBJECT; }
}

console.log("the face model: descriptor, job, gate, download");
{
  const { createHash } = await import("node:crypto");
  const { createServer } = await import("node:http");
  const { basename } = await import("node:path");
  const { FACE_MODEL } = V;
  check("the face model is pinned: a name, an https URL at a full commit, a sha256 and a size",
    FACE_MODEL?.name === FACE && /^https:\/\/.*\/[0-9a-f]{40}\/.*\.onnx$/.test(FACE_MODEL?.url ?? "") && FACE_MODEL?.sha256 === "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4" && FACE_MODEL?.bytes === 232589, FACE_MODEL);
  const mainCache = process.env.AGENTCUT_CACHE!, jobsLog = join(tmp, "subject-jobs.jsonl");
  const jobs = () => (existsSync(jobsLog) ? readFileSync(jobsLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as Record<string, any>[];
  const inCache = async <T>(cache: string, f: () => T | Promise<T>): Promise<T> => {
    process.env.AGENTCUT_CACHE = cache;
    try { return await f(); } finally { process.env.AGENTCUT_CACHE = mainCache; }
  };
  const fresh = (name: string) => { const d = join(tmp, `fm-${name}`); mkdirSync(d, { recursive: true }); return d; };
  const faceFile = (cache: string) => join(cache, "models", FACE, `${FACE}.onnx`);
  const caught = async (f: () => unknown) => { try { await f(); return null as any; } catch (e: any) { return e; } };
  process.env.FAKE_JOB_LOG = jobsLog;
  try {
    // 2. the job hands the cached model's absolute path to the helper; the cache key does not contain it
    const before = jobs().length, rb = join(m, "rb.mp4");
    const sub: any = await api.analyze.subject(rb, 6.5);
    const job = jobs()[before];
    check("the helper job carries face_model = the cached model's path and face_min = FACE_MIN", sub.cached === false && jobs().length === before + 1 && job?.cmd === "subject" && job.face_model === faceFile(mainCache) && typeof job.face_min === "number" && job.face_min === V.FACE_MIN, { job, want: faceFile(mainCache) });
    const A = fresh("key-a"), B = fresh("key-b"), R = join(tmp, "key-root");
    await hashFile(rb);
    const jobIn = (cache: string) => inCache(cache, () => V.subjectJob(rb, { fps: 6, duration: 4, container_start: 0, pre: 0.25, video_start: 0, srcW: 640, srcH: 360, root: R }));
    const ja = await jobIn(A), jb = await jobIn(B);
    check("the cache key is the same under two cache roots, while face_model follows the root", basename(ja.file) === basename(jb.file) && ja.job.face_model === faceFile(A) && jb.job.face_model === faceFile(B), { a: ja.file, b: jb.file, fa: ja.job.face_model, fb: jb.job.face_model });
    { // the key is the hash of the job's own parameters (the path and the model file excluded), face_min among them
      const { path: _path, face_model: _model, model_sha256: _sha, ...params } = ja.job, keyOf = (p: unknown) => `subject-${V.cacheKey(rb, p)}.json`;
      check("the cache key covers face_min: it is the key of the job's parameters, and another face_min gives another key",
        typeof params.face_min === "number" && basename(ja.file) === keyOf(params) && basename(ja.file) !== keyOf({ ...params, face_min: V.FACE_MIN + 0.05 }), { params, file: ja.file });
    }
    check("the key names no path of this machine", !ja.file.includes(A) && !basename(ja.file).includes(FACE) && JSON.stringify(ja.job).includes(FACE_MODEL?.sha256?.slice(0, 12) ?? "no-sha"), ja.job);

    // 3. the gate: no model and no allow_download -> model_not_cached, and uv is never started
    const G = fresh("gate"), calls0 = nCalls(), jobs0 = jobs().length;
    const ns = await inCache(G, () => caught(() => api.analyze.subject(rb, 7.5)));
    check("analyze_subject without the model and without allow_download -> model_not_cached", ns?.code === "model_not_cached" && ns.message.includes(FACE) && !/remove_background/.test(ns.message), { code: ns?.code, message: ns?.message });
    check("  the hint names the file, allow_download and the size", ns?.hint?.includes(faceFile(G)) && ns.hint.includes("allow_download") && ns.hint.includes("0.23"), ns?.hint);
    check("  uv was never started and no model file was written", nCalls() === calls0 && jobs().length === jobs0 && !existsSync(join(G, "models")), { calls: nCalls() - calls0, models: existsSync(join(G, "models")) });
    const E = join(tmp, "gate-subject");
    api.create(E, { preset: "reels" });
    await apply(E, [{ op: "add_clip", track: "main", src: rb, duration: 4 }, { op: "auto_reframe", id: "vid1", fps: 7 }]);
    const st: any = await inCache(G, () => api.prepareStatus(E));
    check("prepare status lists the face model in models_to_download", st.models_to_download?.length === 1 && st.models_to_download[0].model === FACE && st.models_to_download[0].approx_mb === 0.23 && st.models_to_download[0].path === faceFile(G), st);
    for (const [what, opts] of [["", undefined], [" (allow_download false)", { allowDownload: false }]] as const) {
      const np = await inCache(G, () => caught(() => api.prepare(E, opts)));
      check(`prepare without allow_download${what}: model_not_cached, no job started`, np?.code === "model_not_cached" && np.message.includes(FACE) && !/remove_background/.test(np.message) && np.hint.includes("allow_download") && nCalls() === calls0 && jobs().length === jobs0, { code: np?.code, message: np?.message });
    }
    { // prepare's batch gate: a mixed batch (a job that needs the missing face model, a job that needs no model) is refused whole, before any job starts
      const G2 = fresh("gate-mixed"), M2 = join(tmp, "gate-mixed-project");
      await inCache(G2, () => seedModel("u2netp"));
      api.create(M2, { preset: "reels" });
      await apply(M2, [{ op: "add_clip", track: "main", src: rb, duration: 4 }, { op: "remove_background", id: "vid1" }, { op: "auto_reframe", id: "vid1", fps: 11 }]);
      const tree = (d: string) => (existsSync(d) ? readdirSync(d, { recursive: true }).map(String).sort().join("|") : null);
      const calls1 = nCalls(), jobs1 = jobs().length, g2 = tree(G2), m2 = tree(join(M2, ".agentcut"));
      const mst: any = await inCache(G2, () => api.prepareStatus(M2));
      check("a mixed batch: status lists the missing face model, the matte job needs no model", mst.missing.map((x: any) => x.kind).sort().join() === "matte,subject" && mst.models_to_download.map((x: any) => x.model).join() === FACE, mst);
      const mp = await inCache(G2, () => caught(() => api.prepare(M2)));
      check("a mixed batch: prepare -> model_not_cached for the face model only, and no job started (uv not run for either job, nothing new in either cache)",
        mp?.code === "model_not_cached" && mp.message.includes(FACE) && !mp.message.includes("u2netp") && nCalls() === calls1 && jobs().length === jobs1 && tree(G2) === g2 && tree(join(M2, ".agentcut")) === m2,
        { code: mp?.code, message: mp?.message, calls: nCalls() - calls1, g2: tree(G2), m2: tree(join(M2, ".agentcut")) });
    }
    // the CLI runs with a stub fetch loaded by --preload (the test's own file; no network, no product switch): it records the URL it was asked for
    const fetchLog = join(tmp, "cli-fetch.log"), fetchStub = join(tmp, "cli-fetch-stub.ts");
    writeFileSync(fetchStub, `import { appendFileSync } from "node:fs";\nglobalThis.fetch = (async (u: unknown) => { appendFileSync(${JSON.stringify(fetchLog)}, String(u) + "\\n"); return new Response("no", { status: 404 }); }) as typeof fetch;\n`);
    const fetched1 = () => (existsSync(fetchLog) ? readFileSync(fetchLog, "utf8").split("\n").filter(Boolean) : []);
    const cli = (cache: string, ...a: string[]) => spawnSync(process.execPath, ["--no-install", "--preload", fetchStub, CLI_TS, "subject", rb, "--fps", "8.5", ...a], { encoding: "utf8", env: { ...process.env, AGENTCUT_CACHE: cache } });
    const c1 = cli(G), c1j = JSON.parse(c1.stdout || "{}");
    check("CLI subject without --allow-download and without the model: model_not_cached, non-zero exit, uv not started, nothing fetched", c1.status !== 0 && c1j.error?.code === "model_not_cached" && nCalls() === calls0 && fetched1().length === 0, { status: c1.status, out: c1.stdout.slice(0, 300), fetched: fetched1() });
    const c1a = cli(G, "--allow-download"), c1aj = JSON.parse(c1a.stdout || "{}");
    check("CLI subject --allow-download without the model: the request reaches the download of the face model (stub answers 404 -> model_download_failed), uv not started",
      c1a.status !== 0 && c1aj.error?.code === "model_download_failed" && fetched1().join() === FACE_MODEL.url && nCalls() === calls0, { status: c1a.status, out: c1a.stdout.slice(0, 300), fetched: fetched1() });
    // with allow_download, compute fetches the face model first; a failed fetch stops it before the helper (fetch stubbed: no network)
    const realFetch = globalThis.fetch, fetched: string[] = [];
    globalThis.fetch = (async (u: any) => { fetched.push(String(u)); return new Response("no", { status: 404 }); }) as typeof fetch;
    const df = await inCache(G, () => caught(() => api.analyze.subject(rb, 7.5, true))).finally(() => { globalThis.fetch = realFetch; });
    check("analyze_subject with allow_download and no model: compute fetches the face model; a failed fetch -> model_download_failed, uv not started, nothing written",
      df?.code === "model_download_failed" && fetched.length === 1 && fetched[0] === FACE_MODEL.url && nCalls() === calls0 && !existsSync(join(G, "models")), { code: df?.code, fetched, calls: nCalls() - calls0 });
    seedFaceIn(G);
    const stOk: any = await inCache(G, () => api.prepareStatus(E));
    check("once the model file is in place nothing is left to download", stOk.models_to_download.length === 0, stOk);
    const okp: any = await inCache(G, () => api.prepare(E));
    check("  and prepare runs the helper with that file", okp.ready === true && nCalls() === calls0 + 1 && jobs().at(-1)?.face_model === faceFile(G), { ready: okp.ready, job: jobs().at(-1) });
    const c2 = cli(G, "--allow-download"), c2j = JSON.parse(c2.stdout || "{}");
    check("CLI subject --allow-download with the model present runs and says what it followed", c2.status === 0 && c2j.ok === true && typeof c2j.subject === "string" && Array.isArray(c2j.samples), { status: c2.status, out: c2.stdout.slice(0, 300) });

    // a helper that fails with the model present: the hint names the file
    const failUv = fakePath(join(tmp, "fail-subject-uv"));
    writeFake(failUv, `#!/usr/bin/env node\nprocess.stderr.write("stub load failure\\n"); process.exit(1);\n`);
    process.env.AGENTCUT_UV = failUv;
    const bad = await inCache(G, () => caught(() => api.analyze.subject(rb, 9.5)));
    process.env.AGENTCUT_UV = fake;
    check("subject helper fails with the model present: vision_failed, the hint names the model file and allow_download", bad?.code === "vision_failed" && bad.hint.includes(`the model file ${faceFile(G)} may be damaged`) && bad.hint.includes("allow_download") && /probe_media/.test(bad.hint), { code: bad?.code, hint: bad?.hint });

    // 5. capabilities
    const caps = (cache: string) => inCache(cache, () => (api.capabilities() as any));
    const cOff = await caps(fresh("caps-off")), cOn = await caps(G);
    check("capabilities: engines.vision.face_model is not cached in an empty cache", JSON.stringify(cOff.engines.vision.face_model) === JSON.stringify({ name: FACE, approx_mb: 0.23, cached: false }), cOff.engines.vision);
    check("capabilities: engines.vision.face_model is cached once the file is there, and matte_models stays", JSON.stringify(cOn.engines.vision.face_model) === JSON.stringify({ name: FACE, approx_mb: 0.23, cached: true }) && cOn.matte_models.length === 6 && cOn.engines.vision.matte_models === "see matte_models", cOn.engines.vision);

    // 4. downloadModel against a local server (never the product URL)
    const good = Buffer.from("not a real model: some bytes for a local download test"), other = Buffer.from(good.toString().replace("some", "SOME"));
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const hits = new Map<string, number>(); // requests per path
    let open502 = 0;
    const openAtRequest: number[] = []; // /open502 responses still open when the next request came
    const server = createServer((req, res) => {
      const send = (code: number, body: Buffer) => { res.writeHead(code, { "content-length": body.length }); res.end(body); };
      const hit = (hits.get(req.url!) ?? 0) + 1;
      hits.set(req.url!, hit);
      if (req.url === "/flaky") return hit <= 2 ? send(502, Buffer.from("bad gateway")) : send(200, good); // fails twice, then serves
      if (req.url === "/down" || req.url === "/down-abort") return send(502, Buffer.from("bad gateway"));
      if (req.url === "/mixed") return send(hit === 2 ? 503 : 502, Buffer.from("unavailable"));
      if (req.url === "/open502") { // an error body that never ends: each try must close it before the next request
        openAtRequest.push(open502);
        open502++;
        res.on("close", () => open502--);
        res.writeHead(502, { "content-length": 1000 });
        res.write("x");
        return;
      }
      if (req.url === "/cut") { // the first transfer breaks after 10 bytes; the next one is whole
        if (hit > 1) return send(200, good);
        res.writeHead(200, { "content-length": good.length });
        res.write(good.subarray(0, 10));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      if (req.url === "/hold") { res.writeHead(200, { "content-length": good.length }); res.write(good.subarray(0, 5)); return; } // never finishes
      if (req.url === "/slow") { // keeps sending, in small pieces, for longer than the idle limit the rows below use
        res.writeHead(200, { "content-length": good.length });
        let at = 0;
        const t = setInterval(() => { if (at >= good.length) { clearInterval(t); res.end(); } else res.write(good.subarray(at, (at += 6))); }, 100);
        res.on("close", () => clearInterval(t));
        return;
      }
      if (req.url === "/ok") send(200, good);
      else if (req.url === "/other") send(200, other);
      else if (req.url === "/short") send(200, good.subarray(0, 10));
      else if (req.url === "/long") send(200, Buffer.concat([good, good]));
      else send(404, Buffer.from("no"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const desc = (name: string, path: string) => ({ name, url: `http://127.0.0.1:${port}${path}`, sha256: sha(good), bytes: good.length });
    const D = fresh("download");
    // what a failed download may leave in a models dir: no model or temp file (empty directories may remain)
    const left = (cache: string) => (existsSync(join(cache, "models")) ? readdirSync(join(cache, "models"), { recursive: true }).map(String).filter((f) => f.includes(".part-") || f.endsWith(".onnx")) : []);
    try {
      await inCache(D, async () => {
        const down = (name: string, path: string) => caught(() => V.downloadModel(desc(name, path)));
        for (const [what, path] of [["the right size with other bytes (sha256 differs)", "/other"], ["a body shorter than the size", "/short"], ["a body longer than the size", "/long"], ["an HTTP 404", "/missing"]] as const) {
          const e = await down("test_model_bad", path);
          check(`downloadModel: ${what} -> model_download_failed, hint names the URL and the target path, no file left`,
            e?.code === "model_download_failed" && e.hint.includes(desc("x", path).url) && e.hint.includes(join(D, "models", "test_model_bad", "test_model_bad.onnx")) && left(D).length === 0, { code: e?.code, message: e?.message, hint: e?.hint, left: left(D) });
        }
        // the download does not depend on AbortSignal.any
        const any = AbortSignal.any;
        (AbortSignal as any).any = undefined;
        const ok = await caught(() => V.downloadModel(desc("test_model_ok", "/ok")));
        (AbortSignal as any).any = any;
        const file = join(D, "models", "test_model_ok", "test_model_ok.onnx");
        check("downloadModel: the right bytes are written, and only that file (without AbortSignal.any)", ok === null && existsSync(file) && readFileSync(file).equals(good) && readdirSync(join(D, "models", "test_model_ok")).join() === "test_model_ok.onnx" && V.modelCached("test_model_ok") && V.modelFile("test_model_ok") === file, { ok, listing: existsSync(join(D, "models")) && readdirSync(join(D, "models"), { recursive: true }) });
      });
      const H = fresh("download-abort"), ac = new AbortController(), reason = new Error("stopped by the caller");
      const listing = (cache: string) => (existsSync(join(cache, "models")) ? readdirSync(join(cache, "models"), { recursive: true }).map(String) : []);
      let during: string[] = [];
      void (async () => { // the body is streamed: once the first bytes are in, they sit in a temp file beside the target; then the caller aborts
        for (let i = 0; i < 250 && !during.some((f) => f.includes(".part-")); i++) { await sleep(20); during = listing(H); }
        ac.abort(reason);
      })();
      const t0 = Date.now(), ab = await inCache(H, () => caught(() => V.downloadModel(desc("test_model_hold", "/hold"), ac.signal))), took = Date.now() - t0;
      // well under the 60 s idle limit: the caller's abort itself stopped the transfer
      check("downloadModel: the body goes to a temp file as it arrives; a caller abort mid-body rejects at once with the caller's reason, no file left", ab === reason && took < 10_000 && during.some((f) => f.includes(".part-")) && left(H).length === 0, { got: String(ab?.message ?? ab), took, during, after: left(H) });
      // the idle limit is shortened for these two rows (the third argument of downloadModel, which callers leave at 60 s)
      const S = fresh("download-stall"), ts = Date.now(), stalled = await inCache(S, () => caught(() => V.downloadModel(desc("test_model_stall", "/hold"), undefined, 300))), tookStall = Date.now() - ts;
      check("downloadModel: a body that stops sending fails after the idle limit, model_download_failed 'no data for', no file left", stalled?.code === "model_download_failed" && /no data for/.test(stalled.message) && tookStall < 10_000 && left(S).length === 0, { code: stalled?.code, message: stalled?.message, tookStall, after: left(S) });
      { // a failure the host may not repeat is tried again, 3 times in all after 0.5 and 2 s; any other status is not
        const F = fresh("download-flaky"), t0 = Date.now(), seq: number[] = [];
        const flaky = await inCache(F, () => caught(() => V.downloadModel(desc("test_model_flaky", "/flaky"), undefined, undefined, (b) => seq.push(b)))), took = Date.now() - t0;
        check("downloadModel: HTTP 502 twice, then the model: written on the third request, after the 0.5 and 2 s waits; onBytes starts at 0 on each try",
          flaky === null && hits.get("/flaky") === 3 && took >= 2500 && readFileSync(join(F, "models", "test_model_flaky", "test_model_flaky.onnx")).equals(good) && seq.filter((b) => b === 0).length === 3 && seq.at(-1) === good.length,
          { flaky: flaky?.message, hits: hits.get("/flaky"), took, seq });
        const G = fresh("download-down"), down = await inCache(G, () => caught(() => V.downloadModel(desc("test_model_down", "/down"))));
        check("downloadModel: HTTP 502 on every try: model_download_failed after 3 requests, the message names the status and the tries and blames the network or host, no file left",
          down?.code === "model_download_failed" && hits.get("/down") === 3 && /HTTP 502/.test(down.message) && /3 tries/.test(down.message) && /network or the model's host/.test(down.message) && left(G).length === 0,
          { code: down?.code, message: down?.message, hits: hits.get("/down"), left: left(G) });
        check("downloadModel: HTTP 404 is not tried again (1 request)", hits.get("/missing") === 1, { hits: hits.get("/missing") });
        const mixed = await inCache(fresh("download-mixed"), () => caught(() => V.downloadModel(desc("test_model_mixed", "/mixed"))));
        check("downloadModel: tries that fail differently are each named, in order", mixed?.code === "model_download_failed" && /HTTP 502, then HTTP 503, then HTTP 502, on 3 tries/.test(mixed.message), { message: mixed?.message });
        const op = await inCache(fresh("download-open"), () => caught(() => V.downloadModel(desc("test_model_open", "/open502"))));
        for (let i = 0; i < 40 && open502 > 0; i++) await sleep(50); // the last close event may come a moment after the rejection
        const closed = open502 === 0;
        check("downloadModel: an error status whose body never ends: each try closes it before the next request, and none is open after the download failed",
          op?.code === "model_download_failed" && hits.get("/open502") === 3 && JSON.stringify(openAtRequest) === "[0,0,0]" && closed, { message: op?.message, openAtRequest, open502 });
        const K = fresh("download-cut"), cut = await inCache(K, () => caught(() => V.downloadModel(desc("test_model_cut", "/cut"))));
        const cutDir = join(K, "models", "test_model_cut");
        check("downloadModel: a transfer cut off after some bytes is tried again from the start: the whole model is written on the second request, and no part file is left",
          cut === null && hits.get("/cut") === 2 && readFileSync(join(cutDir, "test_model_cut.onnx")).equals(good) && readdirSync(cutDir).join() === "test_model_cut.onnx", { cut: cut?.message, hits: hits.get("/cut"), files: existsSync(cutDir) && readdirSync(cutDir) });
        const ac2 = new AbortController(), why = new Error("stopped while waiting"), t1 = Date.now();
        setTimeout(() => ac2.abort(why), 1000); // during the 2 s wait after the second try
        const waiting = await inCache(fresh("download-wait-abort"), () => caught(() => V.downloadModel(desc("test_model_wa", "/down-abort"), ac2.signal))), tookW = Date.now() - t1;
        check("downloadModel: an abort during a wait between tries rejects at once with the caller's reason, and no further request is sent",
          waiting === why && tookW < 1800 && hits.get("/down-abort") === 2, { got: String(waiting?.message ?? waiting), tookW, hits: hits.get("/down-abort") });
      }
      const L = fresh("download-slow"), tl = Date.now(), slow = await inCache(L, () => caught(() => V.downloadModel(desc("test_model_slow", "/slow"), undefined, 400))), tookSlow = Date.now() - tl;
      const slowFile = join(L, "models", "test_model_slow", "test_model_slow.onnx");
      check("downloadModel: a body that keeps sending succeeds although the whole transfer takes longer than the idle limit", slow === null && tookSlow > 400 && existsSync(slowFile) && readFileSync(slowFile).equals(good) && listing(L).length === 2, { slow: slow?.message, tookSlow, after: listing(L) });
      { // byte progress: 0 before the request, then a rising sequence that ends at the pin's size; a throwing callback passes through
        const seq: number[] = [];
        const sq = await inCache(fresh("download-seq"), () => caught(() => V.downloadModel(desc("test_model_seq", "/slow"), undefined, 400, (b) => seq.push(b))));
        check("downloadModel: onBytes reports 0 first, then a rising sequence that ends at exactly the pin's bytes", sq === null && seq[0] === 0 && seq.length > 2 && seq.slice(1).every((b, i) => b > seq[i]) && seq.at(-1) === good.length, { sq: sq?.message, seq });
        const sentinel = new Error("callback stop"), C = fresh("download-callback");
        const thrown = await inCache(C, () => caught(() => V.downloadModel(desc("test_model_cb", "/slow"), undefined, 400, (b) => { if (b > 0) throw sentinel; })));
        check("downloadModel: an error thrown by onBytes passes through unchanged, not as model_download_failed, and no model or temp file is left", thrown === sentinel && left(C).length === 0, { thrown: String(thrown?.message ?? thrown), left: left(C) });
        if (process.platform !== "win32" && process.getuid?.() !== 0) { // its part file cannot be removed (the folder made read-only mid-download, as Windows holds
          // a file a moment after its writer exited): the download's own error stays, not the cleanup's, and the part file stays
          const R = fresh("download-locked"), dir = join(R, "models", "test_model_lock");
          const e = await inCache(R, () => caught(() => V.downloadModel(desc("test_model_lock", "/other"), undefined, 400, (b) => { if (b > 0 && existsSync(dir)) chmodSync(dir, 0o500); })));
          if (existsSync(dir)) chmodSync(dir, 0o700);
          const parts = existsSync(dir) ? readdirSync(dir).filter((f) => f.includes(".part-")) : [];
          check("downloadModel: a part file that cannot be removed keeps the download's own error (model_download_failed, sha256 differs); the part file stays",
            e?.code === "model_download_failed" && /sha256/.test(e.message) && parts.length > 0, { code: e?.code, message: e?.message, parts });
        }
      }
      { // a killed download leaves its part file; the next download of that model removes only a dead process's exact part names
        const Z = fresh("download-parts"), dir = join(Z, "models", "test_model_ok");
        mkdirSync(dir, { recursive: true });
        const dead = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
        const { HOST_TAG } = await import("../src/safe-write.ts"), other = HOST_TAG === "00000000" ? "11111111" : "00000000"; // another machine's tag
        const name = (pid: number, tag: string, model = "test_model_ok", host = HOST_TAG) => `${model}.part-${pid}-${host}-${tag}.onnx`;
        const part = (pid: number, tag: string, model = "test_model_ok", host = HOST_TAG) => join(dir, name(pid, tag, model, host));
        const outside = join(Z, "outside.bin");
        writeFileSync(outside, "outside");
        writeFileSync(part(dead, "aaaaaaaaaaaa"), "dead process");
        writeFileSync(part(process.pid, "bbbbbbbbbbbb"), "live process");
        symlink(outside, part(dead, "cccccccccccc")); // the right name, but a link
        writeFileSync(part(dead, "dd"), "a name partSibling never makes");
        writeFileSync(part(dead, "ffffffffffff", "test_model_ok", other), "another machine's part"); // a dead pid here means nothing there
        writeFileSync(join(dir, `test_model_ok.part-${dead}-abababababab.onnx`), "an untagged name");
        writeFileSync(part(dead, "eeeeeeeeeeee", "test_model_other"), "another model's part");
        const dl = await inCache(Z, () => caught(() => V.downloadModel(desc("test_model_ok", "/ok"))));
        const kept = readdirSync(dir).sort(), want = ["test_model_ok.onnx", name(dead, "cccccccccccc"), name(dead, "dd"), name(dead, "ffffffffffff", "test_model_ok", other), `test_model_ok.part-${dead}-abababababab.onnx`, name(process.pid, "bbbbbbbbbbbb"), name(dead, "eeeeeeeeeeee", "test_model_other")].sort();
        check("downloadModel: the part file of a dead process is removed by the next download of that model, and the download itself succeeds", dl === null && !existsSync(part(dead, "aaaaaaaaaaaa")) && readFileSync(join(dir, "test_model_ok.onnx")).equals(good), { dl: dl?.message, kept });
        check("downloadModel: a live process's part file is kept, with its content", kept.includes(name(process.pid, "bbbbbbbbbbbb")) && readFileSync(part(process.pid, "bbbbbbbbbbbb"), "utf8") === "live process", { kept });
        check("downloadModel: a link with the matching name, a name partSibling never makes, an untagged name, another machine's tag and another model's part are left alone, and the link's target is not touched",
          JSON.stringify(kept) === JSON.stringify(want) && lstat(part(dead, "cccccccccccc")).isSymbolicLink() && readFileSync(outside, "utf8") === "outside", { kept, want });
      }
      { // scripts/test-models.ts: what AGENTCUT_TEST_VISION_MODELS must hold, and the refresh that fills it
        const { modelProblems, fillModels } = await import("../scripts/test-models.ts");
        const Q = fresh("models-dir"), mdir = join(Q, "models"), put = (name: string, body: Buffer | string) => { mkdirSync(join(mdir, name), { recursive: true }); writeFileSync(join(mdir, name, `${name}.onnx`), body); };
        put("t_ok", good);
        put("t_bad", other);
        put("t_real", good);
        mkdirSync(join(mdir, "t_link"), { recursive: true });
        symlink(join(mdir, "t_real", "t_real.onnx"), join(mdir, "t_link", "t_link.onnx")); // the right bytes behind a link
        mkdirSync(join(mdir, "t_dir", "t_dir.onnx"), { recursive: true }); // a directory where the file goes
        writeFileSync(join(mdir, "t_file"), "a file where the model's dir goes"); // lstat under it fails with ENOTDIR on POSIX
        const probs = (() => { try { return modelProblems(mdir, ["t_ok", "t_missing", "t_bad", "t_link", "t_dir", "t_file"].map((n) => desc(n, "/ok"))); } catch (e) { return String(e); } })();
        check("modelProblems: a pinned file passes; a missing one, one with other bytes, a link, a directory and a path under a file are each named, and none throws",
          JSON.stringify(probs) === JSON.stringify(["t_missing: missing", "t_bad: sha256 differs", "t_link: not a regular file", "t_dir: not a regular file", process.platform === "win32" ? "t_file: missing" : "t_file: unreadable (ENOTDIR)"]), probs);
        const failed = await inCache(Q, () => caught(() => fillModels(Q, [{ ...desc("t_bad", "/other"), sha256: sha(Buffer.from("a third body")) }])));
        check("fillModels: a refresh whose download is written but fails its sha256 check keeps the old file as it was", failed?.code === "model_download_failed" && /sha256/.test(failed.message) && existsSync(join(mdir, "t_bad", "t_bad.onnx")) && readFileSync(join(mdir, "t_bad", "t_bad.onnx")).equals(other), { code: failed?.code, message: failed?.message });
        // t_dir's URL answers 404: a download tried first would fail as model_download_failed, not with this error; t_first, listed before it, would be fetched
        const blocked = await inCache(Q, () => caught(() => fillModels(Q, [desc("t_first", "/ok"), desc("t_dir", "/missing")])));
        check("fillModels: a directory at any model's file path is refused before any download, and the error says to remove it",
          blocked?.code === undefined && /is a directory/.test(blocked?.message ?? "") && /remove it/.test(blocked.message) && !existsSync(join(mdir, "t_first")), { code: blocked?.code, blocked: blocked?.message, first: existsSync(join(mdir, "t_first")) });
        let lines: string[] = [];
        const filled = await inCache(Q, () => caught(async () => { lines = await fillModels(Q, [desc("t_ok", "/ok"), desc("t_bad", "/ok"), desc("t_new", "/ok")]); }));
        check("fillModels: a pinned model is kept, one with other bytes is replaced, a missing one is fetched, and each is reported",
          filled === null && ["t_bad", "t_new"].every((n) => readFileSync(join(mdir, n, `${n}.onnx`)).equals(good)) && JSON.stringify(lines) === JSON.stringify(["t_ok: ok", "t_bad: fetched (was sha256 differs)", "t_new: fetched (was missing)"]), { filled: filled?.message, lines });
      }
      if (process.getuid?.() !== 0) { // copyModels from a read-only models dir (a locked test env): the copies can be removed, so the suite's tmp dir can
        const { copyModels } = await import("../scripts/test-models.ts");
        const ro = fresh("models-ro"), C = fresh("models-copy"), names = ["t_one", "t_two"], files = names.map((n) => join(C, "models", n, `${n}.onnx`));
        for (const n of names) { mkdirSync(join(ro, n)); writeFileSync(join(ro, n, `${n}.onnx`), good); chmodSync(join(ro, n, `${n}.onnx`), 0o444); chmodSync(join(ro, n), 0o555); }
        chmodSync(ro, 0o555);
        const writable = (d: string): void => { chmodSync(d, 0o755); for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) writable(join(d, e.name)); };
        let removed = "";
        try {
          copyModels(ro, names.map((n) => desc(n, "/ok")), C);
          const same = files.every((f) => readFileSync(f).equals(good));
          try { rmSync(C, { recursive: true, force: true }); removed = existsSync(C) ? "left" : "ok"; } catch (e: any) { removed = e.code; }
          check("copyModels: the copies of a read-only models dir hold its bytes and can be removed with their folder", same && removed === "ok", { same, removed });
        } finally { writable(ro); if (existsSync(C)) writable(C); }
      }
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    const refused = await inCache(fresh("download-closed"), () => caught(() => V.downloadModel(desc("test_model_closed", "/ok"))));
    check("downloadModel: a server that is gone -> model_download_failed", refused?.code === "model_download_failed", { code: refused?.code, message: refused?.message });
  } finally { delete process.env.FAKE_JOB_LOG; process.env.AGENTCUT_CACHE = mainCache; process.env.AGENTCUT_UV = fake; }
}

// ---------------------------------------------------------------- the helper's Python range, and the pinned u2netp
console.log("the vision helper's Python range and the u2netp pin");
{
  const { createHash } = await import("node:crypto");
  const logFile = join(tmp, "py-runs.jsonl"), pyUv = fakePath(join(tmp, "py-uv"));
  // records argv and the u2netp file as the helper would find it under U2NET_HOME, then fails with FAKE_PY_ERR on stderr
  writeFake(pyUv, `#!/usr/bin/env node
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
const home = process.env.U2NET_HOME ?? null;
let model = null;
if (home) try { const f = join(home, "models", "u2netp", "u2netp.onnx"); model = { sha: createHash("sha256").update(readFileSync(f)).digest("hex"), mode: lstatMode(f) }; } catch {}
function lstatMode(f) { return statSync(f).mode & 0o777; }
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), home, model }) + "\\n");
process.stderr.write((process.env.FAKE_PY_ERR ?? "boom") + "\\n"); process.exit(2);
`);
  type PyRun = { argv: string[]; home: string | null; model: { sha: string; mode: number } | null };
  const pyRuns = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as PyRun[];
  const caught = async (f: () => unknown) => { try { await f(); return null as any; } catch (e: any) { return e; } };
  const rb = join(m, "rb.mp4"), keep = process.env.AGENTCUT_CACHE!, sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  let n = 0;
  const root = () => { const d = join(tmp, `py-root-${n++}`); mkdirSync(d); return d; }; // a fresh project dir: nothing is cached
  await hashFile(rb);
  const jobs = {
    subject: () => V.subjectJob(rb, { fps: 10, duration: 1, container_start: 0, pre: 0.25, video_start: 0, srcW: 640, srcH: 360, root: root() }),
    track: () => V.trackJob(rb, { start: 0, duration: 1, at: 0, shown: 0, box: [0.4, 0.4, 0.2, 0.2], container_start: 0, pre: 0.25, video_start: 0, srcW: 640, srcH: 360, root: root() }),
    matte: () => V.matteJob(rb, { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: 10, duration: 1, container_start: 0, srcW: 640, srcH: 360, root: root() }),
  };
  /** compute one job under the failing uv; the run it logged, and the error */
  const go = async (job: ReturnType<(typeof jobs)[keyof typeof jobs]>, allow: boolean) => {
    const before = pyRuns().length, e = await caught(() => V.compute(job, undefined, undefined, allow));
    return { run: pyRuns().slice(before)[0], runs: pyRuns().length - before, e };
  };
  process.env.AGENTCUT_UV = pyUv;
  try {
    { // the args are built once for every helper, so one kind observes them
      const off = await go(jobs.track(), false), on = await go(jobs.track(), true), at = off.run?.argv.indexOf("--python") ?? -1;
      check("uv gets --python with the pinned range", at >= 0 && off.run.argv[at + 1] === ">=3.12,<3.14" && on.run?.argv[on.run.argv.indexOf("--python") + 1] === ">=3.12,<3.14", { off: off.run?.argv, on: on.run?.argv });
      check("--no-python-downloads is passed without allow_download and left out with it", off.run?.argv.includes("--no-python-downloads") === true && on.run?.argv.includes("--no-python-downloads") === false, { off: off.run?.argv, on: on.run?.argv });
    }
    { // every matte job carries its model's sha256 and file, and the helper job holds no download switch; the face job carries the face model's
      const jobOf = (r: PyRun) => JSON.parse(r.argv.at(-1)!);
      const u2netp = jobOf((await go(jobs.matte(), false)).run), face = jobOf((await go(jobs.subject(), false)).run);
      check("the matte job reaching the helper carries the model's sha256 and file, and no allow_download", u2netp.model_sha256 === M.MATTE_PINS.u2netp.sha256 && u2netp.model_file === V.modelFile("u2netp") && !("allow_download" in u2netp), u2netp);
      check("every matte model's job carries that model's sha256 and file", M.MATTE_MODELS.every((name) => { const j = V.matteJob(rb, { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: 10, duration: 1, container_start: 0, srcW: 640, srcH: 360, model: name, root: root() }).job; return j.model_sha256 === M.MATTE_PINS[name].sha256 && j.model_file === V.modelFile(name); }));
      check("every matte model has a pin: its own name, an https url ending /<name>.onnx (RVM: /rvm_mobilenetv3_fp32.onnx), 64 hex sha256, bytes > 0, and a size in whole MB",
        M.MATTE_MODELS.length === 6 && M.MATTE_MODELS.every((name) => { const p = M.MATTE_PINS[name]; return p.name === name && p.url.startsWith("https://") && p.url.endsWith(name === "rvm_mobilenetv3" ? "/rvm_mobilenetv3_fp32.onnx" : `/${name}.onnx`) && /^[0-9a-f]{64}$/.test(p.sha256) && p.bytes > 0 && M.MATTE_MB[name] === Math.round(p.bytes / 1e6) && M.matteSize(name) === `~${M.MATTE_MB[name]} MB`; })
        && new Set(M.MATTE_MODELS.map((n) => M.MATTE_PINS[n].url)).size === 6);
      check("the subject job carries the face model's sha256", face.model_sha256 === V.FACE_MODEL.sha256 && face.face_model === V.modelFile(V.FACE_MODEL.name), face);
      process.env.FAKE_PY_ERR = "model file does not match its pinned sha256: " + V.modelFile("u2netp");
      const mm = await go(jobs.matte(), false);
      check("the helper refusing a model file: vision_failed, the hint names the file and says to delete it and run with allow_download=true",
        mm.e?.code === "vision_failed" && mm.e.hint.includes(V.modelFile("u2netp")) && /delete it/.test(mm.e.hint) && mm.e.hint.includes("allow_download=true") && !/network/.test(mm.e.hint), { code: mm.e?.code, hint: mm.e?.hint });
    }
    process.env.FAKE_PY_ERR = "error: No interpreter found for Python >=3.12, <3.14 in managed installations or search path";
    const ni = await go(jobs.track(), false);
    check("uv found no interpreter: vision_failed, the hint names the range, `uv python install 3.12` and allow_download=true, not network or model advice",
      ni.e?.code === "vision_failed" && ni.e.hint.includes(">=3.12,<3.14") && ni.e.hint.includes("uv python install 3.12") && ni.e.hint.includes("allow_download=true") && !/network|model/.test(ni.e.hint), { code: ni.e?.code, hint: ni.e?.hint });
    process.env.FAKE_PY_ERR = "could not put the helper in a kill-on-close job object (error 5): its ffmpeg children would outlive a hard kill";
    const nj = await go(jobs.track(), false);
    check("the helper could not join its job object (Windows): vision_failed, the message keeps the Windows error code, the hint names the job object, points to the error code, names nested jobs as the likely cause, not network or decode advice",
      nj.e?.code === "vision_failed" && nj.e.message.includes("(error 5)") && /job object/.test(nj.e.hint) && /error code/.test(nj.e.hint) && /nested jobs/.test(nj.e.hint) && !/network|probe_media/.test(nj.e.hint), { code: nj.e?.code, message: nj.e?.message, hint: nj.e?.hint });
    process.env.FAKE_PY_ERR = "boom";
    const other = await go(jobs.track(), false);
    check("any other helper failure keeps the network and decode hint", other.e?.code === "vision_failed" && /network access/.test(other.e.hint) && !/uv python install/.test(other.e.hint), { hint: other.e?.hint });

    // u2netp: AgentCut fetches it, checks sha256 and size, and only then lets the helper load it
    const U = M.MATTE_PINS.u2netp;
    const realFetch = globalThis.fetch, fetched: string[] = [];
    const serve = (body: Buffer) => { globalThis.fetch = (async (u: any) => { fetched.push(String(u)); return new Response(body); }) as typeof fetch; };
    const fresh = (name: string) => { const d = join(tmp, `u2-${name}`); mkdirSync(d, { recursive: true }); return d; };
    const inCache = async <T>(cache: string, f: () => Promise<T>) => { process.env.AGENTCUT_CACHE = cache; try { return await f(); } finally { process.env.AGENTCUT_CACHE = keep; } };
    const pin = { sha256: U.sha256, bytes: U.bytes };
    try {
      const W = fresh("wrong"), runs0 = pyRuns().length;
      serve(Buffer.alloc(U.bytes, 1)); // the right size, other content
      const bad = await inCache(W, () => go(jobs.matte(), true));
      check("a u2netp download with the wrong hash is refused: model_download_failed, no file written, the helper never started",
        bad.e?.code === "model_download_failed" && fetched.join() === U.url && pyRuns().length === runs0 && !(existsSync(join(W, "models")) && readdirSync(join(W, "models"), { recursive: true }).some((f) => String(f).endsWith(".onnx") || String(f).includes(".part-"))), { code: bad.e?.code, fetched, runs: pyRuns().length - runs0 });

      const good = Buffer.from("not a real model: some bytes for a local download test"), P = fresh("good");
      Object.assign(U, { sha256: sha(good), bytes: good.length }); // the pin of this row; restored below
      fetched.length = 0;
      serve(good);
      const ok = await inCache(P, () => go(jobs.matte(), true)), file = join(P, "models", "u2netp", "u2netp.onnx"), modeOf = () => (existsSync(file) ? lstat(file).mode & 0o777 : null);
      // Windows has no POSIX modes: Node reports a file that is not read-only as 0666 there
      const want = process.platform === "win32" ? 0o666 : 0o644 & ~Number.parseInt(spawnSync("sh", ["-c", "umask"], { encoding: "utf8" }).stdout.trim(), 8);
      check("a good u2netp download is written once, as the only file, at mode 0644 (0666 on Windows)", fetched.join() === U.url && existsSync(file) && readFileSync(file).equals(good)
        && readdirSync(join(P, "models", "u2netp")).join() === "u2netp.onnx" && modeOf() === want, { fetched, mode: modeOf(), want });
      check("the helper is pointed at the verified file: U2NET_HOME is the cache whose models/u2netp/u2netp.onnx holds the checked bytes when the helper starts",
        ok.runs === 1 && ok.run.home === P && ok.run.model?.sha === sha(good) && ok.run.model.mode === want, ok.run);
      fetched.length = 0;
      await inCache(P, () => go(jobs.matte(), true));
      check("a cached u2netp is not fetched again", fetched.length === 0, fetched);
    } finally { globalThis.fetch = realFetch; Object.assign(U, pin); delete process.env.FAKE_PY_ERR; process.env.AGENTCUT_CACHE = keep; process.env.AGENTCUT_UV = fake; }
  } finally { process.env.AGENTCUT_UV = fake; delete process.env.FAKE_PY_ERR; }
}

// ---------------------------------------------------------------- missing tool
console.log("missing uv");
process.env.AGENTCUT_UV = join(tmp, "no-such-uv");
await prepFails(P, [{ op: "auto_reframe", id: "vid1", fps: 3 }], "missing_dependency", "no uv -> missing_dependency with install hint (prepare)", ["needs uv"]);
await prepFails(B, [{ op: "remove_background", id: "vid2", model: "u2net" }], "missing_dependency", "no uv (matte) -> missing_dependency (prepare)");
await prepFails(P, [{ op: "auto_reframe", id: "vid1", fps: 3 }, { op: "remove_background", id: "vid1", model: "u2net" }], "missing_dependency",
  "no uv, mixed batch -> one missing_dependency naming both jobs and both downloads", ["remove_background", "subject analysis", "rembg", "opencv", " need uv"]);
{
  const keep = process.env.AGENTCUT_CACHE, G = join(tmp, "no-uv-cache"), realFetch = globalThis.fetch, fetched: string[] = [];
  const err = (f: () => Promise<unknown>) => f().then(() => null, (x) => x as any);
  const N = join(tmp, "no-uv-reel");
  let e: any, pe: any;
  try {
    mkdirSync(G);
    globalThis.fetch = (async (u: any) => { fetched.push(String(u)); return new Response("no", { status: 404 }); }) as typeof fetch;
    process.env.AGENTCUT_CACHE = G;
    api.create(N, { preset: "reels" });
    await apply(N, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4") }, { op: "auto_reframe", id: "vid1", fps: 5 }]);
    e = await err(() => api.analyze.subject(join(m, "rb.mp4"), 7.25, true)); pe = await err(() => api.prepare(N));
  } finally { globalThis.fetch = realFetch; process.env.AGENTCUT_CACHE = keep; }
  check("no uv, face model missing, downloads allowed -> missing_dependency and nothing fetched", e?.code === "missing_dependency" && fetched.length === 0 && !existsSync(join(G, "models")), { code: e?.code, fetched });
  check("no uv, face model missing, prepare without downloads -> missing_dependency (uv before the model gate)", pe?.code === "missing_dependency", { code: pe?.code });
}
check("core edits still work without uv", (await apply(B, [{ op: "update_clip", id: "vid2", set: { opacity: 0.5 } }]))[0].id === "vid2");

// ---------------------------------------------------------------- real helper (opt-in: downloads opencv/rembg via uv)
// Each row is named here so a run without AGENTCUT_TEST_VISION=1 can list what it skips. The rows share the projects built in `setup`.
const real = { R: "", Q: "", K: "", I: "", S: "", mainCache: "" };
let speech = false;
/** off when AGENTCUT_TEST_VISION_MODELS gives the models: a model the rows load that TEST_MODELS lacks then fails as model_not_cached */
let realDownload = true;
/** mono samples (the mean of the channels) of an audio file, at its own rate */
const pcm = (f: string) => { const r = spawnSync("ffmpeg", ["-v", "error", "-i", f, "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-f", "f32le", "-"], { maxBuffer: 1 << 28 }); return [...new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4)]; };
const rms = (x: number[]) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const db = (x: number) => 20 * Math.log10(x + 1e-12);
const realRows: [string, () => Promise<[unknown, unknown]>][] = [
  // the YuNet branch: the helper loads the face model from <cache>/models/<name>/<name>.onnx (the layout the downloader writes and src/vision.ts documents),
  // and the picture holds no face, so every sample falls back to saliency
  ["real: face detector loaded from the models dir; no face in the picture -> saliency, followed left -> right", async () => {
    const res = (await applyPrep(real.R, [{ op: "auto_reframe", id: "vid1" }], realDownload))[0], kx = (await clipOf(real.R, "vid1")).keyframes.focus_x;
    return [res.samples === 18 && res.face_samples === 0 && res.subject === "saliency" && kx[0][1] < 0.2 && kx.at(-1)[1] > 0.7 && existsSync(V.modelFile(V.FACE_MODEL.name)), { res, kx }];
  }],
  ["real: CSRT follows the box (within 25 px)", async () => {
    const tk = (await applyPrep(real.Q, [{ op: "track_to", id: "shp1", target: "vid1", box: [120, 420, 240, 240], at: 0 }]))[0], end = (await clipOf(real.Q, "shp1")).keyframes.x.at(-1);
    return [tk.lost === 0 && near(end[1], (40 + end[0] * 130 + 40) * 3, 25), { tk, end }];
  }],
  // two shots of the same moving pattern on two backgrounds: the tracker alone would carry on into the other shot
  ["real: CSRT stops at a shot change, forwards and backwards from 'at'", async () => {
    const got: any[] = [];
    for (const [id, at, lo, hi] of [["ahead", 0.2, 0, 1.5], ["behind", 2.5, 1.5, 3]] as const) {
      const x = 40 + at * 130 + 40; // the pattern's centre in the source at 'at'
      await apply(real.Q, [{ op: "add_clip", track: "main", src: join(m, "cut-mover.mp4"), duration: 3, id: `t-${id}` }]);
      const t0 = (await api.info(real.Q) as any).duration - 3;
      const r: any = (await applyPrep(real.Q, [{ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: t0, duration: 3, id },
        { op: "track_to", id, target: `t-${id}`, box: [(x - 40) * 3, 420, 240, 240], at: t0 + at }]))[1];
      const k = (await clipOf(real.Q, id)).keyframes.x, mine = [lo + 0.1, hi - 0.1].map((T) => [A.kfValue(k, T), (40 + T * 130 + 40) * 3]);
      // in the other shot the follower holds where the tracking ended (or began)
      const other = A.kfValue(k, lo ? 0.2 : 2.8), edge = A.kfValue(k, lo ? lo + 0.01 : hi - 0.04);
      got.push({ ok: r.lost === 0 && r.untracked?.length === 1 && near(r.untracked[0].start - t0, lo ? 0 : 1.5, 1e-3) && near(r.untracked[0].end - t0, lo ? 1.5 : 3, 1e-3)
        && mine.every(([g, w]) => near(g, w, 30)) && near(other, edge, 30), r, mine, other, edge });
    }
    return [got.every((g) => g.ok), got];
  }],
  ["real: KCF follows the box (within 40 px)", async () => {
    const tk = (await applyPrep(real.K, [{ op: "track_to", id: "shp1", target: "vid1", box: [120, 420, 240, 240], at: 0, tracker: "kcf" }]))[0], end = (await clipOf(real.K, "shp1")).keyframes.x.at(-1);
    return [near(end[1], (40 + end[0] * 130 + 40) * 3, 40), { tk, end }];
  }],
  // with AGENTCUT_TEST_VISION_MODELS the rows run on the models it gives and download nothing: a model outside TEST_MODELS is model_not_cached,
  // fetch never called; without it, the rows may download, so the same model is fetched. fetch is a stand-in that counts and fails: no network
  ["real: a model the models dir does not hold is never downloaded when AGENTCUT_TEST_VISION_MODELS is given (model_not_cached, no fetch); without it, fetched", async () => {
    const was = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; throw new Error("no network in this row"); }) as unknown as typeof fetch;
    let code: string | undefined;
    for (const f of ["mover.mp4", "still.png"]) await hashFile(join(m, f));
    try { await V.compute(V.matteJob(join(m, "mover.mp4"), { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: 30, duration: 3, container_start: 0, srcW: 640, srcH: 360, model: "silueta", root: real.Q }), undefined, undefined, realDownload); }
    catch (e: any) { code = e.code; } finally { globalThis.fetch = was; }
    const given = !!process.env.AGENTCUT_TEST_VISION_MODELS;
    return [given ? code === "model_not_cached" && fetches === 0 : code === "model_download_failed" && fetches > 0, { given, code, fetches }];
  }],
  ["real: video matte produced under the models dir layout and cached", async () => {
    await apply(real.Q, [{ op: "remove_background", id: "vid1" }]);
    await hashFile(join(m, "mover.mp4"));
    const mt: any = await api.prepare(real.Q, { allowDownload: realDownload }), again = await V.compute(V.matteJob(join(m, "mover.mp4"), { kind: "video", colorSpace: "unknown", colorPrimaries: "unknown", colorTransfer: "unknown", fps: 30, duration: 3, container_start: 0, srcW: 640, srcH: 360, root: real.Q }));
    return [existsSync(mt.computed[0].file) && again.cached === true && existsSync(V.modelFile("u2netp")), mt];
  }],
  ["real: image matte is a PNG with an alpha channel and is cached", async () => {
    await hashFile(join(m, "still.png"));
    await apply(real.I, [{ op: "add_clip", track: "main", src: join(m, "still.png"), duration: 1 }, { op: "remove_background", id: "img1" }]);
    const mt: any = await api.prepare(real.I, { allowDownload: realDownload }), file: string = mt.computed[0].file;
    const pix = probeValue(file, "stream=pix_fmt", { stream: "v:0" });
    const again = await V.compute(V.matteJob(join(m, "still.png"), { kind: "image", srcW: 640, srcH: 360, root: real.I }));
    return [file.endsWith(".png") && pix === "rgba" && again.cached === true, { file, pix }];
  }],
  // the acceptance of separate_audio: the two stems, mixed, give back the plain clip's mix; with `say` (macOS) the voice stem also holds the speech
  ["real: separate_audio stems mixed together match the source's mix (residual under -50 dB); the voice stem holds the speech", async () => {
    const S = real.S, { attachStems } = await import("../src/ops-vision.ts"), { buildAudio } = await import("../src/audio.ts");
    await apply(S, [{ op: "add_clip", track: "music", src: join(m, "sep.wav"), at: 0, duration: 6 }, { op: "add_clip", track: "music", src: join(m, "sep.wav"), at: 0, duration: 6 },
      { op: "separate_audio", id: "aud1", stem: "voice" }, { op: "separate_audio", id: "aud2", stem: "music" }]);
    const pr: any = await api.prepare(S, { allowDownload: realDownload }), p = api.openProject(S);
    const both: any = attachStems(p.absolutized(p.load()), S), plain: any = structuredClone(both);
    both.settings.loudness = plain.settings.loudness = null;
    plain.tracks.find((t: any) => t.id === "music").clips.splice(1, 1);
    for (const k of ["stem", "_stem"]) delete plain.tracks.find((t: any) => t.id === "music").clips[0][k];
    const a = pcm(await buildAudio(both, join(tmp, "stems-sum.wav"))), b = pcm(await buildAudio(plain, join(tmp, "stems-plain.wav")));
    const resid = db(rms(a.map((x, i) => x - b[i]))) - db(rms(b));
    const voice = pcm(both.tracks.find((t: any) => t.id === "music").clips[0]._stem), sr = 44100;
    const share = speech ? db(rms(voice.slice(3 * sr, 6 * sr))) - db(rms(voice.slice(0, 3 * sr))) : null; // voice stem: speech part over music-only part
    return [pr.computed[0]?.kind === "stems" && a.length === b.length && resid < -50 && (share === null || share > 20), { resid, share, speech, computed: pr.computed }];
  }],
];
/** an RVM or rembg matte job for a probed video, in project `root` */
const matteOf = async (f: string, model: string, root: string) => {
  const a: any = await api.probe(f);
  await hashFile(f);
  return V.matteJob(f, { kind: "video", fps: a.fps, duration: a.duration, container_start: a.container_start, srcW: a.width, srcH: a.height, pixFmt: a.pix_fmt, colorSpace: a.color_space, colorPrimaries: a.color_primaries, colorTransfer: a.color_transfer, model, root });
};
/** mean absolute change of the alpha (0..1) between consecutive frames of a matte .mov */
const flicker = (mov: string) => {
  const p = probeValue(mov, "stream=width,height", { stream: "v:0" }).split(",").map(Number);
  const b = spawnSync("ffmpeg", ["-v", "error", "-i", mov, "-vf", "alphaextract,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1 << 30 }).stdout, n = p[0] * p[1], frames = b.length / n;
  let sum = 0;
  for (let k = 1; k < frames; k++) for (let i = 0; i < n; i++) sum += Math.abs(b[k * n + i] - b[(k - 1) * n + i]);
  return { frames, value: sum / Math.max(1, (frames - 1) * n) / 255 };
};
realRows.push(["real: RVM video matte is computed through the recurrent path, cached, and the same bytes when computed again", async () => {
  const d = await matteOf(join(m, "mover.mp4"), "rvm_mobilenetv3", real.Q), sha = (f: string) => spawnSync("shasum", ["-a", "256", f], { encoding: "utf8" }).stdout.split(" ")[0];
  const first = await V.compute(d, undefined, undefined, realDownload), h1 = sha(d.file), again = await V.compute(d);
  rmSync(d.file);
  await V.compute(d);
  const fl = flicker(d.file);
  return [first.cached === false && again.cached === true && sha(d.file) === h1 && fl.frames === 90, { h1, h2: sha(d.file), fl }];
}]);
// footage of a person is not made offline: name a short clip of one (static subject) to compare frame-to-frame alpha change against u2net_human_seg (downloads 176 MB)
const person = process.env.AGENTCUT_TEST_VISION_PERSON;
if (person) realRows.push(["real: on AGENTCUT_TEST_VISION_PERSON the RVM matte changes less from frame to frame than u2net_human_seg", async () => {
  const fl: Record<string, any> = {};
  for (const model of ["rvm_mobilenetv3", "u2net_human_seg"]) { const d = await matteOf(person, model, real.Q); await V.compute(d, undefined, undefined, realDownload); fl[model] = flicker(d.file); }
  return [fl.rvm_mobilenetv3.value < fl.u2net_human_seg.value, fl];
}]);
// a picture of one real face is not made offline: name one to also assert the face branch finds it
const faceFixture = process.env.AGENTCUT_TEST_VISION_FACE;
if (faceFixture) realRows.push(["real: a face in AGENTCUT_TEST_VISION_FACE is found (subject face)", async () => {
  const sub: any = await api.analyze.subject(faceFixture, 6, realDownload);
  return [sub.subject === "face" && sub.samples.some((x: any) => x.kind === "face"), { subject: sub.subject, warnings: sub.warnings }];
}]);
if (process.env.AGENTCUT_TEST_VISION === "1") {
  console.log("real helper (uv)");
  delete process.env.AGENTCUT_UV;
  // a rigid object: the pattern's first frame held, moved across (KCF follows the look it learned at the start, and testsrc2's own animation loses it)
  ff("-f", "lavfi", "-i", "color=c=0x203040:s=640x360:r=30:d=3", "-f", "lavfi", "-i", "testsrc2=s=80x80:r=30:d=3",
    "-filter_complex", "[1]trim=end_frame=1,loop=-1:1:0,setpts=N/30/TB[s];[0][s]overlay=x='40+t*130':y=140:shortest=1", "-pix_fmt", "yuv420p", join(m, "mover.mp4"));
  // the same pattern, on a background that changes at 1.5 s: two shots
  ff("-f", "lavfi", "-i", "color=c=0x203040:s=640x360:r=30:d=3,drawbox=c=0xd0c0a0:t=fill:enable='gte(t,1.5)'", "-f", "lavfi", "-i", "testsrc2=s=80x80:r=30:d=3",
    "-filter_complex", "[1]trim=end_frame=1,loop=-1:1:0,setpts=N/30/TB[s];[0][s]overlay=x='40+t*130':y=140:shortest=1", "-pix_fmt", "yuv420p", join(m, "cut-mover.mp4"));
  // a cache of its own: the suite's cache holds 0-byte model seeds the real helper cannot load
  real.mainCache = process.env.AGENTCUT_CACHE!;
  const realCache = join(tmp, "real-cache");
  mkdirSync(realCache, { recursive: true });
  const modelsDir = process.env.AGENTCUT_TEST_VISION_MODELS;
  let modelsBad: string[] = [];
  if (modelsDir) {
    realDownload = false;
    const { TEST_MODELS, modelProblems, copyModels } = await import("../scripts/test-models.ts");
    const need = TEST_MODELS.filter((x) => x.name !== "u2net_human_seg" || person);
    modelsBad = modelProblems(modelsDir, need);
    check(`AGENTCUT_TEST_VISION_MODELS holds every model the real rows load, as pinned (${need.map((x) => x.name).join(", ")})`, !modelsBad.length,
      { dir: modelsDir, problems: modelsBad, fix: "bun scripts/test-models.ts <root>, with the dir <root>/models" });
    // only the listed models: one the rows load but TEST_MODELS lacks then fails as model_not_cached, whatever else the dir holds
    if (!modelsBad.length) copyModels(modelsDir, need, realCache);
  }
  if (modelsBad.length) for (const [name] of realRows) check(name, false, "not run: AGENTCUT_TEST_VISION_MODELS lacks a model they load (above), which they would download");
  else try {
    process.env.AGENTCUT_CACHE = realCache;
    real.R = join(tmp, "real");
    api.create(real.R, { preset: "reels" });
    await apply(real.R, [{ op: "add_clip", track: "main", src: join(m, "mover.mp4"), duration: 3 }]);
    for (const k of ["Q", "K"] as const) {
      real[k] = join(tmp, `real-yt-${k}`);
      api.create(real[k], { preset: "youtube" });
      await apply(real[k], [{ op: "add_clip", track: "main", src: join(m, "mover.mp4"), duration: 3 },
        { op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: 0, duration: 3 }]);
    }
    real.I = join(tmp, "real-image");
    api.create(real.I, { preset: "youtube" });
    real.S = join(tmp, "real-stems");
    api.create(real.S, { preset: "reels" });
    // 6 s at 44.1 kHz: a chord bed with pink noise, and from 3 s speech when macOS `say` is there
    ff("-f", "lavfi", "-i", "sine=f=220:d=6", "-f", "lavfi", "-i", "sine=f=330:d=6", "-f", "lavfi", "-i", "anoisesrc=d=6:c=pink:a=0.03",
      "-filter_complex", "[0][1][2]amix=inputs=3:normalize=0,volume=0.3", "-ac", "2", "-ar", "44100", join(m, "bed.wav"));
    speech = spawnSync("say", ["-o", join(m, "speech.aiff"), "This is the voice part of the test."]).status === 0;
    if (speech) ff("-i", join(m, "bed.wav"), "-i", join(m, "speech.aiff"), "-filter_complex", "[1]aresample=44100,adelay=3000:all=1[s];[0][s]amix=inputs=2:normalize=0:duration=first", "-ac", "2", "-ar", "44100", join(m, "sep.wav"));
    else cpSync(join(m, "bed.wav"), join(m, "sep.wav"));
    // a helper failure is a ✗ row, so the suite still reports and removes its tmp dir
    for (const [name, f] of realRows) {
      try { const [ok, info] = await f(); check(name, ok, info); } catch (e: any) { check(name, false, { code: e.code, message: e.message }); }
    }
  } finally { process.env.AGENTCUT_CACHE = real.mainCache; }
} else {
  console.log(`SKIPPED: ${realRows.length} real-helper rows (AGENTCUT_TEST_VISION=1 runs them through uv and downloads packages and models): ${realRows.map(([n]) => n).join(" | ")}`);
}
if (!faceFixture) console.log("SKIPPED: real face row (set AGENTCUT_TEST_VISION_FACE=<image or video with one face> together with AGENTCUT_TEST_VISION=1)");
if (!person) console.log("SKIPPED: real RVM flicker row (set AGENTCUT_TEST_VISION_PERSON=<short video of a person standing still> together with AGENTCUT_TEST_VISION=1)");

// ---------------------------------------------------------------- a matte with no frames; a missing source; pending analyses and prune
console.log("matte frame count, missing source, prune");
{
  // a helper that exits 0 with a file at the output path but reports no frames: it must not be cached
  const emptyUv = fakePath(join(tmp, "empty-matte-uv"));
  writeFake(emptyUv, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const job = JSON.parse(process.argv.at(-1));
writeFileSync(job.out, "x");
process.stdout.write(JSON.stringify({ out: job.out, frames: 0 }));
`);
  const Z = join(tmp, "empty-matte");
  api.create(Z, { preset: "720p" });
  await apply(Z, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 2 }, { op: "remove_background", id: "vid1" }]);
  process.env.AGENTCUT_UV = emptyUv;
  let zr: any;
  try { zr = await api.prepare(Z).catch((e) => e); } finally { process.env.AGENTCUT_UV = fake; }
  const zc = join(Z, ".agentcut", "cache");
  check("a matte reported with no frames is refused (vision_failed) and not cached", zr.code === "vision_failed" && (!existsSync(zc) || readdirSync(zc).every((f) => !f.startsWith("matte-"))), { code: zr.code, files: existsSync(zc) ? readdirSync(zc) : null });

  // cache info / prune with a source away: what may come from it is kept, the file is named, the rest follows the usual rule
  for (const kind of ["matte", "stems", "subject", "track"]) {
    const gone = join(tmp, `gone-${kind}.mp4`);
    ff("-f", "lavfi", "-i", "testsrc=s=320x180:r=12:d=2", "-f", "lavfi", "-i", "sine=d=2", "-shortest", "-pix_fmt", "yuv420p", gone);
    const M = join(tmp, `gone-${kind}`);
    api.create(M, { preset: "reels" });
    await apply(M, [{ op: "add_clip", track: "main", src: gone, duration: 2, id: "v1" },
      ...(kind === "matte" ? [{ op: "remove_background", id: "v1" }] : kind === "stems" ? [{ op: "separate_audio", id: "v1", stem: "voice" }] : kind === "subject" ? [{ op: "auto_reframe", id: "v1" }]
        : [{ op: "add_clip", track: "overlay", type: "shape", shape: "circle", size: [30, 30], fill: "red", at: 0, duration: 2, id: "dot" }, { op: "track_to", id: "dot", target: "v1", box: [400, 800, 200, 200] }])]);
    rmSync(gone);
    const c = join(M, ".agentcut", "cache"), own = `${kind}-${"a".repeat(20)}.bin`, other = `${kind === "matte" ? "stems" : "matte"}-${"b".repeat(20)}.bin`;
    mkdirSync(c, { recursive: true });
    for (const f of [own, other]) writeFileSync(join(c, f), "x");
    const run = async (f: () => Promise<any>) => f().catch((e) => ({ error: e.code, message: e.message }));
    const info = await run(() => api.cache.info(M));
    check(`${kind}: cache info with the source away names it and counts what may come from it as referenced`, info.missing_media?.[0] === gone && info.cache?.referenced.files === 1 && info.reclaimable.files === 1 && !!info.hint, info.error ? info : [info.missing_media, info.cache?.referenced, info.reclaimable]);
    const dry = await run(() => api.cache.prune(M, { dryRun: true, maxMb: 0 }));
    check(`${kind}: a dry run takes only the unrelated file, even when a size asks for all`, JSON.stringify(dry.files) === JSON.stringify([`.agentcut/cache/${other}`]) && dry.missing_media?.[0] === gone && readdirSync(c).length === 2, dry);
    const real = await run(() => api.cache.prune(M, { maxMb: 0 }));
    check(`${kind}: prune removes that file and keeps what may come from the missing one`, real.removed?.files === 1 && JSON.stringify(readdirSync(c)) === JSON.stringify([own]) && !!real.hint, [real, readdirSync(c)]);
    const needs = await run(() => api.prepare(M));
    check(`${kind}: prepare still refuses, naming the file`, needs.error === "invalid_timeline" && needs.message.includes(gone), needs);
  }

  // one file away does not unreference what a pending request made from a file that is there
  {
    const gone = join(tmp, "gone-other.mp4"), K = join(tmp, "gone-other");
    cpSync(join(m, "rb.mp4"), gone);
    api.create(K, { preset: "reels" });
    await apply(K, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4, id: "here" }, { op: "add_clip", track: "main", src: gone, duration: 1 }, { op: "auto_reframe", id: "here" }]);
    await api.analyze.subject(join(m, "rb.mp4"), 6, false, K);
    rmSync(gone);
    const c = join(K, ".agentcut", "cache"), before = readdirSync(c).filter((f) => f.startsWith("subject-"));
    const r: any = await api.cache.prune(K);
    check("with one file away, prune keeps the analysis a pending request made from another", before.length === 1 && before.every((f) => existsSync(join(c, f))) && r.missing_media?.[0] === gone, [before, r]);
  }

  // an analysis a pending request needs, already computed but not yet applied, is referenced: prune keeps it
  const R = join(tmp, "pending-keep");
  api.create(R, { preset: "reels" });
  await apply(R, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 }, { op: "auto_reframe", id: "vid1" }]);
  check("pending-keep: the request is recorded", !!(await clipOf(R, "vid1")).pending?.auto_reframe);
  const an = await api.analyze.subject(join(m, "rb.mp4"), 6, false, R);
  const cdir = join(R, ".agentcut", "cache"), subjFiles = () => readdirSync(cdir).filter((f) => f.startsWith("subject-"));
  check("pending-keep: the analysis exists in the project cache", an.cached === false && subjFiles().length === 1, subjFiles());
  const inf: any = await api.cache.info(R);
  check("cache info counts the computed analysis of a pending request as referenced", inf.cache.referenced.files === 1, inf.cache);
  await api.cache.prune(R);
  check("prune keeps the computed analysis of a pending request", subjFiles().length === 1, subjFiles());
  const pr: any = await api.prepare(R);
  check("prepare then applies the pending request from that analysis without running the helper", pr.computed.length === 0 && !(await clipOf(R, "vid1")).pending, pr);
}

// review: text over a face, read from the cached subject analysis only (the fake detector puts a 0.2 x 0.3 face at the source centre)
console.log("review text_over_face");
{
  const F = join(tmp, "reel-faces");
  api.create(F, { preset: "reels" });
  const ids = (await apply(F, [{ op: "add_clip", track: "main", src: join(m, "rb.mp4"), duration: 4 },
    { op: "add_clip", track: "text", text: "OVER", at: 0.5, duration: 2, y: "50%" }, { op: "add_clip", track: "text", text: "TOP", at: 0.5, duration: 2, y: "15%" }])).map((r: any) => r.id);
  const [, over, top] = ids, c0 = nCalls("subject");
  const before: any = await api.review(F, { black: false });
  check("review without a cached analysis: no finding, the clip is listed unchecked and no analysis runs",
    !before.findings.some((f: any) => f.type === "text_over_face") && before.checked.faces.clips === 0 && before.checked.faces.unchecked?.[0]?.id === "vid1" && nCalls("subject") === c0, before.checked);
  process.env.FAKE_SUBJECT = "faces";
  try { await api.analyze.subject(join(m, "rb.mp4"), 6, false, F); } finally { delete process.env.FAKE_SUBJECT; }
  const rv: any = await api.review(F, { black: false }), hits = rv.findings.filter((f: any) => f.type === "text_over_face");
  check("review reports the text over the face with its time range, and not the text above it",
    hits.length === 1 && hits[0].id === over && hits[0].t >= 0.5 && hits[0].end <= 2.5 && hits[0].end > hits[0].t && /vid1/.test(hits[0].message) && !!hits[0].hint
      && !hits.some((f: any) => f.id === top) && rv.checked.faces.clips === 1 && !rv.checked.faces.unchecked && nCalls("subject") === c0 + 1, { hits, checked: rv.checked });
  // a cached analysis that decoded no frames: the clip is unchecked, the review itself still runs
  const E = join(tmp, "reel-empty-faces");
  api.create(E, { preset: "reels" });
  await apply(E, [{ op: "add_clip", track: "main", src: join(m, "empty.mp4"), duration: 2 }, { op: "add_clip", track: "text", text: "OVER", at: 0.2, duration: 1, y: "50%" }]);
  await api.analyze.subject(join(m, "empty.mp4"), 6, false, E).catch(() => null);
  const er: any = await api.review(E, { black: false }).catch((e: any) => e);
  check("review with an empty cached subject analysis does not fail: that clip is listed unchecked", Array.isArray(er.findings) && er.checked?.faces?.unchecked?.[0]?.id === "vid1", er.checked ?? er);
}

console.log(`\n${failures() ? `✗ ${failures()} failure(s)` : "✓ all vision checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
if (!process.argv.includes("--keep")) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
