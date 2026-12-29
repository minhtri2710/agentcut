// Diagnostic only, never merged: repeats the two halves of tests/smooth.ts "off again" and says which layer differs.
// Run: bun --no-install tests/diag-smooth.ts [iterations] [busy processes]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("diag");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { Project } = await import("../src/project.ts");
const { Renderer } = await import("../src/render.ts");
const W = 320, H = 240, FPS = 30, N = Number(process.argv[2] ?? 100), BUSY = Number(process.argv[3] ?? 0);
const keep = join(process.cwd(), "diag-out");
mkdirSync(keep, { recursive: true });
const sha = (b: Buffer) => createHash("sha1").update(b).digest("hex").slice(0, 12);
const decode = (input: string | Buffer) => {
  const n = W * H * 3, r = spawnSync("ffmpeg", ["-v", "error", "-i", typeof input === "string" ? input : "pipe:0", "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { input: typeof input === "string" ? undefined : input, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return Array.from({ length: r.stdout.length / n }, (_, i) => r.stdout.subarray(i * n, (i + 1) * n));
};
function unlike(a: Buffer[], b: Buffer[]) {
  const off = a.flatMap((f, i) => (!b[i] || f.equals(b[i]) ? [] : [{ i, mse: +(f.reduce((s, v, k) => s + (v - b[i][k]) ** 2, 0) / f.length).toFixed(4), max: f.reduce((m, v, k) => Math.max(m, Math.abs(v - b[i][k])), 0) }]));
  return { frames: [a.length, b.length], differing: off.length, first: off.slice(0, 10) };
}
const x264 = ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"];
const PAN = ["-f", "lavfi", "-i", `mandelbrot=size=${W * 3}x${H}:rate=1,trim=end_frame=1,loop=loop=-1:size=1,setpts=N/120/TB,fps=120,crop=${W}:${H}:x=2*n:y=0`];
const pan = join(tmp, "pan.mp4"), truth = join(tmp, "truth.mp4");
ff(...PAN, "-frames:v", "120", ...x264, truth);
ff("-i", truth, "-vf", "select=not(mod(n\\,4)),setpts=N/30/TB", "-r", "30", ...x264, pan);
const dir = join(tmp, "pan");
api.create(dir, { width: W, height: H, fps: FPS });
await applyLatest(dir, [{ op: "add_clip", track: "main", src: pan, speed: 0.25 }]);
const id = () => new Project(dir).load().tracks[0].clips[0].id;
const set = (v: boolean | null) => applyLatest(dir, [{ op: "update_clip", id: id(), set: { smooth_slow_motion: v } }]);

async function drawn() {
  const p = new Project(dir), r = new Renderer(p.absolutized(p.load()), 1), out: string[] = [];
  for (let i = 0; i < 120; i++) { await r.frame(i / FPS); out.push(sha(r.pixels())); }
  await r.close();
  return out;
}
const out = join(tmp, "r.mp4");
async function once() {
  const layers = await drawn();
  await api.render(dir, { out, workers: 1, sheet: false, quality: "high" });
  const still = Buffer.from((await api.frameImage(dir, 1.3, { scale: 1, format: "png" })).data);
  return { layers, file: readFileSync(out), frames: decode(out), still };
}

const busy = Array.from({ length: BUSY }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
const bad: Record<string, number> = {};
const say = (kind: string, i: number, detail: unknown) => { bad[kind] = (bad[kind] ?? 0) + 1; if (bad[kind] <= 5) console.log("DIFF", kind, "iteration", i, JSON.stringify(detail)); };
try {
  const first = await once();
  copyFileSync(out, join(keep, "first.mp4"));
  let prepared = false;
  for (let i = 1; i <= N; i++) {
    // every 10th round goes through the setting as the test does: on, prepare, a smooth render, off
    if (i % 10 === 0) { await set(true); await api.prepare(dir); await api.render(dir, { out, workers: 1, sheet: false, quality: "high" }); await set(null); prepared = true; }
    const now = await once();
    const moved = now.layers.flatMap((h, k) => (h === first.layers[k] ? [] : [k]));
    if (moved.length) say("drawn pixels before encoding", i, { count: moved.length, first: moved.slice(0, 10) });
    if (!now.file.equals(first.file)) say("mp4 bytes", i, { bytes: [first.file.length, now.file.length] });
    const d = unlike(first.frames, now.frames);
    if (d.differing || d.frames[0] !== d.frames[1]) { say("decoded frames of the two renders", i, { ...d, prepared }); copyFileSync(out, join(keep, `bad-${i}.mp4`)); }
    const again = unlike(first.frames, decode(join(keep, "first.mp4")));
    if (again.differing) say("the same file decoded twice", i, again);
    if (!now.still.equals(first.still)) say("still", i, { bytes: [first.still.length, now.still.length], ...unlike(decode(first.still), decode(now.still)) });
    if (i % 25 === 0) console.log("round", i, JSON.stringify(bad));
  }
} finally { for (const c of busy) c.kill(); }
console.log("RESULT", N, "rounds, busy", BUSY, JSON.stringify(bad));
await removeTmp(tmp);
