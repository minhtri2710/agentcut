// Easing on keyframes: the curves, and that the mix, the ducking and the edit ops follow them.
// Run: bun tests/easing.ts          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("easing-suite");
process.env.AGENTCUT_HOME = join(tmp, "home"); // set before importing the API
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { buildAudio, voiceSpans } = await import("../src/audio.ts");
const { kfValue, speedIntegral } = await import("../src/anim.ts");

const SR = 48000, FRAME = 256;
/** the mono samples (48 kHz) of a file */
function pcmOf(f: string): Float32Array {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-f", "f32le", "-ar", String(SR), "-"], { maxBuffer: 1 << 28 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
}
const rmsOf = (x: Float32Array, a: number, b: number) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };

const tone = join(tmp, "tone.wav");
ff("-f", "lavfi", "-i", `sine=f=1000:r=${SR}:d=60`, "-ac", "1", tone);

let n = 0;
/** a project with the given ops applied, loudness off */
async function project(ops: any[]) {
  const dir = join(tmp, `p${n++}`);
  api.create(dir, { width: 320, height: 240, fps: 24 });
  await applyLatest(dir, ops);
  return dir;
}
async function mix(dir: string) {
  const p = api.openProject(dir), tl = p.absolutized(p.load()), out = join(dir, `mix${n++}.wav`);
  tl.settings.loudness = null;
  await buildAudio(tl, out);
  return pcmOf(out);
}
const bed = (duration: number) => ({ op: "add_clip", track: "music", src: tone, at: 0, duration });
const volume = (keyframes: any[], id = "aud1") => ({ op: "set_keyframes", id, prop: "volume", keyframes });
const flat = await mix(await project([bed(8)]));
/** the worst distance, over every gain frame of [from, to), between the gain heard and want(t) */
function worstGain(out: Float32Array, want: (t: number) => number, from: number, to: number) {
  let worst = 0, at = 0;
  for (let a = Math.ceil((from * SR) / FRAME) * FRAME; a + FRAME <= to * SR; a += FRAME) {
    const d = Math.abs(rmsOf(out, a, a + FRAME) / rmsOf(flat, a, a + FRAME) - want(a / SR));
    if (d > worst) { worst = d; at = a / SR; }
  }
  return { worst, at };
}
const GAIN_TOL = 0.006; // the 0.005 the pieces are allowed, plus 16-bit rounding
async function follows(label: string, kfs: any[], dur = 4) {
  const out = await mix(await project([bed(dur), volume(kfs)])), r = worstGain(out, (t) => kfValue(kfs, t), 0, dur);
  check(`${label}: the mix follows kfValue in every frame (worst ${r.worst.toFixed(4)} at ${r.at.toFixed(3)}s)`, r.worst < GAIN_TOL, r);
}

console.log("volume easing is heard");
for (const e of ["ease_in", "ease_out", "ease_in_out", "bounce_out", "hold"]) await follows(e, [[0, 0], [3, 1, e]]);
await follows("eased fall with a negative key time", [[-1, 1], [2.5, 0.2, "ease_in"]]);
{
  const x = [[0, 1], [3, 0.1, "hold"]], out = await mix(await project([bed(4), volume(x)]));
  const before = rmsOf(out, Math.floor(2.99 * SR), 3 * SR - FRAME) / rmsOf(flat, Math.floor(2.99 * SR), 3 * SR - FRAME);
  check(`hold keeps its value until the key, then steps (${before.toFixed(3)} just before)`, Math.abs(before - 1) < GAIN_TOL, before);
}

console.log("a cut inside an eased segment");
{
  const kfs = [[0, 0], [4, 1, "ease_in_out"]];
  const split = await mix(await project([bed(4), volume(kfs), { op: "split_clip", id: "aud1", at: 1.7 }]));
  const r = worstGain(split, (t) => kfValue(kfs, t), 0, 4);
  check(`split: both halves play the same curve (worst ${r.worst.toFixed(4)})`, r.worst < GAIN_TOL, r);
  const trimmed = await mix(await project([bed(4), volume(kfs), { op: "trim_clip", id: "aud1", trim_start: 1.5 }, { op: "update_clip", id: "aud1", set: { start: 0 } }]));
  const s = worstGain(trimmed, (t) => kfValue(kfs, t + 1.5), 0, 2.5);
  check(`trim_start: the kept part plays the same curve (worst ${s.worst.toFixed(4)})`, s.worst < GAIN_TOL, s);
  const dir = await project([bed(4), volume(kfs), { op: "make_compound", ids: ["aud1"] }]);
  const p = api.openProject(dir), comp = p.load().tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "compound");
  await applyLatest(dir, [{ op: "trim_clip", id: comp.id, trim_start: 1 }]);
  await applyLatest(dir, [{ op: "update_clip", id: comp.id, set: { start: 0 } }]);
  const c = worstGain(await mix(dir), (t) => kfValue(kfs, t + 1), 0, 3);
  check(`a compound cut inside the segment plays the same curve (worst ${c.worst.toFixed(4)})`, c.worst < GAIN_TOL, c);
}

console.log("many eased keys");
{
  const kfs = Array.from({ length: 200 }, (_, i) => [i * 0.25, i % 2 ? 1 : 0.2, i % 4 < 2 ? "ease_in_out" : "bounce_out"]);
  try {
    const out = await mix(await project([bed(50), volume(kfs)]));
    const long = await mix(await project([bed(50)]));
    let worst = 0;
    for (const t of [0.13, 1.6, 12.4, 25.1, 37.77, 49.6]) { const a = Math.floor((t * SR) / FRAME) * FRAME; worst = Math.max(worst, Math.abs(rmsOf(out, a, a + FRAME) / rmsOf(long, a, a + FRAME) - kfValue(kfs, a / SR))); }
    check(`200 eased keys: the mix succeeds and follows them (worst ${worst.toFixed(4)})`, worst < GAIN_TOL, worst);
  } catch (e: any) { check("200 eased keys: the mix succeeds", false, e.message); }
}

console.log("ducking under a voice with an eased volume");
{
  const dir = await project([{ op: "add_clip", track: "music", src: tone, at: 0, duration: 4 }, { op: "add_clip", track: "voice", src: tone, at: 0, duration: 4 },
    volume([[0, 0], [2, 1, "hold"]], "aud2")]);
  const p = api.openProject(dir), spans = voiceSpans(p.absolutized(p.load()));
  check("a voice held silent is not heard until its key, so nothing ducks under it", spans.length === 1 && Math.abs(spans[0][0] - 2) < 0.01, spans);
  const out = await mix(dir), music = rmsOf(out, SR / 2, SR) / rmsOf(flat, SR / 2, SR);
  check(`the music is at full level while that voice is silent (gain ${music.toFixed(3)})`, Math.abs(music - 1) < 0.01, music);
}

console.log("an overshoot may not leave the volume range");
{
  const dir = await project([bed(4)]);
  const refused = async (kfs: any[]) => { try { await applyLatest(dir, [volume(kfs)]); return ""; } catch (e: any) { return String(e.details?.issues?.[0]?.message); } };
  for (const e of ["back_out", "elastic_out", "spring_out"]) {
    check(`${e} from 1 to 0 would be a negative gain: refused`, /takes the volume to -/.test(await refused([[0, 1], [1, 0, e]])));
    check(`${e} from 0 to 4 would pass 4: refused`, /takes the volume to [4-9]\./.test(await refused([[0, 0], [1, 4, e]])));
    check(`${e} inside the range is accepted`, (await refused([[0, 0.5], [1, 1, e]])) === "");
  }
}

console.log("speed keyframes are eased in the sound too");
{
  const clicks = join(tmp, "clicks.mp4");
  ff("-f", "lavfi", "-i", "color=c=black:s=64x64:r=24:d=8", "-f", "lavfi", "-i", `aevalsrc='if(lt(mod(t,0.5),0.02),0.8*sin(2*PI*1000*t),0)':s=${SR}:d=8`, "-c:v", "libx264", "-c:a", "aac", clicks);
  const kfs = [[0, 0.5], [3, 2, "ease_in"]];
  const out = await mix(await project([{ op: "add_clip", track: "main", src: clicks, duration: 3 }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: kfs }]));
  const heard: number[] = [];
  for (let i = 0, last = -SR; i < out.length; i++) if (Math.abs(out[i]) > 0.2) { if (i - last > SR / 10) heard.push(i / SR); last = i; }
  const off = heard.map((t) => Math.abs(speedIntegral(kfs, t) - Math.round(speedIntegral(kfs, t) * 2) / 2));
  check(`${heard.length} clicks land where the eased ramp puts them (worst ${(Math.max(...off) * 1000).toFixed(0)} ms of source)`, heard.length >= 4 && Math.max(...off) < 0.05, off);
}

removeTmp(tmp);
console.log(failures() ? `\n${failures()} easing checks failed` : "\nall easing checks passed");
process.exit(failures() ? 1 : 0);
