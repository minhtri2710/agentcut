// usage: bun scripts/profile-seek.ts <project> [--n N] [--scale S] [--light] [--out results.json]
// In-process seek latency of the editor's exact picture (api.frameImage with reuse, as /api/frame serves it), n seeks at the same pseudo-random positions every run,
// timed by stage: the whole call, and of it the decoders' waits (FrameSource.readAt) and the drawing (Renderer.frame minus the waits). First, a repeat of the same
// time, and a step to the next frame are timed as well. Writes nothing in the project but what frame reuse keeps in memory. One machine, not a gate.
import { existsSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import * as api from "../src/api.ts";
import { FrameSource } from "../src/media.ts";
import { resolve as resolveTl, totalDuration } from "../src/model.ts";
import { Project } from "../src/project.ts";
import { stat } from "./play-metrics.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const dir = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(dir, "project.json"))) { console.error("usage: bun scripts/profile-seek.ts <project> [--n N] [--scale S] [--light] [--out results.json]"); process.exit(1); }
const N = Number(arg("--n") ?? 30), scale = Number(arg("--scale") ?? 0.5), light = process.argv.includes("--light");
if (!(Number.isInteger(N) && N >= 1 && N <= 500)) { console.error("--n must be a whole number in [1, 500]"); process.exit(1); }
const tl = new Project(dir).load(), fps = Number(tl.settings.fps), T = totalDuration(resolveTl(structuredClone(tl)));

let wait = 0, reads = 0;
const ra = FrameSource.prototype.readAt;
FrameSource.prototype.readAt = async function (this: FrameSource, ...a: Parameters<typeof ra>) { const t0 = performance.now(); try { return await ra.apply(this, a); } finally { wait += performance.now() - t0; reads++; } };

// the positions: a fixed sequence over the timeline (golden-ratio steps), on frame boundaries, so a run is the run before it
const at = (i: number) => Math.floor(((i * 0.6180339887) % 1) * (T * fps - 2)) / fps + 0.5 / fps * 0;
const one = async (t: number) => { wait = 0; reads = 0; const t0 = performance.now(); await api.frameImage(dir, t, { scale, reuse: true, light }); return { total: performance.now() - t0, wait, reads }; };

const first = await one(at(1));
const exact: { total: number; wait: number; reads: number }[] = [], arrow: number[] = [], repeat: number[] = [];
for (let i = 2; i < N + 2; i++) {
  const t = at(i);
  exact.push(await one(t));
  arrow.push((await one(t + 1 / fps)).total);
  repeat.push((await one(t + 1 / fps)).total);
}
await api.closeFrameCache(dir);
const out = {
  dir, T, N, scale, light, host: { cpus: cpus().length, load: loadavg().map((x) => +x.toFixed(1)), at: new Date().toISOString() },
  first: +first.total.toFixed(1),
  seek: { total: stat(exact.map((e) => e.total)), decodeWait: stat(exact.map((e) => e.wait)), other: stat(exact.map((e) => e.total - e.wait)), reads: stat(exact.map((e) => e.reads)) },
  arrow: stat(arrow), repeat: stat(repeat),
  raw: { seek: exact.map((e) => +e.total.toFixed(1)), arrow: arrow.map((x) => +x.toFixed(1)), repeat: repeat.map((x) => +x.toFixed(1)) },
};
const o = arg("--out"); if (o) writeFileSync(resolve(o), JSON.stringify(out, null, 1));
const f = (s: any) => `n=${s.n} p50 ${s.p50} p95 ${s.p95} max ${s.max}`;
console.log(`seek total ${f(out.seek.total)}\n  decode wait ${f(out.seek.decodeWait)}\n  other ${f(out.seek.other)}\narrow ${f(out.arrow)}\nrepeat ${f(out.repeat)}\nfirst ${out.first} load ${out.host.load}`);
process.exit(0);
