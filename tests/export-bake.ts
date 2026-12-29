// The baking hand-off (export_timeline bake=true): picture and sound rebuilt from the exported file alone (tests/nle-rebuild.ts) against AgentCut's own render.
// Run: bun tests/export-bake.ts [--keep] [--only name,name]          (needs ffmpeg on PATH)
//
// Tolerance. Picture, per sampled frame: mean absolute RGB difference <= 3 of 255, and at most 1% of pixels more than 32 off in a channel. The two sides
// decode different files (the render a ProRes 422 of the whole edit, the hand-off its sources and baked ProRes), so codec noise remains, at sharp edges most.
// The rebuilt frame is brought to the render's 4:2:2 colour first: the finest AgentCut delivers, and what an opaque baked file holds. Every case that bakes a picture also shows the plain export failing the same bounds, so they tell a lost effect from noise.
// Sound: the difference of the two mixes at least 30 dB under the render's (16-bit and resampling noise), and no 20 ms window more than 0.05 off in amplitude.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fakePath, writeFake } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, MCP_TS, removeTmp, runCli } from "./harness.ts";
import { picture, RATE, readFcpxml, readOtio, samples, sound } from "./nle-rebuild.ts";

const tmp = makeTmp("bake");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",") : null;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e?.code ?? String(e));

// the matte helper's stand-in: the left half transparent
const fake = fakePath(join(tmp, "fake-uv"));
writeFake(fake, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 1 }));
`);
process.env.AGENTCUT_UV = fake;
mkdirSync(join(process.env.AGENTCUT_CACHE!, "models", "u2netp"), { recursive: true });
writeFileSync(join(process.env.AGENTCUT_CACHE!, "models", "u2netp", "u2netp.onnx"), "");

// synthetic sources at the canvas size, tagged BT.709 so both sides read them the same way
const W = 270, H = 480, m = join(tmp, "src");
mkdirSync(m);
const TAGS = ["-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-crf", "8"];
const video = (name: string, lavfi: string, tone: number, seconds = 4, rate = "30") => {
  const f = join(m, name);
  ff("-f", "lavfi", "-i", `${lavfi}=size=${W}x${H}:rate=${rate}:duration=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=${tone}:sample_rate=48000:duration=${seconds}`, "-shortest", "-vf", "scale=out_color_matrix=bt709", ...TAGS, "-c:a", "pcm_s16le", f);
  return f;
};
const A = video("a.mov", "testsrc2", 440), B = video("b.mov", "testsrc", 660), C = video("c.mov", "rgbtestsrc", 550), A29 = video("a29.mov", "testsrc2", 440, 4, "30000/1001");
// an HLG BT.2020 source: the render converts it to BT.709, an editor would grade it its own way
const HDR = join(m, "hlg.mov");
ff("-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=30:duration=4`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-shortest", "-vf", "format=yuv422p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc",
  "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", "-c:a", "pcm_s16le", HDR);
const STICKER = join(m, "sticker.png"), MUSIC = join(m, "music.wav"), VOICE = join(m, "voice.wav");
ff("-f", "lavfi", "-i", "color=c=0xff8800:s=120x120,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(hypot(X-60,Y-60),56),if(lt(X,60),255,128),0)'", "-frames:v", "1", STICKER);
ff("-f", "lavfi", "-i", "sine=frequency=110:sample_rate=48000:duration=8", "-ac", "2", MUSIC);
ff("-f", "lavfi", "-i", "sine=frequency=990:sample_rate=48000:duration=1", "-ac", "2", VOICE);

interface Case {
  name: string;
  ops: any[];
  settings?: Record<string, any>;
  after?: (dir: string) => Promise<unknown>;
  /** the rebuilt picture must differ from a plain export's too */
  loses?: "picture" | "sound" | "both";
  format?: "otio";
}
const main = (src: string, o: Record<string, any> = {}) => ({ op: "add_clip", track: "main", src, duration: 1.5, ...o });
const two = [main(A, { id: "a" }), main(B, { id: "b" })];
const over = (o: Record<string, any>) => ({ op: "add_clip", track: "overlay", at: 0.5, duration: 1.5, ...o });
const CASES: Case[] = [
  { name: "grade", ops: [main(A, { id: "a", color: { saturation: 0.1, exposure: 0.4 } }), main(B, { id: "b" })], loses: "picture" },
  { name: "keyframes", ops: [...two, over({ src: C, id: "k", size: [150, 260], keyframes: { x: [[0, 80], [1.4, 190, "ease_in_out"]], opacity: [[0, 0.3], [1.4, 1]] } })], loses: "picture" },
  { name: "motion", ops: [main(A, { id: "a", motion: "ken_burns" }), main(B, { id: "b" })], loses: "picture" },
  { name: "mask", ops: [...two, over({ src: C, id: "k", mask: { shape: "circle", feather: 6 } })], loses: "picture" },
  { name: "title", ops: [...two, { op: "add_clip", track: "text", text: "SALE 30%", id: "t", at: 0.5, duration: 1.5, preset: "title_bold", font_size: 48, shadow: true }], loses: "picture" },
  { name: "captions", ops: [...two, { op: "add_captions", words: [{ text: "one", start: 0.4, end: 0.8 }, { text: "two", start: 0.8, end: 1.4 }, { text: "three", start: 1.4, end: 2.2 }], font_size: 40 }], loses: "picture" },
  { name: "shape", ops: [...two, over({ type: "shape", shape: "star", size: [140, 140], id: "s" })], loses: "picture" },
  { name: "sticker", ops: [...two, over({ src: STICKER, id: "s", size: [120, 120], position: "top_right" })], loses: "picture" },
  { name: "compound", ops: [...two, over({ src: C, id: "k", size: [150, 260] }), over({ src: STICKER, id: "s", size: [100, 100], at: 0.8, duration: 1 }), { op: "make_compound", ids: ["k", "s"], name: "group" }], loses: "picture" },
  { name: "speed_ramp", ops: [main(A, { id: "a", duration: 2 }), main(B, { id: "b" }), { op: "set_keyframes", id: "a", prop: "speed", keyframes: [[0, 0.5], [2, 2]] }], loses: "both" },
  { name: "reverse", ops: [main(A, { id: "a", reverse: true }), main(B, { id: "b" })], loses: "both" },
  { name: "background_removal", ops: two, after: async (d) => { await applyLatest(d, [{ op: "remove_background", id: "a" }]); await api.prepare(d); }, settings: { background: "#204060" }, loses: "picture" },
  { name: "smooth", ops: [main(A, { id: "a", speed: 0.25 }), main(B, { id: "b" })], after: async (d) => { await applyLatest(d, [{ op: "update_clip", id: "a", set: { smooth_slow_motion: true } }]); await api.prepare(d); }, loses: "picture" },
  { name: "sound_effects", ops: [main(A, { id: "a", volume: 0.5, eq: "voice_clarity" }), main(B, { id: "b" }), { op: "add_sound_effect", kind: "hit", at: 1.5 }], settings: { loudness: null }, loses: "sound" },
  { name: "ducked_music", ops: [...two, { op: "add_clip", track: "music", src: MUSIC, id: "mu", until_end: true }, { op: "add_clip", track: "voice", src: VOICE, id: "vo", at: 1 }], loses: "sound" },
  { name: "fades", ops: [main(A, { id: "a", fade_in: 0.5, volume: 0.8 }), main(B, { id: "b", fade_out: 0.5, opacity: 0.6 }), { op: "add_clip", track: "music", src: MUSIC, id: "mu", until_end: true, fade_in: 1, volume: 0.3 }, { op: "update_track", id: "music", set: { volume: 0.7 } }, { op: "update_track", id: "main", set: { volume: 0.9 } }], settings: { loudness: null } },
  { name: "detached_audio", ops: [...two, { op: "detach_audio", id: "a" }] },
  { name: "fps2997", ops: [main(A29, { id: "a", duration: 1.001 }), main(B, { id: "b", duration: 1.001, color: { saturation: 0 } }), main(C, { id: "c", duration: 1.001 })], settings: { fps: 29.97 }, loses: "picture" },
  { name: "transitions", ops: [main(A, { id: "a" }), main(B, { id: "b", transition: { type: "slide_left", duration: 0.5 } }), main(C, { id: "c", transition: { type: "dip_black", duration: 0.4 } })], loses: "picture" },
  // the outgoing clip is rendered for its own sake and ends inside the transition: the rest of the transition is rendered too
  { name: "overhang", ops: [...two, over({ src: C, id: "o", size: [200, 300], at: 0.5, duration: 1 }), over({ src: A, id: "n", at: 1.2, duration: 1.2, transition: { type: "slide_left", duration: 0.6 } })], loses: "picture" },
  { name: "composite", ops: [...two, over({ src: C, id: "k", blend: "screen" })], settings: { effects: [] }, after: (d) => applyLatest(d, [{ op: "add_effect", type: "vignette", start: 1, duration: 1.5 }]), loses: "picture" },
  { name: "hdr", ops: [main(HDR, { id: "a" }), main(B, { id: "b" })], loses: "picture" },
  { name: "compound_sound", ops: [...two, { op: "add_clip", track: "music", src: MUSIC, id: "mu", duration: 2 }, { op: "add_clip", track: "music", src: VOICE, id: "s2", at: 2 }, { op: "add_clip", track: "voice", src: VOICE, id: "vo", at: 0.8 }, { op: "make_compound", ids: ["mu", "s2"], name: "bed" }] },
  { name: "otio", ops: [main(A, { id: "a", fade_in: 0.4 }), main(B, { id: "b", color: { saturation: 0 } }), { op: "add_clip", track: "text", text: "HI", at: 0.5, duration: 1, font_size: 60 }, { op: "add_clip", track: "music", src: MUSIC, id: "mu", until_end: true, volume: 0.4 }], format: "otio", loses: "both" },
];

/** the render's frames, RGBA, and its mix */
function rendered(file: string, frames: number[]) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select='${frames.map((f) => `eq(n,${f})`).join("+")}',format=rgba`, "-fps_mode", "passthrough", "-f", "rawvideo", "-"], { maxBuffer: 1 << 29 });
  return frames.map((_, i) => r.stdout.subarray(i * W * H * 4, (i + 1) * W * H * 4));
}
/** an RGBA frame after 4:2:2 BT.709, as a file of the render's kind holds it */
function as422(frame: Buffer) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-i", "-", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv422p10le,scale=in_color_matrix=bt709:in_range=tv,format=rgba", "-f", "rawvideo", "-"], { input: frame, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  return r.stdout;
}
function frameError(a: Buffer, rebuilt: Buffer) {
  const b = as422(rebuilt);
  let sum = 0, far = 0;
  for (let i = 0; i < a.length; i += 4) {
    let worst = 0;
    for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); sum += d; if (d > worst) worst = d; }
    if (worst > 32) far++;
  }
  return { mean: sum / ((a.length / 4) * 3), far: far / (a.length / 4) };
}
const passes = (e: { mean: number; far: number }) => e.mean <= 3 && e.far <= 0.01;
function soundError(ref: Float32Array, got: Float32Array) {
  const n = Math.min(ref.length, got.length), win = Math.round(RATE * 0.02) * 2;
  let se = 0, sr = 0, peak = 0;
  for (let i = 0; i < n; i += win) {
    let e = 0, k = 0;
    for (let j = i; j < Math.min(n, i + win); j++, k++) { const d = ref[j] - got[j]; e += d * d; se += d * d; sr += ref[j] * ref[j]; }
    peak = Math.max(peak, Math.sqrt(e / k));
  }
  return { db: se === 0 ? -200 : 10 * Math.log10(se / (sr || 1e-12)), window: peak };
}
const soundPasses = (e: { db: number; window: number }) => e.db <= -30 && e.window <= 0.05;

const table: string[] = [];
for (const c of CASES) {
  if (only && !only.includes(c.name)) continue;
  console.log(c.name);
  const d = join(tmp, c.name);
  api.create(d, { width: W, height: H, fps: c.settings?.fps ?? 30 });
  if (c.settings) await applyLatest(d, [{ op: "set_settings", ...c.settings }]);
  await applyLatest(d, c.ops).catch((e) => { throw new Error(`${c.name}: ${e.message} ${JSON.stringify(e.details ?? e.issues)}`); });
  await c.after?.(d);
  const reference = join(tmp, `${c.name}.mov`);
  const r: any = await api.render(d, { out: reference });
  const ext = c.format === "otio" ? "otio" : "fcpxml", read = c.format === "otio" ? readOtio : readFcpxml;
  const plain: any = await api.exportTimeline(d, { out: join(tmp, `plain-${c.name}.${ext}`) });
  const res: any = await api.exportTimeline(d, { out: join(tmp, `${c.name} hand off.${ext}`), bake: true });
  const built = read(res.output);
  check(`  the file is as long as the render (${r.frames ?? "?"} frames)`, built.frames === r.frames, [built.frames, r.frames]);
  // every clip boundary and the middle of each stretch between two, so starts, ends, cuts and transitions are all sampled
  const edges = [...new Set([0, built.frames, ...built.items.flatMap((it) => [it.at - it.head, it.at, it.at + it.dur, it.at + it.dur + it.tail]), ...res.baked.flatMap((b: any) => [b.start_frame, b.end_frame])])].filter((f) => f >= 0 && f <= built.frames).sort((a, b) => a - b);
  const frames = [...new Set(edges.slice(1).flatMap((e, i) => [edges[i], Math.floor((edges[i] + e) / 2), e - 1]))].sort((a, b) => a - b);
  const ref = rendered(reference, frames);
  const errors = frames.map((f, i) => ({ f, ...frameError(ref[i], picture(built, f, W, H)) }));
  const worst = errors.reduce((a, b) => (b.mean > a.mean ? b : a));
  const bad = errors.filter((e) => !passes(e));
  check(`  picture at ${frames.length} frames as rendered (worst mean ${worst.mean.toFixed(2)} at frame ${worst.f}, far ${(Math.max(...errors.map((e) => e.far)) * 100).toFixed(2)}%)`, !bad.length, bad.slice(0, 4));
  const refSound = samples(reference), mix = sound(built), se = soundError(refSound, mix);
  check(`  sound as rendered (difference ${se.db.toFixed(1)} dB, worst window ${se.window.toFixed(4)})`, soundPasses(se), se);
  if (c.loses) {
    const p = read(plain.output);
    const lostPicture = frames.some((f, i) => !passes(frameError(ref[i], picture(p, f, W, H)))), lostSound = !soundPasses(soundError(refSound, sound(p)));
    check(`  without bake the ${c.loses} is not the render's`, (c.loses === "sound" || lostPicture) && (c.loses === "picture" || lostSound), { lostPicture, lostSound });
  }
  check("  every link is relative to the folder or the source's own file", built.links.every((l) => l.startsWith("file:") ? !l.includes("%20media/") : l.includes("%20media/")), built.links);
  check("  every baked file is listed with its frames, reasons and size, and is there", res.baked.every((b: any) => existsSync(b.file) && b.bytes > 0 && b.end_frame > b.start_frame && b.reasons.length)
    && (res.media ? readdirSync(res.media).length === res.baked.length : res.baked.length === 0), res.baked);
  table.push(`${c.name}: picture mean <= ${worst.mean.toFixed(2)}, sound ${se.db.toFixed(1)} dB, baked ${res.baked.map((b: any) => `${basename(b.file)} [${b.start_frame},${b.end_frame})`).join("; ") || "nothing"}`);
}
writeFileSync(join(tmp, "measured.txt"), table.join("\n") + "\n");
console.log(table.join("\n"));

if (!only) {
  console.log("what only approximates, and says so");
  {
    // an editor's cross dissolve is linear and the render's crossfade eases: the clips stay editable, and the difference is measured and reported
    const x = join(tmp, "dissolve");
    api.create(x, { width: W, height: H, fps: 30 });
    await applyLatest(x, [main(A, { id: "a" }), main(B, { id: "b", transition: { type: "crossfade", duration: 0.5 } })]);
    const r: any = await api.render(x, { out: join(tmp, "dissolve.mov") });
    const res: any = await api.exportTimeline(x, { out: join(tmp, "dissolve.fcpxml"), bake: true });
    const built = readFcpxml(res.output), frames = Array.from({ length: r.frames }, (_, i) => i), ref = rendered(join(tmp, "dissolve.mov"), frames);
    const errors = frames.map((f) => frameError(ref[f], picture(built, f, W, H)));
    const inside = Math.max(...errors.slice(30, 45).map((e) => e.mean)), outside = errors.filter((_, f) => f < 30 || f >= 45).filter((e) => !passes(e)).length;
    check(`  a crossfade stays native: exact outside it, mean <= ${inside.toFixed(1)} inside, reported`, !res.baked.length && !outside && inside < 32 && res.approximated.some((n: any) => n.type === "transition"), { inside, outside, approximated: res.approximated });
    table.push(`crossfade (native): picture mean <= ${inside.toFixed(1)} inside the dissolve, sound ${soundError(samples(join(tmp, "dissolve.mov")), sound(built)).db.toFixed(1)} dB`);
    console.log(table.at(-1));
    const y = join(tmp, "dissolve-linear");
    api.create(y, { width: W, height: H, fps: 30 });
    await applyLatest(y, [main(A, { id: "a" }), main(B, { id: "b", transition: { type: "crossfade", duration: 0.5, ease: "linear" } })]);
    await api.render(y, { out: join(tmp, "dissolve-linear.mov") });
    const linear: any = await api.exportTimeline(y, { out: join(tmp, "dissolve-linear.fcpxml"), bake: true });
    const lref = rendered(join(tmp, "dissolve-linear.mov"), frames), lbad = frames.filter((f) => !passes(frameError(lref[f], picture(readFcpxml(linear.output), f, W, H))));
    check("  a linear crossfade stays native and is the render's", !linear.baked.length && !lbad.length, { lbad, baked: linear.baked });

    const l = join(tmp, "limiter");
    api.create(l, { width: W, height: H, fps: 30 });
    await applyLatest(l, [main(A, { id: "a" }), main(B, { id: "b" }), { op: "add_sound_effect", kind: "hit", at: 1.5 }]);
    await api.render(l, { out: join(tmp, "limiter.mov") });
    const lr: any = await api.exportTimeline(l, { out: join(tmp, "limiter.fcpxml"), bake: true });
    const level = (a: Float32Array) => 10 * Math.log10(a.reduce((s, v) => s + v * v, 0) / a.length);
    const off = level(sound(readFcpxml(lr.output))) - level(samples(join(tmp, "limiter.mov")));
    check(`  peaks at the loudness ceiling: the level is within 2 dB (${off.toFixed(2)}) and the result says so`, Math.abs(off) < 2 && lr.approximated.some((n: any) => n.type === "loudness"), { off, approximated: lr.approximated });
  }

  console.log("what is baked and what is not");
  const d = join(tmp, "rules");
  api.create(d, { width: W, height: H, fps: 30 });
  await applyLatest(d, [main(A, { id: "a" }), main(B, { id: "b", name: "opaque", color: { exposure: 0.3 } }), main(C, { id: "c" }),
    over({ src: STICKER, id: "s", size: [100, 100], at: 3, duration: 1 }), { op: "add_clip", track: "music", src: MUSIC, id: "mu", until_end: true }]);
  const plainFile = join(tmp, "rules-plain.fcpxml");
  await api.exportTimeline(d, { out: plainFile });
  const res: any = await api.exportTimeline(d, { out: join(tmp, "rules.fcpxml"), bake: true });
  const xml = readFileSync(res.output, "utf8");
  const pictures = res.baked.filter((b: any) => b.kind === "picture");
  check("  only the graded clip and the sticker are rendered, on their own frames", JSON.stringify(pictures.map((b: any) => [b.clips, b.start_frame, b.end_frame])) === JSON.stringify([[["b"], 45, 90], [["s"], 90, 120]]), pictures);
  check("  the clips around stay the source's own", xml.includes("/src/a.mov\"") && xml.includes("/src/c.mov\""), res.baked);
  const probe = (f: string) => spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,pix_fmt,nb_frames", "-of", "csv=p=0", f], { encoding: "utf8" }).stdout.trim();
  check("  an opaque picture is ProRes 422, a transparent one keeps its alpha (ProRes 4444)", probe(pictures[0].file) === "prores,yuv422p10le,45" && /^prores,yuva444p1[02]le,30$/.test(probe(pictures[1].file)), [probe(pictures[0].file), probe(pictures[1].file)]);
  const again: any = await api.exportTimeline(d, { out: join(tmp, "rules-dry.fcpxml"), bake: true, dryRun: true });
  check("  dry_run lists the same files with an estimate and writes nothing", again.dry_run && again.baked.length === res.baked.length && again.estimate.bytes > 0 && again.estimate.seconds > 0 && !existsSync(again.output) && !existsSync(again.media), again);
  const rerun: any = await api.exportTimeline(d, { out: join(tmp, "rules-plain2.fcpxml") });
  check("  without bake the file is what it was before a baking export", readFileSync(rerun.output, "utf8") === readFileSync(plainFile, "utf8"));
  check("  dry_run without bake is refused", (await code(api.exportTimeline(d, { dryRun: true }))) === "bad_value");

  console.log("nothing overwritten, nothing half made");
  const out = join(tmp, "stop");
  mkdirSync(out);
  const listing = () => readdirSync(out).sort().join();
  const to = join(out, "cut.fcpxml");
  let seen = 0;
  const ac = new AbortController();
  check("  cancelled while drawing", (await code(api.exportTimeline(d, { out: to, bake: true, signal: ac.signal, progress: (n) => { seen = n; ac.abort(new Error("stop")); } }))).includes("stop") && seen > 0);
  check("  leaves nothing", listing() === "", listing());
  const { exportBaked } = await import("../src/export-bake.ts");
  const { Project } = await import("../src/project.ts");
  const { resolve } = await import("../src/model.ts");
  const p = new Project(d), tl = p.absolutized(resolve(p.load()));
  check("  a disk with too little room is refused before drawing", (await code(exportBaked(structuredClone(tl), "fcpxml", to, p.root, { free: () => 1e6 }))) === "disk_full" && listing() === "", listing());
  let calls = 0;
  check("  a disk that fills on the way stops it", (await code(exportBaked(structuredClone(tl), "fcpxml", to, p.root, { free: () => (calls++ ? 1e6 : 1e12) }))) === "disk_full" && listing() === "", [calls, listing()]);
  const broken = structuredClone(tl);
  broken.assets[broken.tracks[0].clips[1].asset].path = join(tmp, "gone.mov");
  check("  a render that fails", (await code(exportBaked(broken, "fcpxml", to, p.root))) !== "ok" && listing() === "", listing());
  mkdirSync(join(out, "cut media"));
  writeFileSync(join(out, "cut media", "mine.txt"), "mine");
  const beside: any = await api.exportTimeline(d, { out: to, bake: true });
  check("  a media folder that exists is left alone and another is used", basename(beside.media) === "cut media 2" && readdirSync(join(out, "cut media")).join() === "mine.txt", beside.media);
  check("  an existing export file is not overwritten", (await code(api.exportTimeline(d, { out: to, bake: true }))) === "exists" && !existsSync(join(out, "cut media 3")), listing());

  const np = join(tmp, "not-prepared");
  api.create(np, { width: W, height: H, fps: 30 });
  await applyLatest(np, [main(A, { id: "a", speed: 0.5 }), main(B, { id: "b" })]);
  await applyLatest(np, [{ op: "update_clip", id: "a", set: { smooth_slow_motion: true } }]);
  check("  missing prepared frames: not_prepared, as render", (await code(api.exportTimeline(np, { out: join(out, "np.fcpxml"), bake: true }))) === "not_prepared" && !existsSync(join(out, "np.fcpxml")) && !existsSync(join(out, "np media")), listing());
  check("  and the plain export still writes", (await code(api.exportTimeline(np, { out: join(out, "np-plain.fcpxml") }))) === "ok");

  console.log("names and CLI");
  const nm = join(tmp, "names");
  api.create(nm, { width: W, height: H, fps: 30 });
  await applyLatest(nm, [main(A, { id: "a", name: 'con', color: { exposure: 0.3 } }), main(B, { id: "b", name: 'a/b: "c"?. ', color: { exposure: 0.3 } })]);
  const cli = runCli(["export", "-p", nm, "-o", join(tmp, "names.fcpxml"), "--bake"], { author: "test" });
  check("  agentcut export --bake", cli.status === 0 && cli.json?.ok !== false && cli.json?.baked?.length === 2, cli.json ?? cli.stderr);
  check("  file names are legal on Windows too", cli.json?.baked?.every((b: any) => !/[<>:"/\\|?*]|[. ]\.[a-z]+$/.test(basename(b.file)) && !/^con\./i.test(basename(b.file))), cli.json?.baked?.map((b: any) => basename(b.file)));
  const dry = runCli(["export", "-p", nm, "-o", join(tmp, "dry.fcpxml"), "--bake", "--dry-run"], { author: "test" });
  check("  agentcut export --bake --dry-run", dry.status === 0 && dry.json?.dry_run === true && dry.json?.estimate?.files === 2 && !existsSync(join(tmp, "dry.fcpxml")), dry.json ?? dry.stderr);

  console.log("MCP");
  const client = new Client({ name: "agentcut-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", MCP_TS], env: process.env as Record<string, string> }));
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as any[]).find((x) => x.type === "text").text);
  try {
    const preview = await call("export_timeline", { project: nm, output: join(tmp, "mcp.fcpxml"), bake: true, dry_run: true });
    check("  export_timeline bake dry_run", preview.ok && preview.dry_run && preview.baked.length === 2 && !existsSync(join(tmp, "mcp.fcpxml")), preview);
    let job = await call("export_timeline", { project: nm, output: join(tmp, "mcp.fcpxml"), bake: true, wait_seconds: 0 });
    check("  export_timeline bake answers with a job when not waited for", job.status === "running" && !!job.job_id, job);
    job = await call("render_status", { job_id: job.job_id, wait_seconds: 600 });
    check("  render_status has its result", job.status === "done" && job.result?.baked?.length === 2 && existsSync(join(tmp, "mcp.fcpxml")), job);
  } finally { await client.close(); }
}

console.log(failures() ? `${failures()} FAILED` : "all passed", tmp);
if (!process.argv.includes("--keep") && !failures()) removeTmp(tmp);
process.exit(failures() ? 1 : 0);
