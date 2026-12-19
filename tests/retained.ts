// Retained decoded frames (frame-store.ts) must equal a fresh decode: an external LUT file edited in place, temporal filters, and a bounded store.
// Run: bun tests/retained.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("retained");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { FrameSource, clearReadCost } = await import("../src/media.ts");
const { frameStore, stillStore } = await import("../src/frame-store.ts");
const t0 = performance.now();
const W = 160, H = 120;

{
  const { newTimeline } = await import("../src/schema.ts"), { Project } = await import("../src/project.ts");
  const { playNamer } = await import("../src/preview-names.ts");
  const tl = newTimeline(W, H), tr = tl.tracks.find((t) => t.id === "text")!;
  tr.clips = [
    { type: "text", id: "behind", start: 0, duration: 2.1, text: "A" },
    { type: "text", id: "top", start: 1, duration: 1.1, text: "B" },
    { type: "text", id: "in", start: 2, duration: 3, text: "C", transition: { type: "crossfade", duration: 1 } },
  ];
  const path = join(tmp, "partners");
  api.create(path, { width: W, height: H });
  const name = () => playNamer(new Project(path), tl)(69, 90, true);
  const before = name();
  tr.clips[0].text = "not the partner";
  check("only the actual partner of an incoming transition keeps an earlier title in the range", name() === before);
  tr.clips[1].duration = 0.9;
  check("a different partner invalidates that range", name() !== before);
}

{
  const { Renderer } = await import("../src/render.ts"), { newTimeline } = await import("../src/schema.ts");
  const tl = newTimeline(W, H);
  tl.tracks[1].clips = Array.from({ length: 2048 }, (_, i) => ({ type: "color", id: "layer" + i, color: "red", start: (i * 151) % 2048, duration: i % 83 ? 2 : 500 }));
  const r = new Renderer(tl, 1, false, false, true);
  let visits = 0;
  const order = r.layers.map((l) => {
    const { start, end } = l;
    Object.defineProperty(l, "start", { get() { visits++; return start; } });
    return { start, end, l };
  });
  try {
    for (const t of [723, 0, 1.9999999999, 2050, 507, 723]) {
      const expected = order.filter((x) => x.start - 1e-9 <= t && t < x.end - 1e-9);
      const live = r.live(t);
      check("overlap query preserves draw order at " + t, live.length === expected.length && live.every((l, i) => l === expected[i].l));
      await r.frame(t);
    }
    check("sparse frame queries and retirement skip unrelated layers", visits < order.length, { visits });
  } finally { await r.close(); }
}

{
  const photo = join(tmp, "still.jpg");
  const mk = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x480", "-frames:v", "1", photo], { encoding: "utf8" });
  if (mk.status) { console.error(mk.stderr); process.exit(1); }
  const { Renderer } = await import("../src/render.ts"), { newTimeline } = await import("../src/schema.ts"), { resolve } = await import("../src/model.ts");
  const d = join(tmp, "stillseek");
  api.create(d, { width: W, height: H });
  await applyLatest(d, [{ op: "add_clip", track: "main", src: photo, duration: 2 }, { op: "add_clip", track: "main", type: "color", color: "red", duration: 6 }]);
  const { Project } = await import("../src/project.ts");
  const tl = resolve(new Project(d).load());
  let decodes = 0;
  const ds = (FrameSource.prototype as any).decodeStill;
  (FrameSource.prototype as any).decodeStill = function (this: any, ...a: unknown[]) { decodes++; return ds.apply(this, a); };
  frameStore.clear(); stillStore.clear();
  const r = new Renderer(tl, 1, false, true, true);
  try {
    const first = Buffer.from((await r.frame(0.5)).data());
    await r.frame(6);
    const back = Buffer.from((await r.frame(0.5)).data());
    check("a seek away from a still and back decodes the picture once (the editor keeps it)", decodes === 1, { decodes });
    check("the still read again is the same picture", first.equals(back));
    for (let n = 0; n < 64; n++) frameStore.put("video churn " + n, n, Buffer.alloc(1 << 20)); // the video frames read between two visits fill the frame store
    await r.frame(6);
    await r.frame(0.5);
    check("the frames of videos read in between do not push the still out", decodes === 1, { decodes });
  } finally { (FrameSource.prototype as any).decodeStill = ds; await r.close(); frameStore.clear(); stillStore.clear(); }
}

{ // fit none keeps the photo's own pixels even at a quarter-scale preview
  const photo = join(tmp, "native.jpg"), d = join(tmp, "native");
  ff("-f", "lavfi", "-i", "testsrc2=s=6000x4000", "-frames:v", "1", photo);
  api.create(d, { width: 1080, height: 1920 });
  await applyLatest(d, [{ op: "add_clip", track: "main", src: photo, duration: 2, fit: "none" }, { op: "add_clip", track: "main", type: "color", color: "red", duration: 6 }]);
  const frame = (t: number) => api.frameImage(d, t, { scale: 0.25, reuse: true, light: true });
  stillStore.put("older", 0, Buffer.alloc(8 << 20));
  try {
    const first = await frame(0.5);
    await frame(6);
    const back = await frame(0.5);
    check("a native 24 MP still stays cached across a seek, evicting older pictures within the 96 MiB budget",
      stillStore.bytes === 6000 * 4000 * 4 && !stillStore.get("older", 0) && first.data.equals(back.data), { bytes: stillStore.bytes });
  } finally { await api.closeFrameCache(); }
}

const clip = join(tmp, "noisy.mp4");
const mk = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${W}x${H}:r=30:d=2,noise=alls=40:allf=t+u:all_seed=7`, "-pix_fmt", "yuv420p", "-g", "15", clip], { encoding: "utf8" });
if (mk.status) { console.error(mk.stderr); process.exit(1); }
const info: any = await api.probe(clip);
const open = (filters: any[] | undefined, retain: boolean) => new FrameSource({ path: clip, kind: "video", srcW: W, srcH: H, srcFps: info.fps, srcIn: 0, rate: 30, fit: "fill", box: [W, H], srcDuration: info.video_duration ?? info.duration, facts: info, filters, retain } as any);
const same = (a: Buffer, b: Buffer) => a.length === b.length && a.equals(b);

try {
  console.log("external LUT edited in place: a retained preview matches a fresh decode");
  {
    const lut = join(tmp, "look.cube"), cube = (inv: boolean) => `LUT_3D_SIZE 2\n` + [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]].map((p) => p.map((v) => (inv ? 1 - v : v)).join(" ")).join("\n") + "\n";
    writeFileSync(lut, cube(false));
    frameStore.clear();
    const filters = [{ type: "lut", path: lut }];
    const a = open(filters, true); const before = Buffer.from(await a.readAt(5 / 30)); a.close();
    writeFileSync(lut, cube(true));
    const b = open(filters, true), got = Buffer.from(await b.readAt(5 / 30)); b.close();
    const f = open(filters, false), fresh = Buffer.from(await f.readAt(5 / 30)); f.close();
    check("the in-place edit changes the picture", !same(before, fresh));
    check("a retained read after the edit equals a fresh decode", same(got, fresh));
    // a still through the same LUT: the cached picture names the LUT's version too
    writeFileSync(lut, cube(false));
    const png = join(tmp, "red.png");
    const mk = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=64x48", "-frames:v", "1", png], { encoding: "utf8" });
    if (mk.status) { console.error(mk.stderr); process.exit(1); }
    const still = (retain: boolean) => new FrameSource({ path: png, kind: "image", srcW: 64, srcH: 48, rate: 30, fit: "fill", box: [64, 48], filters, retain } as any);
    stillStore.clear();
    const s1 = still(true), sBefore = Buffer.from(await s1.readAt(0)); s1.close();
    writeFileSync(lut, cube(true));
    const s2 = still(true), sGot = Buffer.from(await s2.readAt(0)); s2.close();
    const s3 = still(false), sFresh = Buffer.from(await s3.readAt(0)); s3.close();
    check("a still: the in-place LUT edit changes the picture", !same(sBefore, sFresh));
    check("a still: a retained read after the LUT edit equals a fresh decode", same(sGot, sFresh));
    stillStore.clear();
  }

  console.log("temporal filters (denoise, stabilize) read the same frame retained or fresh");
  for (const type of ["denoise", "stabilize"]) {
    const filters = [{ type, ...(type === "denoise" ? { strength: 8 } : {}) }];
    frameStore.clear();
    const seq = open(filters, true);
    for (let k = 0; k <= 30; k++) await seq.readAt(k / 30);
    seq.close();
    const r = open(filters, true), got = Buffer.from(await r.readAt(30 / 30)); r.close();
    const f = open(filters, false), fresh = Buffer.from(await f.readAt(30 / 30)); f.close();
    check(`${type}: slot 30 of a new retained source equals a fresh direct decode`, same(got, fresh));
    check(`${type}: nothing is retained`, frameStore.size === 0, frameStore.size);
  }

  console.log("the store is bounded by entries as well as bytes");
  {
    frameStore.clear();
    const key = JSON.stringify(["x".repeat(5000)]);
    for (let k = 0; k < 100000; k++) frameStore.put(key, k, Buffer.alloc(4));
    check("100000 tiny frames leave at most the entry cap", frameStore.size <= 1024, frameStore.size);
    check("the newest tiny frame is kept, the oldest gone", !!frameStore.get(key, 99999) && !frameStore.get(key, 0));
    for (let n = 0; n < 5000; n++) frameStore.put(JSON.stringify(["k" + n, "y".repeat(2000)]), 0, Buffer.alloc(4));
    check("thousands of other pictures stay bounded too", frameStore.size <= 1024, frameStore.size);
    frameStore.clear();
    check("clear releases entries and bytes", frameStore.size === 0 && frameStore.bytes === 0);
  }

  console.log("jumps and reverse scrubs: the running decoder or a new one, whichever the measured work says, same pixels as a fresh decode");
  {
    const big = join(tmp, "big.mp4");
    const mkb = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=6", "-pix_fmt", "yuv420p", "-g", "30", big], { encoding: "utf8" });
    if (mkb.status) { console.error(mkb.stderr); process.exit(1); }
    const bi: any = await api.probe(big);
    const openBig = (filters: any[] | undefined, retain: boolean, box: [number, number]) => new FrameSource({ path: big, kind: "video", srcW: 1280, srcH: 720, srcFps: bi.fps, srcIn: 0, rate: 30, fit: "fill", box, srcDuration: bi.video_duration ?? bi.duration, facts: bi, filters, retain } as any);
    const spawnsAt: number[] = [];
    const sp = (FrameSource.prototype as any).spawnAt;
    (FrameSource.prototype as any).spawnAt = function (this: any, k: number) { spawnsAt.push(k); return sp.call(this, k); };
    try {
      const heavy = [{ type: "blur", radius: 60 }, { type: "sharpen", amount: 1 }];
      frameStore.clear();
      const a = openBig(heavy, true, [640, 360]);
      await a.readAt(10 / 30); spawnsAt.length = 0;
      const far = Buffer.from(await a.readAt(60 / 30));
      check("a 50-slot jump whose catch-up costs far more than a new decoder starts one", spawnsAt.length === 1 && spawnsAt[0] === 60, spawnsAt);
      a.close();
      const fa = openBig(heavy, false, [640, 360]), freshFar = Buffer.from(await fa.readAt(60 / 30)); fa.close();
      check("the jumped-to picture equals a fresh decode", same(far, freshFar));

      frameStore.clear(); spawnsAt.length = 0;
      const c = openBig(undefined, true, [160, 90]);
      await c.readAt(10 / 30); spawnsAt.length = 0;
      await c.readAt(22 / 30);
      check("a 12-slot jump that is cheap to decode keeps the running decoder", spawnsAt.length === 0, spawnsAt);
      c.close();

      frameStore.clear(); clearReadCost(); spawnsAt.length = 0; // untrained: what the forward cases above measured is forgotten, so this block holds alone, in any order
      const r = openBig(undefined, true, [160, 90]), got: Buffer[] = [];
      for (let k = 90; k >= 70; k--) got.push(Buffer.from(await r.readAt(k / 30)));
      check("a cold reverse scrub starts one decoder at each slot it asks for, none before it (no speculation)", spawnsAt.join() === Array.from({ length: 21 }, (_, i) => 90 - i).join(), spawnsAt);
      let allEqual = true;
      for (let i = 0; i < got.length; i++) { const k = 90 - i, f = openBig(undefined, false, [160, 90]), x = Buffer.from(await f.readAt(k / 30)); f.close(); if (!same(got[i], x)) allEqual = false; }
      check("every picture of the scrub equals a fresh decode", allEqual);
      r.close();

      frameStore.clear(); clearReadCost(); spawnsAt.length = 0;
      const one = openBig(undefined, true, [160, 90]);
      await one.readAt(50 / 30); spawnsAt.length = 0;
      await one.readAt(49 / 30);
      check("one isolated step back starts its decoder at that slot, not earlier", spawnsAt.length === 1 && spawnsAt[0] === 49, spawnsAt);
      one.close();
    } finally { (FrameSource.prototype as any).spawnAt = sp; }
  }

  console.log("profile-seek: waits are a union, traversals are real, a short timeline says so");
  {
    const { unionMs } = await import("../scripts/intervals.ts");
    check("overlapping waits count once", unionMs([[0, 10], [2, 8], [5, 12], [20, 25]]) === 17, unionMs([[0, 10], [2, 8], [5, 12], [20, 25]]));
    const d = join(tmp, "short");
    api.create(d, { preset: "720p" });
    await applyLatest(d, [
      { op: "add_clip", track: "main", src: clip, duration: 1.5 },
      { op: "add_clip", track: "overlay", src: clip, at: 0, duration: 1.5, size: ["60%", "60%"] },
      { op: "add_clip", track: "overlay", src: clip, at: 0, duration: 1.5, size: ["30%", "30%"], position: "top_right" },
    ]);
    const out = join(tmp, "seek.json");
    const r = spawnSync(process.execPath, ["--no-install", join(import.meta.dir, "../scripts/profile-seek.ts"), d, "--n", "20", "--patterns", "--out", out], { encoding: "utf8", env: process.env });
    check("profile-seek runs on a short timeline", r.status === 0, r.stderr.slice(0, 300));
    const s: any = JSON.parse(readFileSync(out, "utf8"));
    check("concurrent layers: no sample has a negative 'other' time", s.raw.other.length > 0 && Math.min(...s.raw.other) >= 0, Math.min(...s.raw.other));
    check("a traversal that does not fit is reported insufficient, not clamped to a repeated slot", !!s.shapes.reverse.insufficient && !s.shapes.reverse.raw, s.shapes.reverse);
    check("a shape that fits is measured on every sample", s.shapes.random.raw.length === 20 && new Set(s.shapes.sequential.raw).size > 0);
  }
} finally { frameStore.clear(); await api.closeFrameCache(); }

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
