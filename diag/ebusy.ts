// A render with 2 workers whose progress callback throws, repeated: does removing the tmp dir fail, and what holds it?
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { procs } from "./rm-hook.ts";
const tmp = mkdtempSync(join(tmpdir(), "ebusy-"));
process.env.AGENTCUT_HOME = join(tmp, "home"); process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("../src/api.ts");
const { renderVideo } = await import("../src/encode.ts");
const m = join(tmp, "media"); mkdirSync(m);
const ff = (...a: string[]) => { const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...a]); if (r.status) throw new Error(String(r.stderr)); };
ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=3", "-pix_fmt", "yuv420p", join(m, "v.mp4"));
ff("-f", "lavfi", "-i", "sine=frequency=220:duration=4", "-ac", "2", join(m, "music.wav"));
const P = join(tmp, "proj");
api.create(P, { width: 320, height: 240, fps: 24 });
await api.apply(P, [
  { op: "add_clip", track: "overlay", src: join(m, "v.mp4"), at: 0, duration: 2, size: [120, 90], position: "top_left" },
  { op: "add_clip", track: "text", text: "ALPHA", at: 0, duration: 2, font_size: 48 },
  { op: "add_clip", track: "music", src: join(m, "music.wav"), volume: 0.5, until_end: true },
], { author: "zed", revision: 0 });
const p = api.openProject(P);
const tl = () => p.absolutized(p.load());
const tally: Record<string, number> = {};
for (let i = 0; i < 30; i++) {
  let msg = "resolved";
  try { await renderVideo(tl(), p.root, join(P, "renders", `pg${i}.mp4`), { workers: 2, end: 1, progress: () => { throw new Error("progress boom"); } }); }
  catch (e: any) { msg = e.code === "EBUSY" ? "EBUSY" : e.message; }
  tally[msg] = (tally[msg] ?? 0) + 1;
  if (msg === "EBUSY") { await new Promise((r) => setTimeout(r, 2000)); console.log(`  run ${i}: 2 s after the EBUSY, procs:\n${procs()}`); }
}
console.log("rmSync hook calls:", (globalThis as any).__rmCalls, "tally:", JSON.stringify(tally));
