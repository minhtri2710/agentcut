// usage: bun scripts/profile-seek.ts <project> [--n N] [--scale S] [--light] [--out results.json]
// In-process seek latency of the editor's exact picture (api.frameImage with reuse, as /api/frame serves it), n seeks at the same pseudo-random positions every run,
// timed by stage: the whole call, and of it the decoders' waits (FrameSource.readAt) and the drawing (Renderer.frame minus the waits). First, a repeat of the same
// time, and a step to the next frame are timed as well. --patterns adds the access shapes an editor makes (random jumps, near seeks, reverse scrubs,
// cut crossings, sequential steps), each with its decoder starts (FrameSource.spawnAt) and the process RSS. Writes nothing in the project but what frame reuse keeps in memory. One machine, not a gate.
import { existsSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import * as api from "../src/api.ts";
import { FrameSource } from "../src/media.ts";
import { resolve as resolveTl, totalDuration, clipEnd } from "../src/model.ts";
import { Project } from "../src/project.ts";
import { unionMs } from "./intervals.ts";
import { stat } from "./play-metrics.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const dir = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(dir, "project.json"))) { console.error("usage: bun scripts/profile-seek.ts <project> [--n N] [--scale S] [--light] [--patterns] [--reorder] [--out results.json]"); process.exit(1); }
const N = Number(arg("--n") ?? 30), scale = Number(arg("--scale") ?? 0.5), light = process.argv.includes("--light"), patterns = process.argv.includes("--patterns");
if (!(Number.isInteger(N) && N >= 1 && N <= 500)) { console.error("--n must be a whole number in [1, 500]"); process.exit(1); }
const tl = new Project(dir).load(), fps = Number(tl.settings.fps), T = totalDuration(resolveTl(structuredClone(tl)));

// the decoders' waits of one call: layers read at once, so their intervals overlap and the wait is their union (a sum would pass the call's own time and leave a negative "other")
let spans: [number, number][] = [];
const ra = FrameSource.prototype.readAt;
FrameSource.prototype.readAt = async function (this: FrameSource, ...a: Parameters<typeof ra>) { const t0 = performance.now(); try { return await ra.apply(this, a); } finally { spans.push([t0, performance.now()]); } };

let spawns = 0;
const sp = (FrameSource.prototype as any).spawnAt;
(FrameSource.prototype as any).spawnAt = function (this: FrameSource, ...a: unknown[]) { spawns++; return sp.apply(this, a); };

// the positions: a fixed sequence over the timeline (golden-ratio steps), on frame boundaries, so a run is the run before it
const at = (i: number) => Math.floor(((i * 0.6180339887) % 1) * (T * fps - 2)) / fps + 0.5 / fps * 0;
const one = async (t: number) => { spans = []; const t0 = performance.now(); await api.frameImage(dir, t, { scale, reuse: true, light }); const total = performance.now() - t0; return { total, wait: unionMs(spans), reads: spans.length }; };

const first = await one(at(1));
const exact: { total: number; wait: number; reads: number }[] = [], arrow: number[] = [], repeat: number[] = [];
for (let i = 2; i < N + 2; i++) {
  const t = at(i);
  exact.push(await one(t));
  arrow.push((await one(t + 1 / fps)).total);
  repeat.push((await one(t + 1 / fps)).total);
}
const shapes: Record<string, unknown> = {};
if (patterns) {
  const slots = Math.floor(T * fps) - 2;
  let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const base = (i: number) => Math.floor(((i * 0.6180339887) % 1) * slots);
  // a traversal is placed whole inside [0, slots]: nothing is clamped, so no sample repeats a slot; a timeline too short for a shape says so and the shape is not measured
  const within = (span: number, i: number) => Math.floor(((i * 0.6180339887) % 1) * (slots - span + 1));
  const cuts = [...new Set(resolveTl(structuredClone(tl)).tracks.filter((x) => x.magnetic).flatMap((x) => x.clips.map((c) => Math.round(clipEnd(c) * fps))))].filter((k) => k >= 18 && k <= slots - 2);
  const cutsAny = cuts.filter((k) => k >= 2);
  const need: Record<string, [number, string]> = { near: [25, "24 slots"], reverse: [3 * N + 1, `${3 * N} slots (3 per sample)`], sequential: [N, `${N} slots`] };
  const shape: Record<string, number[] | string> = {
    random: Array.from({ length: N }, (_, i) => base(i + 40)),
    near: slots < need.near[0] ? "insufficient" : Array.from({ length: N }, (_, i) => 12 + within(25, Math.floor(i / 10) + 80) + Math.round((rnd() - 0.5) * 24)),
    reverse: slots < need.reverse[0] ? "insufficient" : (() => { const s = 3 * N + within(3 * N + 1, 120); return Array.from({ length: N }, (_, i) => s - 3 * i); })(),
    sequential: slots < need.sequential[0] ? "insufficient" : (() => { const s = within(N, 130); return Array.from({ length: N }, (_, i) => s + i); })(),
    approach: cuts.length ? Array.from({ length: N }, (_, i) => cuts[Math.floor(i / 7) % cuts.length] - 18 + (i % 7) * 3) : "insufficient", // 3 slots at a time toward a cut and over it
    cuts: cutsAny.length ? Array.from({ length: N }, (_, i) => Math.min(slots, cutsAny[Math.floor(i / 5) % cutsAny.length] + (i % 5) - 2)) : "insufficient",
  };
  const why: Record<string, string> = { near: `needs ${need.near[1]}`, reverse: `needs ${need.reverse[1]}`, sequential: `needs ${need.sequential[1]}`, approach: "needs a magnetic cut at least 18 slots in", cuts: "needs a magnetic cut" };
  // each shape starts cold: closeFrameCache clears the frame store and the measured read costs, so no shape is trained by the one before it; --reorder runs them last to first to show it
  for (const [name, ks] of process.argv.includes("--reorder") ? Object.entries(shape).reverse() : Object.entries(shape)) {
    if (typeof ks === "string") { shapes[name] = { insufficient: `${why[name]}; the timeline has ${slots} slots` }; continue; }
    const deltas = ks.slice(1).map((k, i) => k - ks[i]);
    if (ks.some((k) => !Number.isInteger(k) || k < 0 || k > slots)) throw new Error(`${name}: a sample falls outside the timeline`);
    if (name === "reverse" && deltas.some((d) => d !== -3)) throw new Error("reverse: steps are not 3 slots back");
    if (name === "sequential" && deltas.some((d) => d !== 1)) throw new Error("sequential: steps are not 1 slot forward");
    await api.closeFrameCache(dir);
    const ts: number[] = [], w: number[] = []; spawns = 0; let rss = 0; const t0 = performance.now();
    for (const k of ks) { const o = await one(k / fps); ts.push(o.total); w.push(o.wait); rss = Math.max(rss, process.memoryUsage().rss); }
    shapes[name] = { total: stat(ts), decodeWait: stat(w), spawns, rssMB: Math.round(rss / 1048576), wallS: +((performance.now() - t0) / 1000).toFixed(1), raw: ts.map((x) => +x.toFixed(1)) };
  }
}
await api.closeFrameCache(dir);
const out = {
  dir, T, N, scale, light, host: { cpus: cpus().length, load: loadavg().map((x) => +x.toFixed(1)), at: new Date().toISOString() },
  shapes,
  first: +first.total.toFixed(1),
  seek: { total: stat(exact.map((e) => e.total)), decodeWait: stat(exact.map((e) => e.wait)), other: stat(exact.map((e) => e.total - e.wait)), reads: stat(exact.map((e) => e.reads)) },
  arrow: stat(arrow), repeat: stat(repeat),
  raw: { seek: exact.map((e) => +e.total.toFixed(1)), other: exact.map((e) => +(e.total - e.wait).toFixed(1)), arrow: arrow.map((x) => +x.toFixed(1)), repeat: repeat.map((x) => +x.toFixed(1)) },
};
const o = arg("--out"); if (o) writeFileSync(resolve(o), JSON.stringify(out, null, 1));
const f = (s: any) => `n=${s.n} p50 ${s.p50} p95 ${s.p95} max ${s.max}`;
console.log(`seek total ${f(out.seek.total)}\n  decode wait ${f(out.seek.decodeWait)}\n  other ${f(out.seek.other)}\narrow ${f(out.arrow)}\nrepeat ${f(out.repeat)}${Object.entries(shapes).map(([k, v]: [string, any]) => `\n${k}: ${v.insufficient ? `not measured: ${v.insufficient}` : `${f(v.total)} spawns ${v.spawns} rss ${v.rssMB} MB wall ${v.wallS} s`}`).join("")}\nfirst ${out.first} load ${out.host.load}`);
process.exit(0);
