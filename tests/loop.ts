// The loop point: where the finished video, or a clip with loop=true, starts over. Each row is a synthetic case whose answer is known by construction.
// Run: bun tests/loop.ts [--keep]          (needs ffmpeg on PATH)
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyLatest, check, failures, ff, makeTmp, MCP_TS, probeValue, removeTmp, runCli } from "./harness.ts";

const tmp = makeTmp("loop");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");

// a textured picture that pans round a closed path once every 90 frames: 90 frames loop, any other count does not
const PAN = "128+60*sin((X+40*sin(2*PI*N/90))/11)*cos((Y+40*cos(2*PI*N/90))/13)+50*lt(hypot(X-160-40*cos(2*PI*N/90),Y-90-40*sin(2*PI*N/90)),30)";
const video = (name: string, frames: number, o: { lum?: string; filter?: string; tone?: string } = {}) => {
  const out = join(tmp, name + (o.tone ? ".mov" : ".mp4"));
  ff("-f", "lavfi", "-i", `color=c=black:s=320x320:r=30,format=gray,geq=lum='${o.lum ?? PAN}'${o.filter ?? ""}`, ...(o.tone ? ["-f", "lavfi", "-i", `sine=f=${o.tone}:r=48000:d=${frames / 30}`, "-c:a", "pcm_s16le"] : []), "-frames:v", String(frames), "-pix_fmt", "yuv420p", "-crf", "18", out);
  return out;
};
const sound = (name: string, src: string) => { const out = join(tmp, name + ".wav"); ff("-f", "lavfi", "-i", src, out); return out; };
const whole = video("whole", 90), cut = video("cut", 60), still = video("still", 90, { lum: "128+60*sin(X/11)*cos(Y/13)" });
const project = async (name: string, ops: any[]) => {
  const dir = join(tmp, name);
  api.create(dir, { width: 320, height: 320, fps: 30 });
  await applyLatest(dir, ops);
  return dir;
};
const main = (src: string, extra: object = {}) => ({ op: "add_clip", track: "main", src, ...extra });
const voice = (src: string) => ({ op: "add_clip", track: "voice", src, at: 0 });
const loops = (r: any) => r.findings.filter((f: any) => f.type.startsWith("loop_")) as any[];
const types = (r: any) => loops(r).map((f) => f.type).sort().join(",");
const asked = (dir: string) => api.review(dir, { loop: true, black: false }) as Promise<any>;

console.log("the finished video's loop point");
{
  const good = await project("good", [main(whole)]);
  const r = await asked(good), p = r.loop_points?.[0];
  check("a picture that pans a whole round has no loop finding, and says what was measured", types(r) === "" && p?.picture && Math.abs(p.picture.difference - p.picture.ordinary) < 1, p);
  check("  with the last and first frames side by side", !!p?.image && existsSync(p.image) && probeValue(p.image, "stream=width,height") === "648,320", p?.image && probeValue(p.image, "stream=width,height"));

  const bad = await project("jump", [main(cut)]);
  const j = await asked(bad), f = loops(j)[0];
  check("a pan cut two thirds of the way round jumps at the join, with confidence, basis and limits",
    types(j) === "loop_picture_jump" && f?.confidence > 0.5 && f.basis.difference > 2 * f.basis.ordinary && !!f.limits && !!f.hint && !j.clean, loops(j));
  const plain = await api.review(bad, { black: false }) as any;
  check("  an ordinary review says nothing about it", types(plain) === "" && !plain.loop_points, plain.findings);
  await applyLatest(bad, [{ op: "set_settings", loop_playback: true }]);
  const meant = await api.review(bad, { black: false }) as any;
  check("  and finds it when the project says it plays on repeat", types(meant) === "loop_picture_jump" && meant.loop_points?.length === 1, meant.findings);

  const held = await project("held", [main(video("held", 91))]);
  check("a last frame that repeats the first holds the picture for a frame", types(await asked(held)) === "loop_picture_repeat");

  const faded = await project("faded", [main(whole, { id: "f1", exit: { type: "fade", duration: 0.5 } })]);
  const b = await asked(faded), black = loops(b)[0];
  check("a fade out at the end shows as black at the join, not as a jump", types(b) === "loop_black" && /last frame/.test(black?.message), loops(b));
  await applyLatest(faded, black?.fix?.ops ?? [{ op: "add_marker", t: 0 }]);
  check("  its fix removes the fade and the join is clean", !!black?.fix && types(await asked(faded)) === "", black?.fix);
}
{
  const tone = (name: string, src: string) => project(name, [main(still), voice(sound(name, src))]);
  const evenDir = await tone("even", "sine=f=220:r=48000:d=3"), even = await asked(evenDir);
  const rendered = join(tmp, "even.mp4"), pcm = join(tmp, "even.f32");
  await api.render(evenDir, { out: rendered, sheet: false });
  ff("-i", rendered, "-map", "0:a", "-ac", "2", "-ar", "48000", "-f", "f32le", pcm);
  const tail = Math.round((statSync(pcm).size / 8 / 48000 - 3) * 10000) / 10;
  check("a tone of whole cycles has no step at the join, and the encoder's tail is measured", types(even) === "" && even.loop_points?.[0]?.sound?.tail_ms === tail, { tail, point: even.loop_points?.[0] });
  const noise = await asked(await tone("noise", "anoisesrc=c=white:r=48000:a=0.3:d=3"));
  check("  noise, whose every sample steps, is not called a click", types(noise) === "", loops(noise));
  const mid = await tone("mid", "sine=f=220.25:r=48000:d=3");
  const c = await asked(mid), click = loops(c)[0];
  check("a tone cut in mid cycle clicks at the join", types(c) === "loop_click" && click?.basis.step > 2 * click?.basis.beside, c.loop_points?.[0]?.sound);
  await applyLatest(mid, click?.fix?.ops ?? [{ op: "add_marker", t: 0 }]);
  check("  its fix fades both ends and the click is gone", !!click?.fix && types(await asked(mid)) === "", loops(await asked(mid)));
  const gap = await asked(await tone("gap", "sine=f=220:r=48000:d=2.5,apad=whole_dur=3"));
  check("half a second of silence before the join is a gap in the sound", types(gap) === "loop_level" && gap.loop_points?.[0]?.sound?.silence_ms >= 400, loops(gap));
  const beats = (d: number) => `sine=f=110:r=48000:d=${d},volume='0.02+0.9*exp(-30*mod(t,0.5))':eval=frame`;
  const music = async (name: string, d: number) => asked(await project(name, [main(still, { duration: Math.min(d, 3) }), ...(d > 3 ? [main(still, { duration: d - 3 })] : []), { op: "add_clip", track: "music", src: sound(name, beats(d)), at: 0 }]));
  check("music that is a whole number of beats long keeps the beat over the join", types(await music("onbeat", 3)) === "");
  const off = await music("offbeat", 3.3);
  check("  music cut off the beat loses it", types(off) === "loop_off_beat", loops(off));
}
console.log("a clip with loop=true");
{
  const over = (name: string, src: string, track: string, seconds = 6) => project(name, [main(still, { duration: 3 }), main(still, { duration: 3 }), { op: "add_clip", track, src, at: 0, duration: seconds, loop: true, id: "l1" }]);
  const good = await api.review(await over("cg", whole, "overlay"), { black: false }) as any;
  check("a looped clip whose source joins its own start is checked and not reported", types(good) === "" && good.checked?.looped_clips === 1 && !good.loop_points, good);
  const bad = await api.review(await over("cb", cut, "overlay"), { black: false }) as any, f = loops(bad)[0];
  check("  one whose source does not is reported where it first starts over, by every review", types(bad) === "loop_picture_jump" && f?.id === "l1" && f.t === 2 && bad.loop_points?.[0]?.id === "l1", loops(bad));
  const av = await api.review(await over("ca", video("toned", 90, { tone: "220.25" }), "overlay"), { black: false }) as any;
  check("  its own sound is checked at the wrap", types(av) === "loop_click" && loops(av)[0]?.t === 3, loops(av));
  const bed = await api.review(await over("cm", sound("bed", "sine=f=220.25:r=48000:d=3"), "music"), { black: false }) as any;
  check("  and a looped music clip's", types(bed) === "loop_click" && loops(bed)[0]?.id === "l1", loops(bed));
  const silent = await over("cv", sound("silentbed", "sine=f=220.25:r=48000:d=3"), "music");
  await applyLatest(silent, [{ op: "update_clip", id: "l1", set: { volume: 0 } }]);
  check("  but not one turned down to nothing: what the render plays is judged", types(await api.review(silent, { black: false })) === "");
  const short = await api.review(await over("cs", cut, "overlay", 1.5), { black: false }) as any;
  check("  one that ends before it starts over has no join", types(short) === "" && short.checked.looped_clips === undefined, short.checked);
  const ramp = await over("cr", cut, "overlay");
  await applyLatest(ramp, [{ op: "set_keyframes", id: "l1", prop: "speed", keyframes: [[0, 1], [3, 2]] }]);
  const r = await api.review(ramp, { black: false }) as any;
  check("  a speed ramp is named as not checked rather than passed", !!r.loop_points?.[0]?.unchecked, r.loop_points);
}
console.log("fixes and clips that never play");
{
  const dir = await project("locked", [main(whole, { id: "f1", exit: { type: "fade", duration: 0.5 } })]);
  await applyLatest(dir, [{ op: "update_track", id: "main", set: { locked: true } }]);
  const black = loops(await asked(dir))[0];
  check("a finding on a locked track is reported without a fix that would be refused", black?.type === "loop_black" && !black.fix, black);
  const tone = await project("lockedtone", [main(still), voice(sound("lockedmid", "sine=f=220.25:r=48000:d=3"))]);
  await applyLatest(tone, [{ op: "update_track", id: "voice", set: { locked: true } }]);
  const click = loops(await asked(tone))[0];
  check("  the click's fades too", click?.type === "loop_click" && !click.fix, click);
}
{
  const over = (name: string, extra: object, o: { seconds?: number; hidden?: boolean; force?: number } = {}) => project(name, [main(still, { duration: 3 }), main(still, { duration: 3 }),
    { op: "add_clip", track: "overlay", src: cut, at: 0, duration: o.seconds ?? 6, loop: true, id: "l1", ...extra },
    ...(o.hidden ? [{ op: "update_track", id: "overlay", set: { hidden: true } }] : []), ...(o.force ? [{ op: "set_settings", duration: o.force }] : [])]);
  const none = async (dir: string) => { const r = await api.review(dir, { black: false }) as any; return types(r) === "" && !r.loop_points; };
  check("a frozen clip with loop=true never starts over", await none(await over("frozen", { freeze: true })));
  check("  nor is the picture of a clip on a hidden track judged", await none(await over("hidden", {}, { hidden: true })));
  check("  nor a wrap past the end of the video", await none(await over("past", {}, { force: 1.5 })));
}
console.log("the encoder's tail");
{
  const { finishedJoin } = await import("../src/loop.ts") as any;
  // a tone cut in mid cycle, then the 8 ms of silence an AAC decoder that keeps the padding adds after the programme
  const sr = 48000, n = 3 * sr, x = new Float32Array(2 * (n + 384));
  for (let i = 0; i < n; i++) x[2 * i] = x[2 * i + 1] = 0.2 * Math.sin((2 * Math.PI * 220.25 * i) / sr);
  const j = finishedJoin?.(x, sr, n);
  check("padding after the programme does not hide the click between its end and its start", j?.step > 2 * j?.beside && j?.step > 0.02, j);
  check("  and is reported with the silence it adds", j?.tail_ms === 8 && j?.silence_ms === 8, j);
}
console.log("CLI and MCP");
{
  const dir = join(tmp, "jump");
  await applyLatest(dir, [{ op: "set_settings", loop_playback: false }]);
  const cli = runCli(["review", "--loop", "--no-black"], { author: undefined, cwd: dir });
  check("review --loop returns the measured join and its picture", cli.status === 0 && cli.json?.loop_points?.[0]?.image?.endsWith(".jpg") && types(cli.json) === "loop_picture_jump", cli.stdout.slice(0, 300) + cli.stderr);
  const client = new Client({ name: "agentcut-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", MCP_TS], env: process.env as Record<string, string> }));
  try {
    const res: any = await client.callTool({ name: "review", arguments: { project: dir, loop: true, black_frames: false } });
    const json = JSON.parse(res.content.find((x: any) => x.type === "text").text);
    check("MCP review loop=true returns the same findings and shows the two frames", res.content.some((x: any) => x.type === "image") && types(json) === "loop_picture_jump", res.content.map((x: any) => x.type));
  } finally { await client.close(); }
}

if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log(failures() ? `\n${failures()} check(s) failed` : "\nall loop checks passed");
process.exit(failures() ? 1 : 0);
