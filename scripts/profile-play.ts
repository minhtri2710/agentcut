// usage: bun scripts/profile-play.ts <project> [--start S] [--end E] [--runs N] [--out results.json]
// Where a UI quick Play's time goes: the same api.render call the UI's server makes for one (ui.ts render: draft, scale 0.25, preview, one process), run N
// times serially over [start, end), timed by stage: the renderer's frame() (of it: the decoders' waits) and pixels() (the RGBA read for the encoder), the
// rest of the wall time (the encoder's backpressure and the sound's mix: they run beside the drawing, so are not split apart here), the part file's first
// bytes (what a page waits for before the first picture), and the sound's mix alone afterwards (audio.ts buildAudio over the same pieces encode.ts feedMix
// mixes, as a separate run). Writes nothing in the project but its previews/ui cache files, which are removed. One machine, not a gate.
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as api from "../src/api.ts";
import { withHashes } from "../src/file-hash.ts";
import { buildAudio, PREVIEW_MIX } from "../src/audio.ts";
import { FrameSource } from "../src/media.ts";
import { resolve as resolveTl, totalDuration } from "../src/model.ts";
import { Project } from "../src/project.ts";
import { Renderer } from "../src/render.ts";
import { stat } from "./play-metrics.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const dir = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(dir, "project.json"))) { console.error("usage: bun scripts/profile-play.ts <project> [--start S] [--end E] [--runs N] [--out results.json]"); process.exit(1); }
const tl = new Project(dir).load(), fps = Number(tl.settings.fps), T = totalDuration(resolveTl(structuredClone(tl)));
const start = Number(arg("--start") ?? 0), end = Math.min(Number(arg("--end") ?? T), T), runs = Number(arg("--runs") ?? 3);
if (!(start >= 0 && end > start && Number.isInteger(runs) && runs >= 1 && runs <= 100)) { console.error("need 0 <= start < end and 1 <= runs <= 100"); process.exit(1); }

// stage clocks: summed over the render's frames
const clock = { frame: 0, pixels: 0, decodeWait: 0, frames: 0, firstFrameAt: NaN };
const of = Renderer.prototype.frame, op = Renderer.prototype.pixels, ra = FrameSource.prototype.readAt;
// only the timeline's own frames: a compound clip draws through a nested Renderer whose frame() runs inside the outer one (counting it too would count its time twice)
let depth = 0;
Renderer.prototype.frame = async function (this: Renderer, ...a: Parameters<typeof of>) {
  const t = performance.now(), outer = depth++ === 0;
  try { return await of.apply(this, a); } finally { depth--; if (outer) { const now = performance.now(); clock.frame += now - t; if (!clock.frames++) clock.firstFrameAt = now; } }
};
Renderer.prototype.pixels = function (this: Renderer) { const t = performance.now(); try { return op.call(this); } finally { clock.pixels += performance.now() - t; } };
FrameSource.prototype.readAt = async function (this: FrameSource, ...a: Parameters<typeof ra>) { const t = performance.now(); try { return await ra.apply(this, a); } finally { clock.decodeWait += performance.now() - t; } };

const scratch = mkdtempSync(join(tmpdir(), "agentcut-profile-play-"));
const rows: any[] = [];
try {
  for (let i = 0; i < runs; i++) {
    const out = join(scratch, `play-${i}.mp4`);
    Object.assign(clock, { frame: 0, pixels: 0, decodeWait: 0, frames: 0, firstFrameAt: NaN });
    let part = "", firstBytes = NaN;
    const t0 = performance.now();
    const watch = setInterval(() => { if (Number.isNaN(firstBytes) && part && existsSync(part) && statSync(part).size > 0) firstBytes = performance.now() - t0; }, 5);
    // the call ui.ts makes for a quick Play (render(): play + quick)
    const r: any = await api.render(dir, { out, start, end, draft: true, sheet: false, workers: 1, scale: 0.25, preview: true, onPart: (f) => { part = f; } });
    clearInterval(watch);
    const wall = performance.now() - t0, n = clock.frames;
    rows.push({ run: i, frames: n, wallMs: Math.round(wall), firstFrameMs: Math.round(clock.firstFrameAt - t0), firstBytesMs: Math.round(firstBytes), fps: +(n / (wall / 1000)).toFixed(1), realtime: +((n / fps) / (wall / 1000)).toFixed(2),
      perFrameMs: { frame: +(clock.frame / n).toFixed(2), decodeWait: +(clock.decodeWait / n).toFixed(2), pixels: +(clock.pixels / n).toFixed(2), rest: +((wall - clock.frame - clock.pixels) / n).toFixed(2) },
      size: r.size_bytes ?? null, warnings: r.warnings ?? [] });
    console.log(JSON.stringify(rows.at(-1)));
  }
  // the sound alone: the pieces feedMix mixes (a short first one, then doubling to the longest), each timed
  const pieces: number[] = [];
  const t0 = performance.now();
  for (let a = start, len = PREVIEW_MIX.first; a < end - 1e-9; len = Math.min(len * 2, PREVIEW_MIX.longest)) {
    const b = Math.min(end, a + len), t = performance.now();
    await buildAudio(await withHashes(() => api.drawable(new Project(dir), structuredClone(tl))), join(scratch, "piece.wav"), a, b, undefined, PREVIEW_MIX.bounds);
    pieces.push(Math.round(performance.now() - t)); a = b;
  }
  const result = { project: dir, range: [start, end], fps, runs: rows, summary: { wallMs: stat(rows.map((r) => r.wallMs)), firstBytesMs: stat(rows.map((r) => r.firstBytesMs)),
    frameMs: stat(rows.map((r) => r.perFrameMs.frame)), decodeWaitMs: stat(rows.map((r) => r.perFrameMs.decodeWait)), pixelsMs: stat(rows.map((r) => r.perFrameMs.pixels)), restMs: stat(rows.map((r) => r.perFrameMs.rest)), realtime: stat(rows.map((r) => r.realtime)) },
    audioAlone: { piecesMs: pieces, totalMs: Math.round(performance.now() - t0), firstPieceMs: pieces[0] ?? null } };
  console.log(JSON.stringify({ summary: result.summary, audioAlone: result.audioAlone }));
  if (arg("--out")) writeFileSync(resolve(arg("--out")!), JSON.stringify(result, null, 1));
} finally { rmSync(scratch, { recursive: true, force: true }); }
