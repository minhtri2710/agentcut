// usage: bun scripts/profile-edits.ts [--clips N] [--runs R] [--out F]
// The cost of one local edit on a large timeline, by phase: a project of N clips (main: magnetic colour clips with a crossfade every 50th and a video clip
// every 100th; titles attached to every 10th main clip; free overlaps on overlay; a compound; music, voice) is built once, then each run times
// api.apply of one edit (trim_clip on a clip in the middle, update_clip of a title's text, move_clip of an overlay), undo and redo, and the pieces they
// call (Project.load, resolve, validate, save) and the UI frame cache's fingerprint (frameAssetStats over the timeline) and a reused frame after the edit.
// Writes only in its own temp dir. One machine, not a gate.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as presolve } from "node:path";
import { spawnSync } from "node:child_process";
import * as api from "../src/api.ts";
import { resolve as resolveTl } from "../src/layout.ts";
import { Project } from "../src/project.ts";
import { stat } from "./play-metrics.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const N = Number(arg("--clips") ?? 10000), runs = Number(arg("--runs") ?? 10), A = "bench";
const tmp = mkdtempSync(join(tmpdir(), "agentcut-profile-edits-"));
process.env.AGENTCUT_HOME ??= join(tmp, "home"); process.env.AGENTCUT_CACHE ??= join(tmp, "cache");
const dir = join(tmp, "p"), vid = join(tmp, "v.mp4");
spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", vid]);
const t = () => performance.now();
try {
  api.create(dir, { width: 640, height: 360, fps: 30 });
  const main = Math.round(N * 0.8), titles = Math.round(main / 10), over = N - main - titles;
  const ops: any[] = [];
  for (let i = 0; i < main; i++) ops.push(i % 100 === 99 ? { op: "add_clip", track: "main", src: vid, duration: 1, ...(i % 50 === 49 ? { transition: "crossfade" } : {}) }
    : { op: "add_clip", track: "main", type: "color", color: i % 2 ? "#204060" : "#603020", duration: 1, ...(i % 50 === 49 ? { transition: "crossfade" } : {}) });
  ops.push({ op: "add_clip", track: "music", src: vid, until_end: true });
  let b0 = t();
  let rev = (await api.apply(dir, ops, { author: A, revision: 0 })).revision;
  const p = new Project(dir), ids = p.load().tracks.find((x) => x.id === "main")!.clips.map((c) => c.id);
  const ops2: any[] = [];
  for (let i = 0; i < titles; i++) ops2.push({ op: "add_clip", track: "text", text: "T" + i, attach_to: ids[i * 10], offset: 0.1, duration: 0.8 });
  for (let i = 0; i < over; i++) ops2.push({ op: "add_clip", track: "overlay", type: "color", color: "#ffffff80", at: i * 0.7, duration: 1.5, size: ["20%", "20%"] });
  rev = (await api.apply(dir, ops2, { author: A, revision: rev })).revision;
  const ov = p.load().tracks.find((x) => x.id === "overlay")!.clips.map((c) => c.id);
  rev = (await api.apply(dir, [{ op: "make_compound", ids: [ov[0], ov[1], ov[2]] }], { author: A, revision: rev }).catch((e) => { console.error("compound:", e.message); return { revision: rev }; })).revision;
  const build = t() - b0, size = JSON.stringify(p.load()).length;
  const mid = ids[Math.floor(main / 2)], text = p.load().tracks.find((x) => x.id === "text")!.clips[Math.floor(titles / 2)].id;
  const rows: Record<string, number[]> = {};
  const add = (k: string, v: number) => (rows[k] ??= []).push(v);
  const { renderCachedFrame } = await import("../src/frame-cache.ts");
  const frame = (tl: any, at: number) => api.frameImage(dir, at, { reuse: true, scale: 0.25 });
  for (let r = 0; r < runs; r++) {
    let s = t(); const tl = p.load(); add("load", t() - s);
    s = t(); resolveTl(structuredClone(tl)); add("resolve", t() - s);
    s = t(); structuredClone(tl); add("clone", t() - s);
    s = t(); p.validate(tl); add("validate", t() - s);
    s = t(); JSON.stringify(tl, null, 2); add("stringify", t() - s);
    s = t(); await frame(tl, Math.floor(main / 2) + 0.5); add("frameReused", t() - s);
    s = t(); rev = (await api.apply(dir, [{ op: "trim_clip", id: mid, trim_end: r % 2 ? -0.1 : 0.1 }], { author: A, revision: rev })).revision; add("apply.trim(ripple)", t() - s);
    s = t(); await frame(null, Math.floor(main / 2) + 0.5); add("frameAfterEdit", t() - s);
    s = t(); rev = (await api.apply(dir, [{ op: "update_clip", id: text, set: { text: "edit " + r } }], { author: A, revision: rev })).revision; add("apply.text", t() - s);
    s = t(); rev = (await api.apply(dir, [{ op: "update_clip", id: ov[10 + r], set: { start: 5 + r } }], { author: A, revision: rev })).revision; add("apply.moveOverlay", t() - s);
    s = t(); rev = (await api.undo(dir, 1, rev, A)).revision; add("undo", t() - s);
    s = t(); rev = (await api.redo(dir, 1, rev, A)).revision; add("redo", t() - s);
  }
  const out = { clips: N, jsonKB: Math.round(size / 1024), buildMs: Math.round(build), runs, ms: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, stat(v)])) };
  console.log(JSON.stringify({ ...out, ms: Object.fromEntries(Object.entries(out.ms).map(([k, v]: any) => [k, [v.p50, v.p95]])) }));
  if (arg("--out")) writeFileSync(presolve(arg("--out")!), JSON.stringify(out, null, 1));
  await api.closeFrameCache();
} finally { rmSync(tmp, { recursive: true, force: true }); }
