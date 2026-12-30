// Audio processing (denoise, eq, compressor, pan, pitch, normalize; clip + track bus), enhance_voice, subtitle export/embed.
// Measures rendered audio with FFmpeg. Run: bun tests/audio.ts [--keep]          (needs ffmpeg on PATH)
import { ChildProcess, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { ARGS, fakeBin, fakePath, passThrough, realBin } from "./fake-bin.ts";
import { VIDEO_FACTS as VF } from "./video-facts.ts";
import { applyLatest, check, clipOf, failures, ff, isAlive, makeTmp, probeJson, probeValue, removeTmp, settled, sleep, undoLatest, until } from "./harness.ts";
import type { Dict } from "../src/model.ts";

const tmp = makeTmp("audio-suite");
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store - set before importing the API
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
// this suite's rows are about audio, not concurrency: a write reads the project's revision (info) and applies at it
const { buildAudio, kfExpr, measureCache } = await import("../src/audio.ts");
const { hasCodec } = await import("../src/media.ts");
const { run } = await import("../src/proc.ts");
const { denoiseFilters, eqFilters, compressorFilter } = await import("../src/audiofx.ts");
const { noiseFloor } = await import("../src/audio.ts");
const { EditError } = await import("../src/model.ts");

const t0 = performance.now();
/** RMS dB of [a, b) of a file through an optional extra filter (channel: mono mix, or 0/1). */
function rms(f: string, a: number, b: number, ch?: 0 | 1): number {
  const pick = ch === undefined ? "pan=mono|c0=0.5*c0+0.5*c1" : `pan=mono|c0=c${ch}`;
  const r = spawnSync("ffmpeg", ["-v", "info", "-nostdin", "-i", f, "-af", `atrim=start=${a}:end=${b},${pick},astats=measure_overall=RMS_level:measure_perchannel=none`, "-f", "null", "-"], { encoding: "utf8" });
  const m = (r.stderr.match(/RMS level dB: (-?[\d.]+|-inf)/g) ?? []).pop();
  return m ? Number(m.split(": ")[1]) : NaN;
}
function lufs(f: string): number {
  const r = spawnSync("ffmpeg", ["-v", "info", "-nostdin", "-i", f, "-vn", "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" });
  return Number(/I:\s+(-?[\d.]+)\s+LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf("Summary:")))?.[1]);
}
/** the mono samples (48 kHz) of a file */
function pcmOf(f: string): Float32Array {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 28 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
}
/** dominant frequency (Hz) by zero crossings of channel 0 in [a, b) */
function freq(f: string, a: number, b: number): number {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", `atrim=start=${a}:end=${b},pan=mono|c0=c0`, "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 26 });
  const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
  let z = 0;
  for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) z++;
  return z / 2 / (x.length / 48000);
}
/** times of the first sample over 0.2 in each burst (bursts are >= 10 ms long and >= 0.1 s apart in output time) */
function onsets(f: string): number[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=c0", "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 26 });
  const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4), out: number[] = [];
  let last = -1e9;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.2) { if (i - last > 4800) out.push(i / 48000); last = i; }
  return out;
}
async function rejects(f: () => Promise<unknown> | unknown, code: string) {
  try { await f(); return false; } catch (e: any) { return e.code === code; }
}

const m = join(tmp, "media");
mkdirSync(m);
console.log("media ->", tmp);
// "talk": 440 Hz tone 0..2 s over pink noise for 4 s (the noise-only tail measures the noise floor)
ff("-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.03:seed=7:duration=4", "-f", "lavfi", "-i", "sine=f=440:duration=2",
  "-filter_complex", "[1]volume=0.4,apad[s];[0][s]amix=inputs=2:normalize=0:duration=first", "-ac", "2", "-ar", "48000", join(m, "talk.wav"));
ff("-f", "lavfi", "-i", "sine=f=440:duration=4", "-ac", "2", "-ar", "48000", join(m, "tone.wav"));
ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=4", "-i", join(m, "talk.wav"), "-shortest", "-pix_fmt", "yuv420p", join(m, "talk.mp4"));

const P = join(tmp, "proj");
api.create(P, { width: 320, height: 240, fps: 24 });
const apply = async (ops: any[]) => (await applyLatest(P, ops)).results;
const mix = (tag: string, loud: number | null = null) => {
  const p = api.openProject(P), tl = p.absolutized(p.load()), w = join(tmp, `${tag}.wav`);
  tl.settings.loudness = loud; // off: compare raw levels between variants
  return buildAudio(tl, w);
};
const tracks = async () => (await api.info(P, "json")).timeline.tracks;
const clip = (id: string) => clipOf(P, id);

await apply([{ op: "add_clip", track: "voice", src: join(m, "talk.wav"), at: 0, duration: 4 }]); // aud1
const base = await mix("base");
const baseNoise = rms(base, 2.5, 4), baseTone = rms(base, 0.5, 1.5);

console.log("denoise");
await apply([{ op: "update_clip", id: "aud1", set: { denoise: true } }]);
const dn = await mix("denoise");
check(`noise floor drops >= 6 dB (${baseNoise.toFixed(1)} -> ${rms(dn, 2.5, 4).toFixed(1)})`, baseNoise - rms(dn, 2.5, 4) >= 6);
check(`tone kept within 1.5 dB (${baseTone.toFixed(1)} -> ${rms(dn, 0.5, 1.5).toFixed(1)})`, Math.abs(baseTone - rms(dn, 0.5, 1.5)) < 1.5);
await apply([{ op: "update_clip", id: "aud1", set: { denoise: 1 } }]);
check("strength 1 removes more than 0.5", rms(await mix("denoise1"), 2.5, 4) < rms(dn, 2.5, 4) - 2);

/** write a mono float signal as a stereo wav in the media dir */
const wavOf = (name: string, x: Float32Array) => {
  const f = join(m, name);
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", "48000", "-ac", "1", "-i", "-", "-af", "pan=stereo|c0=c0|c1=c0", f], { input: Buffer.from(x.buffer, x.byteOffset, x.byteLength) });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  return f;
};
/** one-clip project (denoise on/off), mixed with the loudness master off; returns the mixed wav */
const project = async (name: string, src: string, dur: number, denoise: boolean) => {
  const proj = join(tmp, name);
  api.create(proj, { width: 320, height: 240, fps: 24 });
  await applyLatest(proj, [{ op: "add_clip", track: "voice", src, at: 0, duration: dur, ...(denoise ? { denoise: true } : {}) }]);
  const p = api.openProject(proj), tl = p.absolutized(p.load());
  tl.settings.loudness = null;
  return buildAudio(tl, join(tmp, `${name}.wav`));
};

console.log("denoise floor: continuous speech has no pauses to measure the noise in");
{
  // synthetic voiced words (buzz with formant-like tilt, jittered f0, aspiration), ~-20 dBFS; optional long fade-out at the end; white noise at noiseDb
  const SR = 48000;
  const synth = (gapMs: number, words: number, noiseDb: number, fadeSec: number) => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    const out: number[] = [];
    const quiet = (n: number) => { for (let i = 0; i < n; i++) out.push(0); };
    quiet(0.3 * SR);
    for (let w = 0; w <= words; w++) {
      const last = w === words, f0 = 120 + ((w * 37) % 40), sus = Math.round((last ? 0.25 : 0.33) * SR), n = last ? sus + Math.round(fadeSec * SR) : Math.round(0.48 * SR);
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR, f = f0 * (1 + 0.04 * Math.sin(2 * Math.PI * 5 * t + w));
        ph += 2 * Math.PI * f / SR;
        let v = 0;
        for (let h = 1; h <= 20; h++) v += Math.sin(h * ph) / h ** 1.2 * (1 + 0.6 * Math.exp(-((h * f - 700) ** 2) / 2e5) + 0.5 * Math.exp(-((h * f - 1800) ** 2) / 4e5));
        const env = i < 0.03 * SR ? i / (0.03 * SR) : i < sus ? 1 : last ? 10 ** (-20 / 20) : 10 ** (-22 * ((i - sus) / (n - sus)) / 20);
        out.push((v * 0.5 + 0.08 * rnd()) * env * 0.3);
      }
      quiet(Math.round(gapMs / 1000 * SR));
    }
    const x = Float32Array.from(out), a = 10 ** (noiseDb / 20) * Math.sqrt(3);
    for (let i = 0; i < x.length; i++) x[i] += a * rnd();
    return x;
  };
  // continuous clip, noise at -70 dBFS: the sentence-final fade (600 ms at -20 dB) must survive the gate and afftdn
  const cont = synth(40, 12, -70, 0.6), contSrc = wavOf("cont.wav", cont), contDur = cont.length / SR;
  const fadeEnd = contDur, fadeA = fadeEnd - 0.15; // last 150 ms of the fade
  const contRaw = await project("cont-raw", contSrc, contDur, false), contDn = await project("cont-dn", contSrc, contDur, true);
  const kept = rms(contDn, fadeA, fadeEnd) - rms(contRaw, fadeA, fadeEnd);
  check(`continuous speech: last 150 ms of a soft ending keeps its level (${kept.toFixed(1)} dB, tolerance 3)`, Math.abs(kept) <= 3, kept);
  const flo = await noiseFloor(contSrc, 0, contDur);
  check(`noiseFloor of a clip with few pauses (300 ms of noise before the first word) stays near the noise, not on the speech (${flo?.toFixed(1)} dBFS, true -70)`, flo !== null && flo < -60, flo);
  // 30 words (16.8 s) with only the 300 ms lead-in as noise-only windows: still found, and the ending still survives
  const long = synth(40, 30, -70, 0.6), longSrc = wavOf("cont-long.wav", long), longDur = long.length / SR;
  const llo = await noiseFloor(longSrc, 0, longDur);
  check(`${longDur.toFixed(1)} s clip, 6 noise-only windows: noiseFloor is within 3 dB of the noise (${llo?.toFixed(1)} dBFS, true -70)`, llo !== null && Math.abs(llo + 70) <= 3, llo);
  const longRaw = await project("long-raw", longSrc, longDur, false), longDn = await project("long-dn", longSrc, longDur, true);
  const lkept = rms(longDn, longDur - 0.15, longDur) - rms(longRaw, longDur - 0.15, longDur);
  check(`${longDur.toFixed(1)} s clip: the soft ending keeps its level (${lkept.toFixed(1)} dB, tolerance 3)`, Math.abs(lkept) <= 3, lkept);
  // a clean recording: real noise at -95 dBFS (between the 16-bit floor and -100), normal pauses, an ending 20 dB down
  const clean = synth(600, 8, -95, 0.6), cleanSrc = wavOf("clean95.wav", clean), cleanDur = clean.length / SR;
  const cflo = await noiseFloor(cleanSrc, 0, cleanDur);
  check(`noise at -95 dBFS with pauses: noiseFloor stays at the noise, not on the speech (${cflo?.toFixed(1)} dBFS, expect <= -88)`, cflo !== null && cflo <= -88, cflo);
  const cleanRaw = await project("clean-raw", cleanSrc, cleanDur, false), cleanDn = await project("clean-dn", cleanSrc, cleanDur, true);
  const fadeEnd2 = cleanDur - 0.6, ckept = rms(cleanDn, fadeEnd2 - 0.15, fadeEnd2) - rms(cleanRaw, fadeEnd2 - 0.15, fadeEnd2); // the last word's 600 ms fade ends 0.6 s (one gap) before the clip end
  check(`noise at -95 dBFS: the ending 20 dB down keeps its level (${ckept.toFixed(1)} dB, tolerance 3)`, Math.abs(ckept) <= 3, ckept);
  // clip with real pauses: the gate still has to take the noise out
  const talk = synth(600, 8, -50, 0.3), talkSrc = wavOf("talk-pauses.wav", talk), talkDur = talk.length / SR;
  const talkRaw = await project("pauses-raw", talkSrc, talkDur, false), talkDn = await project("pauses-dn", talkSrc, talkDur, true);
  const pa = 0.3 + 2 * 0.48 + 0.6 + 0.3, pb = pa + 0.2; // inside the second pause (1.86-2.46 s), past the gate's release
  const reduction = rms(talkRaw, pa, pb) - rms(talkDn, pa, pb);
  check(`pauses: noise in the gaps drops >= 15 dB (${reduction.toFixed(1)})`, reduction >= 15, reduction);
  const tflo = await noiseFloor(talkSrc, 0, talkDur);
  check(`noiseFloor with pauses is the noise level (${tflo?.toFixed(1)} dBFS, true -50)`, tflo !== null && Math.abs(tflo + 50) < 1.5, tflo);
  // the same clip plus 2% and 6% windows of dithered silence (-96 dBFS, the 16-bit floor) appended: those windows are not the noise
  for (const share of [0.02, 0.06]) {
    const win = 2400, k = Math.ceil(share * Math.floor(talk.length / win)), padded = new Float32Array(talk.length + k * win);
    padded.set(talk);
    { let seed = 7; const a = 10 ** (-96 / 20) * Math.sqrt(3); for (let i = talk.length; i < padded.length; i++) padded[i] = a * (((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1); }
    const dithSrc = wavOf(`talk-dither${k}.wav`, padded), dithDur = padded.length / SR;
    const dflo = await noiseFloor(dithSrc, 0, dithDur);
    check(`pauses + ${k} windows of dithered silence: noiseFloor is still the noise (${dflo?.toFixed(1)} dBFS, true -50)`, dflo !== null && Math.abs(dflo + 50) < 1.5, dflo);
    const dithRaw = await project(`dither${k}-raw`, dithSrc, dithDur, false), dithDn = await project(`dither${k}-dn`, dithSrc, dithDur, true);
    const dred = rms(dithRaw, pa, pb) - rms(dithDn, pa, pb);
    check(`pauses + ${k} windows of dithered silence: noise in the gaps still drops >= 15 dB (${dred.toFixed(1)})`, dred >= 15, dred);
  }
  // a clip under 5 s (fewer than 100 windows) with one window that is 90% zero inside a pause
  const shortClip = synth(600, 3, -50, 0.3);
  shortClip.fill(0, 1.2 * SR, 1.2 * SR + 2160);
  const shortSrc = wavOf("short-dropout.wav", shortClip), sflo = await noiseFloor(shortSrc, 0, shortClip.length / SR);
  check(`${(shortClip.length / SR).toFixed(1)} s clip with one mostly-zero window: noiseFloor is still the noise (${sflo?.toFixed(1)} dBFS, true -50)`, sflo !== null && Math.abs(sflo + 50) < 1.5, sflo);
}

console.log("denoise: the clip stays aligned and complete (afftdn delays its output by 25 ms per stage)");
{
  const SR = 48000;
  let seed = 99;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  // 1 s: noise at -60 dBFS, a 1 kHz tone 0.5-0.8 s with a hard start, and a 1 kHz burst in the final 10 ms (inside the gate's release)
  const x = new Float32Array(SR);
  for (let i = 0; i < SR; i++) {
    const tone = (i >= 0.5 * SR && i < 0.8 * SR) || i >= SR - 0.01 * SR;
    x[i] = 10 ** (-60 / 20) * Math.sqrt(3) * rnd() + (tone ? 0.3 * Math.sin(2 * Math.PI * 1000 * i / SR) : 0);
  }
  const src = wavOf("align.wav", x);
  const raw = await project("align-raw", src, 1, false), dnA = await project("align-dn", src, 1, true);
  const onset = (f: string) => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=c0", "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 26 });
    const y = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
    return y.findIndex((v) => Math.abs(v) > 0.05);
  };
  const shift = onset(dnA) - onset(raw);
  check(`tone onset lands where it does without denoise (${shift} samples, tolerance 48 = 1 ms)`, Math.abs(shift) <= 48, shift);
  const tailKept = rms(dnA, 0.99, 1) - rms(raw, 0.99, 1);
  check(`a burst in the final 10 ms survives (${tailKept.toFixed(1)} dB, tolerance 3)`, Math.abs(tailKept) <= 3, tailKept);
  // the delay is a whole number of samples per rate (2*floor(sr/80) per stage): a click must stay within 1 sample at rates other than 48 kHz
  for (const rate of [44100, 22050]) {
    const click = new Float32Array(rate); click[rate >> 1] = 0.8;
    const o = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "f32le", "-ar", String(rate), "-ac", "1", "-i", "-", "-af", denoiseFilters(0.5, -50, rate).join(","), "-f", "f32le", "-"], { input: Buffer.from(click.buffer), maxBuffer: 1 << 26 });
    const y = new Float32Array(o.stdout.buffer.slice(o.stdout.byteOffset, o.stdout.byteOffset + o.stdout.length));
    let at = 0;
    for (let i = 0; i < y.length; i++) if (Math.abs(y[i]) > Math.abs(y[at])) at = i;
    check(`${rate} Hz: a click keeps its position through the denoise chain (${at - (rate >> 1)} samples, tolerance 1)`, y.length === rate && Math.abs(at - (rate >> 1)) <= 1, [y.length, at]);
  }
}

console.log("pan");
await apply([{ op: "update_clip", id: "aud1", set: { denoise: null, pan: -0.8 } }]);
const pl = await mix("pan");
const bal = rms(pl, 0.5, 1.5, 0) - rms(pl, 0.5, 1.5, 1);
check(`pan -0.8: left louder by ~14 dB (${bal.toFixed(1)})`, Math.abs(bal - 20 * Math.log10(1 / 0.2)) < 1);
check("centre channel kept at unity", Math.abs(rms(pl, 0.5, 1.5, 0) - rms(base, 0.5, 1.5, 0)) < 0.2);

console.log("pitch");
await apply([
  { op: "update_clip", id: "aud1", set: { pan: null, muted: true } },
  { op: "update_track", id: "music", set: { duck: null } }, // levels below are absolute: no ducking under the (muted) voice clip
  { op: "add_clip", track: "music", src: join(m, "tone.wav"), at: 0, duration: 3, pitch: 12 }, // aud2
]);
const pt = await mix("pitch");
check(`+12 semitones: 440 -> ~880 Hz (${freq(pt, 0.5, 2.5).toFixed(0)})`, Math.abs(freq(pt, 0.5, 2.5) - 880) < 15);
check("duration unchanged: tone stops at 3 s", rms(pt, 2.5, 2.95) > -40 && !(rms(pt, 3.05, 3.9) > -60));

console.log("normalize + eq + compressor");
await apply([{ op: "update_clip", id: "aud2", set: { pitch: null, volume: 0.1, normalize: -20 } }]);
const nl = lufs(await mix("norm"));
check(`normalize -20 LUFS, then volume 0.1 (-20 dB) -> ~-40 LUFS (${nl.toFixed(1)})`, Math.abs(nl + 40) < 1);
await apply([{ op: "update_clip", id: "aud2", set: { volume: null, normalize: null, eq: [{ type: "high_pass", f: 2000 }] } }]);
const hp = rms(await mix("hp"), 0.5, 2.5);
await apply([{ op: "update_clip", id: "aud2", set: { eq: null } }]);
const plain = rms(await mix("plain"), 0.5, 2.5);
check(`high_pass 2 kHz cuts a 440 Hz tone by > 20 dB (${plain.toFixed(1)} -> ${hp.toFixed(1)})`, hp < plain - 20);
await apply([{ op: "update_clip", id: "aud2", set: { compressor: { type: "voice", makeup: 0, threshold: -30, ratio: 8 } } }]);
check(`compressor lowers a loud tone (${plain.toFixed(1)} -> ${rms(await mix("comp"), 0.5, 2.5).toFixed(1)})`, rms(await mix("comp"), 0.5, 2.5) < plain - 6);

console.log("the whole mix is as long as the timeline, every time (many inputs ended early: a time-based pad sometimes left the mix short)");
{
  const proj = join(tmp, "fulllen");
  api.create(proj, { width: 320, height: 240, fps: 24 });
  const ops: any[] = [];
  for (let i = 0; i < 12; i++) ops.push({ op: "add_clip", track: "main", src: join(m, "talk.mp4"), in: 0.1 * i, duration: 0.3 });
  ops.push({ op: "add_clip", track: "main", type: "color", color: "#202020", duration: 2 });
  for (let i = 0; i < 13; i++) ops.push({ op: "add_clip", track: i % 2 ? "voice" : "music", src: join(m, "tone.wav"), at: i * 0.07, duration: 1.5 });
  await applyLatest(proj, ops);
  const p = api.openProject(proj), tl = p.absolutized(p.load()), want = 12 * 0.3 + 2, lens: number[] = [];
  for (let i = 0; i < 16; i++) {
    const w = await buildAudio(structuredClone(tl), join(tmp, `fulllen${i}.wav`));
    lens.push(Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", w], { encoding: "utf8" }).stdout.trim()));
  }
  check(`sixteen whole mixes of a ${want} s timeline last ${want} s: ${[...new Set(lens)].join(" ")}`, lens.every((d) => Math.abs(d - want) < 0.002));
}

console.log("the mastered mix keeps its last sound: a click 15 ms before the end of the timeline is heard, at its place");
{
  const proj = join(tmp, "endclick");
  api.create(proj, { width: 320, height: 240, fps: 24 });
  ff("-f", "lavfi", "-i", "aevalsrc='0.05*sin(2*PI*200*t)+if(between(t,6.02,6.035),0.5*sin(2*PI*1000*t),0)':d=6.037:s=48000", "-ac", "2", join(m, "endclick.wav"));
  await applyLatest(proj, [{ op: "add_clip", track: "main", type: "color", color: "#202020", duration: 6.037 }, { op: "add_clip", track: "voice", src: join(m, "endclick.wav"), at: 0, duration: 6.037 }]);
  const p = api.openProject(proj), tl = p.absolutized(p.load()); // loudness master on (-14)
  const w = await buildAudio(structuredClone(tl), join(tmp, "endclick-out.wav"));
  const x = pcmOf(w);
  let mx = 0; for (const v of x) mx = Math.max(mx, Math.abs(v));
  let last = -1; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.5 * mx) last = i;
  check(`the mix lasts 6.037 s (${(x.length / 48000).toFixed(3)}) and its loudest sound is the click at 6.02-6.035 s (last loud sample ${(last / 48000).toFixed(3)})`, Math.abs(x.length / 48000 - 6.037) < 0.002 && last / 48000 > 6.02);
}

console.log("keep_sound: edges are exact in the mixed sound (fade 0 leaks nothing outside a kept range)");
{
  const kp = join(tmp, "keepproj");
  api.create(kp, { width: 320, height: 240, fps: 24 });
  ff("-f", "lavfi", "-i", "sine=f=440:d=5", "-ac", "2", join(m, "tone5.wav"));
  const mixOf = async (tag: string) => { const p = api.openProject(kp), tl = p.absolutized(p.load()); tl.settings.loudness = null; return buildAudio(tl, join(tmp, `keep-${tag}.wav`)); };
  await applyLatest(kp, [{ op: "add_clip", track: "voice", src: join(m, "tone5.wav"), at: 0, duration: 5, id: "k1" }]);
  for (const [name, ranges, fade] of [["one range, fade 0", [[2, 3]], 0], ["two ranges, fade 0", [[1, 1.5], [3, 4]], 0], ["range at the clip's start and end, fade 0", [[0, 1], [4, 5]], 0], ["one range, default fade", [[2, 3]], undefined]] as const) {
    await applyLatest(kp, [{ op: "keep_sound", id: "k1", ranges, ...(fade === undefined ? {} : { fade }) }]);
    const w = await mixOf(name.replace(/\W+/g, "-")), kept = ranges as readonly (readonly number[])[], pad = fade === undefined ? 0.06 : 0.012; // fade 0: the gain is evaluated every 256 samples (5.3 ms), so an edge is exact to one such frame
    const inside = kept.every(([a, b]) => rms(w, a + pad, b - pad) > -30), gaps: [number, number][] = []; let at = 0;
    for (const [a, b] of kept) { if (a - at > 2 * pad) gaps.push([at + pad, a - pad]); at = b; }
    if (5 - at > 2 * pad) gaps.push([at + pad, 5 - pad]);
    const outside = gaps.map(([a, b]) => rms(w, a, b)), silent = outside.every((x) => !(x > -60));
    check(`${name}: the kept ranges play, and the sound outside them is silent (inside ${kept.map(([a, b]) => rms(w, a + pad, b - pad).toFixed(1)).join(", ")} dB, outside ${outside.map((x) => x.toFixed(1)).join(", ")} dB)`, inside && silent);
  }
}

console.log("track bus");
await apply([
  { op: "update_clip", id: "aud2", set: { compressor: null } },
  { op: "update_track", id: "music", set: { pan: 1, eq: "low_cut" } },
]);
const tb = await mix("bus");
check(`track pan 1 silences the left channel (L ${rms(tb, 0.5, 2.5, 0)}, R ${rms(tb, 0.5, 2.5, 1).toFixed(1)})`, !(rms(tb, 0.5, 2.5, 0) > -80) && rms(tb, 0.5, 2.5, 1) > -40);
// the pure-tone aud2 has no noise to remove, so measure on a noisy clip (talk.wav, its noise-only tail is 6.5-8 s here)
await apply([{ op: "update_track", id: "music", set: { pan: null, eq: null } }, { op: "add_clip", track: "music", src: join(m, "talk.wav"), at: 4, duration: 4 }]); // aud3
const tailPlain = rms(await mix("trackdn0"), 6.5, 8);
await apply([{ op: "update_track", id: "music", set: { denoise: true } }]);
const tailDn = rms(await mix("trackdn"), 6.5, 8);
check(`track denoise reaches the clip: noise floor drops >= 6 dB (${tailPlain.toFixed(1)} -> ${tailDn.toFixed(1)})`, tailPlain - tailDn >= 6);
await apply([{ op: "remove_clip", id: "aud3" }]);

console.log("loudness after processing");
await apply([
  { op: "update_track", id: "music", set: { denoise: null } },
  { op: "remove_clip", id: "aud2" },
  { op: "update_clip", id: "aud1", set: { muted: null } },
  { op: "enhance_voice", track: "voice" },
]);
const target = await mix("final", -14);
check(`final mix at -14 LUFS (${lufs(target).toFixed(2)})`, Math.abs(lufs(target) + 14) < 0.7);
const again = await mix("final2", -14);
check("deterministic: two mixes are byte-identical", readFileSync(target).equals(readFileSync(again)));

console.log("per-clip measurement cache");
{
  const sources = ["measure-1.wav", "measure-2.wav", "measure-3.wav"].map((name, i) => {
    const path = join(m, name);
    ff("-f", "lavfi", "-i", `anoisesrc=color=pink:amplitude=0.02:seed=${i + 1}:duration=4`, "-f", "lavfi", "-i", `sine=f=${440 + i * 110}:duration=4`,
      "-filter_complex", "[0][1]amix=inputs=2:normalize=0", "-ac", "2", "-ar", "48000", path);
    return path;
  });
  const MP = join(tmp, "measure-cache-project");
  api.create(MP, { width: 320, height: 240, fps: 24 });
  await applyLatest(MP, sources.map((src, i) => ({ op: "add_clip", track: "voice", src, at: i * 4, duration: 4, denoise: true, normalize: true })));
  const p = api.openProject(MP), tl = p.absolutized(p.load());
  tl.settings.loudness = null;
  const first = join(tmp, "measure-cache-first.wav"), second = join(tmp, "measure-cache-second.wav");
  measureCache.clear();
  await buildAudio(tl, first);
  check("first build caches floor and loudness for all 3 clips (6 entries)", measureCache.size === 6, measureCache.size);
  await buildAudio(tl, second);
  check("second build adds no measurements and is byte-identical", measureCache.size === 6 && readFileSync(first).equals(readFileSync(second)), measureCache.size);
  ff("-f", "lavfi", "-i", "anoisesrc=color=brown:amplitude=0.04:seed=9:duration=6", "-ac", "2", "-ar", "48000", sources[0]);
  await buildAudio(tl, join(tmp, "measure-cache-replaced.wav"));
  check("rewriting one source adds exactly its floor and loudness measurements", measureCache.size === 8, measureCache.size);
}

console.log("a speed-ramped video clip plays its sound, time-mapped by the curve its picture follows");
{
  const { speedIntegral } = await import("../src/anim.ts");
  // 20 ms 1 kHz bursts every 0.25 s of source time (phase 0 at each onset), under a test picture
  ff("-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,0.25),0.02),0.9*sin(2*PI*1000*t),0)':s=48000:d=6", "-ac", "2", join(m, "clicks.wav"));
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=6", "-i", join(m, "clicks.wav"), "-shortest", "-pix_fmt", "yuv420p", join(m, "clicks.mp4"));
  const FPS = 30, DUR = 3, kfs = [[0, 1], [1, 0.5], [2, 2]];
  const RP = join(tmp, "ramp-proj");
  api.create(RP, { width: 320, height: 240, fps: FPS });
  await applyLatest(RP, [{ op: "add_clip", track: "main", src: join(m, "clicks.mp4"), at: 0, duration: DUR }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: kfs }]);
  const rmix = (tag: string, edit?: (tl: any) => void) => { const p = api.openProject(RP), tl = p.absolutized(p.load()); tl.settings.loudness = null; edit?.(tl); return buildAudio(tl, join(tmp, `${tag}.wav`)); };
  const ramped = await rmix("ramp");
  // the output time at which the picture shows source time u: the inverse of speedIntegral
  const expected: number[] = [];
  for (let j = 0; 0.25 * j < speedIntegral(kfs, DUR); j++) {
    let lo = 0, hi = DUR;
    for (let q = 0; q < 40; q++) { const mid = (lo + hi) / 2; if (speedIntegral(kfs, mid) < 0.25 * j) lo = mid; else hi = mid; }
    expected.push(hi);
  }
  const got = onsets(ramped), errs = expected.map((e, k) => Math.abs((got[k] ?? Infinity) - e));
  check(`every click lands within one frame of where the picture shows it (${got.length} of ${expected.length}, worst ${(Math.max(...errs) * 1000).toFixed(1)} ms)`, got.length === expected.length && Math.max(...errs) < 1 / FPS, { got: got.map((x) => +x.toFixed(3)), expected: expected.map((x) => +x.toFixed(3)) });
  // reversed: the picture shows source time in + duration - integral, so each burst, played backwards, starts at its end (0.02 s after its source onset)
  const kr = [[0, 1], [1, 0.5], [2, 1]], CIN = 0.5, rev = await rmix("ramp-rev", (tl) => { Object.assign(tl.tracks.find((t: any) => t.id === "main").clips[0], { reverse: true, in: CIN, keyframes: { speed: kr } }); });
  const rexp: number[] = [];
  for (let j = 0; 0.25 * j + 0.02 <= CIN + DUR; j++) {
    const s = 0.25 * j + 0.02;
    if (s < CIN + DUR - speedIntegral(kr, DUR)) continue;
    let lo = 0, hi = DUR;
    for (let q = 0; q < 40; q++) { const mid = (lo + hi) / 2; if (CIN + DUR - speedIntegral(kr, mid) > s) lo = mid; else hi = mid; }
    rexp.push(hi);
  }
  rexp.sort((a, b) => a - b);
  const rgot = onsets(rev), rerrs = rexp.map((e, k) => Math.abs((rgot[k] ?? Infinity) - e));
  check(`reversed: every click lands within one frame of where the picture shows it (${rgot.length} of ${rexp.length}, worst ${(Math.max(...rerrs) * 1000).toFixed(1)} ms)`, rgot.length === rexp.length && Math.max(...rerrs) < 1 / FPS, { got: rgot.map((x) => +x.toFixed(3)), expected: rexp.map((x) => +x.toFixed(3)) });
  const half = await rmix("ramp-half", (tl) => { tl.tracks.find((t: any) => t.id === "main").clips[0].volume = 0.5; });
  const d = rms(half, 0, DUR) - rms(ramped, 0, DUR);
  check(`volume 0.5 on a ramped clip is -6 dB (${d.toFixed(2)})`, Math.abs(d + 6.02) < 0.3, d);
  // a source whose rate differs from the project's: each run is labelled at the project rate, so the clip keeps its speed and its place
  ff("-i", join(m, "clicks.wav"), "-ar", "44100", join(m, "clicks44.wav"));
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=6", "-i", join(m, "clicks44.wav"), "-shortest", "-pix_fmt", "yuv420p", join(m, "clicks44.mp4"));
  const worst = (g: number[], e: number[]) => (g.length === e.length ? Math.max(...e.map((x, k) => Math.abs(g[k] - x))) : Infinity);
  const P44 = join(tmp, "ramp-proj44");
  api.create(P44, { width: 320, height: 240, fps: FPS });
  await applyLatest(P44, [{ op: "add_clip", track: "main", src: join(m, "clicks44.mp4"), at: 0, duration: DUR }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: kfs }]);
  const p44 = api.openProject(P44), tl44 = p44.absolutized(p44.load());
  tl44.settings.loudness = null;
  const w44 = worst(onsets(await buildAudio(tl44, join(tmp, "ramp44.wav"))), expected);
  check(`a 44.1 kHz source in a 48 kHz project: every click within one frame (worst ${(w44 * 1000).toFixed(1)} ms)`, w44 < 1 / FPS, w44);
  const w48 = worst(onsets(await rmix("ramp-rev44", (tl) => { tl.settings.sample_rate = 44100; Object.assign(tl.tracks.find((t: any) => t.id === "main").clips[0], { reverse: true, in: CIN, keyframes: { speed: kr } }); })), rexp);
  check(`reversed, a 48 kHz source in a 44.1 kHz project: every click within one frame (worst ${(w48 * 1000).toFixed(1)} ms)`, w48 < 1 / FPS, w48);
  // a reversed ramped clip inside a compound whose window starts after the clip's head: the picture shows source time in + 5 - integral (held at `in` once the ramp has used the segment up),
  // so the sound covers exactly the source the picture shows over the window: from its entry point down to where the ramp ends (a cut tail included), and nothing below `in`
  const { newTimeline, resolve: res } = await import("../src/model.ts"), ND = 5, k2 = [[0, 2], [ND, 2]];
  const nestedRev = async (tag: string, srcIn: number, head: number, cdur: number) => {
    const t2 = newTimeline(320, 240, FPS);
    t2.assets.v = { path: join(m, "clicks.mp4"), kind: "video", duration: 6, has_audio: true, ...VF } as any;
    t2.tracks.push({ id: "main", kind: "video", clips: [{ id: "RC", type: "compound", start: 0, duration: cdur, in: head, tracks: [{ id: "n", kind: "video", clips: [{ id: "rv", type: "video", asset: "v", start: 0, duration: ND, in: srcIn, reverse: true, keyframes: { speed: k2 } }] }] }] } as any);
    res(t2); t2.settings.loudness = null;
    const exp: number[] = [];
    for (let j = 0; 0.25 * j + 0.02 <= 6; j++) { // each burst, played backwards, starts at its end
      const s = 0.25 * j + 0.02, at = (x: number) => srcIn + ND - speedIntegral(k2, head + x);
      if (s < srcIn || at(0) < s || at(cdur) > s) continue;
      let lo = 0, hi = cdur;
      for (let q = 0; q < 40; q++) { const mid = (lo + hi) / 2; if (at(mid) > s) lo = mid; else hi = mid; }
      exp.push(hi);
    }
    return { got: onsets(await buildAudio(t2, join(tmp, `${tag}.wav`))), exp: exp.sort((a, b) => a - b) };
  };
  for (const [what, srcIn, head, cdur] of [["in-point below the clip's own `in`", 0.5, 2.2, 2.8], ["window past the segment's start", 0, 3, 2], ["tail cut", 0, 0, 2], ["head and tail cut", 0, 1, 2]] as const) {
    const r = await nestedRev(`ramp-nest-${srcIn}-${head}-${cdur}`, srcIn, head, cdur), w = worst(r.got, r.exp);
    check(`reversed in a compound window, ${what}: every click within one frame of the picture (${r.got.length} of ${r.exp.length})`, w < 1 / FPS, r);
  }
  // the graph is read from a file (the OS caps one argument at 128 KiB on linux and the command line at 32767 chars on win32): a curve with hundreds of runs,
  // or hundreds of clips, mixes whole, and the file is gone once the mix is written
  const zigProject = async (name: string, secs: number) => {
    const Z = join(tmp, name);
    api.create(Z, { width: 320, height: 240, fps: FPS });
    await applyLatest(Z, [{ op: "add_clip", track: "main", src: join(m, "clicks.mp4"), at: 0, duration: secs, loop: true }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: Array.from({ length: secs * 2 + 1 }, (_, i) => [i * 0.5, i % 2 ? 4 : 0.2]) }]);
    const pz = api.openProject(Z), tlz = pz.absolutized(pz.load());
    tlz.settings.loudness = null;
    return tlz;
  };
  const copy = join(tmp, "graph-copy.txt"), argvCopy = join(tmp, "graph-argv.json"), gbin = join(tmp, "graphbin");
  // a stand-in ffmpeg that keeps a copy of the graph file it is handed and of its command line, then runs the real one
  fakeBin(gbin, "ffmpeg", `const a = process.argv.slice(2), i = a.findIndex((x) => x === "-/filter_complex" || x === "-filter_complex_script");
if (i >= 0) { (await import("node:fs")).copyFileSync(a[i + 1], ${JSON.stringify(copy)}); (await import("node:fs")).writeFileSync(${JSON.stringify(argvCopy)}, JSON.stringify(a)); }
${passThrough(realBin("ffmpeg"))}`);
  const graphMix = async (tl: any, out: string) => {
    const realPath = process.env.PATH!;
    rmSync(copy, { force: true });
    rmSync(argvCopy, { force: true });
    hasCodec("encoders", "pcm_s16le"); // read once from the real ffmpeg before the stand-in takes PATH
    process.env.PATH = gbin + delimiter + realPath;
    let error: any;
    try { await buildAudio(tl, out); } catch (e) { error = e; } finally { process.env.PATH = realPath; }
    const chars = existsSync(copy) ? readFileSync(copy, "utf8").length : -1, secs = existsSync(out) ? Number(probeValue(out, "format=duration")) : NaN;
    const argv: string[] | null = existsSync(argvCopy) ? JSON.parse(readFileSync(argvCopy, "utf8")) : null;
    return { error: error && { code: error.code, message: String(error.message).slice(0, 200) }, chars, secs, argvChars: argv ? argv.join(" ").length : -1, left: readdirSync(tmp).filter((x) => x.endsWith(".graph.txt")) };
  };
  const big = await graphMix(await zigProject("ramp-zig600", 600), join(tmp, "zig600.wav"));
  check(`a 600 s zigzag ramp mixes whole through a graph file over the old argv bounds (${big.chars} chars), and leaves no graph file behind`,
    !big.error && big.chars > 120000 && Math.abs(big.secs - 600) < 0.01 && !big.left.length, big);
  const plainTl = (await zigProject("many-plain", 1)) as any, onlyClip = plainTl.tracks.find((t: any) => t.id === "main").clips[0];
  delete onlyClip.keyframes;
  plainTl.tracks.find((t: any) => t.id === "main").clips = Array.from({ length: 400 }, (_, i) => ({ ...onlyClip, id: `p${i}`, start: i * 0.01, duration: 0.01 }));
  const plain = await graphMix(plainTl, join(tmp, "many-plain.wav"));
  check(`400 unramped clips (over win32's old 30000-char command bound: ${plain.chars} chars of graph) mix to the timeline's length`,
    !plain.error && plain.chars > 30000 && Math.abs(plain.secs - 4) < 0.01 && !plain.left.length, plain);
  check(`  their command line stays short: inputs are shared across clips, not opened once per clip (${plain.argvChars} chars; win32 caps it at 32767)`, plain.argvChars > 0 && plain.argvChars < 8000, plain.argvChars);
  const muted = await rmix("ramp-muted", (tl) => { tl.tracks.find((t: any) => t.id === "main").clips[0].muted = true; });
  check("muted: a ramped clip is silent", onsets(muted).length === 0, onsets(muted));
}

console.log("a looping clip's sound repeats at the picture's period; a plain audio clip keeps its container's");
{
  // PCM sound (no priming offset) with one 1 kHz burst at its start, under a 2 s picture
  const burst = (name: string, secs: number) => ff("-f", "lavfi", "-i", `aevalsrc='if(lt(t,0.02),0.9*sin(2*PI*1000*t),0)':s=48000:d=${secs}`, "-ac", "2", "-c:a", "pcm_s16le", join(m, name));
  burst("burst4.wav", 4);
  burst("burst07.wav", 0.7);
  burst("burst-odd.wav", 4 + 16 / 48000); // 16 samples past 4 s: the probe's millisecond duration cannot hold them
  for (const n of ["4", "07"]) ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=2", "-i", join(m, `burst${n}.wav`), "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", join(m, `pic2-sound${n}.mov`));
  const loopMix = async (name: string, ops: any[], edit?: (tl: any) => void) => {
    const Q = join(tmp, `loop-${name}`);
    api.create(Q, { width: 320, height: 240, fps: 24 });
    await applyLatest(Q, ops);
    const p = api.openProject(Q), tl = p.absolutized(p.load());
    tl.settings.loudness = null;
    edit?.(tl);
    return onsets(await buildAudio(tl, join(tmp, `loop-${name}.wav`)));
  };
  const near = (got: number[], exp: number[], tol: number) => got.length === exp.length && exp.every((e, k) => Math.abs(got[k] - e) < tol);
  const clipOp = (file: string, track = "main", extra: object = {}) => ({ op: "add_clip", track, src: join(m, file), at: 0, duration: 6, loop: true, ...extra });
  for (const [name, file, what] of [["long", "pic2-sound4.mov", "4 s of sound under a 2 s picture"], ["short", "pic2-sound07.mov", "0.7 s of sound under a 2 s picture"]] as const) {
    const got = await loopMix(name, [clipOp(file)]);
    check(`a looping video clip with ${what}: the sound repeats every 2 s (${got.map((x) => x.toFixed(3))})`, near(got, [0, 2, 4], 0.002), got);
  }
  const detached = await loopMix("detached", [clipOp("pic2-sound4.mov"), { op: "detach_audio", id: "vid1" }]);
  check(`the detached audio of a looping video clip repeats every 2 s (${detached.map((x) => x.toFixed(3))})`, near(detached, [0, 2, 4], 0.002), detached);
  const nested = await loopMix("compound", [clipOp("pic2-sound4.mov"), { op: "detach_audio", id: "vid1" }, { op: "make_compound", ids: ["vid1", "aud1"] }]);
  check(`the detached audio of a looping video clip inside a compound repeats every 2 s (${nested.map((x) => x.toFixed(3))})`, near(nested, [0, 2, 4], 0.002), nested);
  const noLen = await loopMix("no-length", [clipOp("pic2-sound4.mov")], (tl) => { const a = Object.values<any>(tl.assets)[0]; a.duration = 0; delete a.video_duration; });
  check(`a looping video clip whose source has no known length keeps the container's loop (${noLen.map((x) => x.toFixed(3))})`, near(noLen, [0, 4], 0.002), noLen);
  // the picture wraps from source 0 and then takes the in-point: from in 1.5 the burst at source 2 is 0.5 s in, and the next at source 4 (2 s later) is 2.5 s in
  for (const [dur, exp] of [[1, [0.5]], [3, [0.5, 2.5]]] as [number, number[]][]) {
    const got = await loopMix(`in-${dur}`, [clipOp("pic2-sound4.mov", "main", { in: 1.5, duration: dur })]);
    check(`a looping video clip with in 1.5 and ${dur} s: the sound wraps at the picture's period (${got.map((x) => x.toFixed(3))})`, near(got, exp, 0.002), got);
  }
  const plain = await loopMix("plain", [clipOp("burst-odd.wav", "voice")]);
  check(`a looping audio clip repeats at its container's length (${plain.map((x) => x.toFixed(5))})`, plain.length === 2 && Math.abs(plain[1] - plain[0] - (4 + 16 / 48000)) < 0.5 / 48000, plain);
}

console.log("a clip with an in-point > 0 sounds from its own start: the mix keeps the silence before it and its length");
{
  // a 1 kHz burst at the start of every source second; at 2 with in 0.25 the bursts land at 2.75, 3.75, ...
  ff("-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,1),0.02),0.9*sin(2*PI*1000*t),0)':s=48000:d=10", "-ac", "2", "-c:a", "pcm_s16le", join(m, "bursts.wav"));
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=10", "-i", join(m, "bursts.wav"), "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", join(m, "pic-bursts.mov"));
  const len = (f: string) => Number(probeValue(f, "format=duration"));
  const after = async (name: string, ops: any[]) => {
    const Q = join(tmp, `in-${name}`);
    api.create(Q, { width: 320, height: 240, fps: 24 });
    await applyLatest(Q, [{ op: "add_clip", track: "main", type: "color", color: "black", duration: 6 }, ...ops]);
    const p = api.openProject(Q), tl = p.absolutized(p.load());
    tl.settings.loudness = null;
    return buildAudio(tl, join(tmp, `in-${name}.wav`));
  };
  const at2 = (track: string, src: string, extra: object = {}) => ({ op: "add_clip", track, src: join(m, src), at: 2, in: 0.25, duration: 4, ...extra });
  const every = [2.75, 3.75, 4.75, 5.75];
  for (const [name, ops, exp] of [
    ["an audio clip", [at2("music", "bursts.wav")], every],
    ["a looping video clip whose sound wraps at its 2 s picture", [at2("overlay", "pic2-sound4.mov", { loop: true })], [3.75, 5.75]], // one burst at source 0: heard at each wrap
    ["a speed-ramped video clip", [at2("overlay", "pic-bursts.mov", { duration: 3, keyframes: { speed: [[0, 1], [3, 1]] } })], every.slice(0, 3)],
    ["an audio clip on a track with bus processing", [at2("music", "bursts.wav"), { op: "update_track", id: "music", set: { eq: "voice_clarity" } }], every],
  ] as [string, any[], number[]][]) {
    const w = await after(name.replace(/\W+/g, "-"), ops), got = onsets(w);
    check(`${name} at 2 s with in 0.25: the mix is 6 s and the bursts are at ${exp} (${got.map((x) => x.toFixed(3))}, ${len(w)} s)`,
      Math.abs(len(w) - 6) < 1e-3 && got.length === exp.length && exp.every((e, k) => Math.abs(got[k] - e) < 0.002), { got, len: len(w) });
  }
  ff("-f", "lavfi", "-i", "aevalsrc=0.5|0.5:s=48000:d=1", "-c:a", "pcm_s16le", join(m, "dc.wav"));
  const first = Math.round(onsets(await after("sample", [{ op: "add_clip", track: "music", src: join(m, "dc.wav"), at: 1001 / 48000, duration: 0.5 }]))[0] * 48000);
  check(`a clip that starts between two milliseconds sounds from its own sample (${first}, want 1001)`, first === 1001, first);
  const Q = join(tmp, "in-check");
  api.create(Q, { width: 320, height: 240, fps: 24 });
  await applyLatest(Q, [{ op: "add_clip", track: "main", type: "color", color: "black", duration: 6 }, { op: "add_clip", track: "music", id: "late", src: join(m, "tone.wav"), at: 3, in: 0.5, duration: 3 }]);
  const fs = ((await api.audioCheck(Q, { out: join(tmp, "in-check.png") })) as any).findings;
  check("audio_check: the silence before a clip with in > 0 is found, and so is its abrupt end",
    fs.some((f: any) => f.type === "silence" && f.start === 0 && Math.abs(f.end - 3) < 0.05) && fs.some((f: any) => f.type === "cut_off" && f.id === "late" && f.t === 6), fs);
}

console.log("audio_check: sound that cancels when summed to mono");
{
  const stereo = (name: string, pan: string, d = 3, seed = 1) => { const f = join(m, name); ff("-f", "lavfi", "-i", `anoisesrc=color=pink:a=0.3:seed=${seed}:r=48000:d=${d}`, "-af", pan, "-c:a", "pcm_s16le", f); return f; };
  const inv = stereo("inverted.wav", "pan=stereo|c0=c0|c1=-1*c0"), half = stereo("half-inverted.wav", "pan=stereo|c0=c0|c1=-0.5*c0");
  const wide = join(m, "wide.wav");
  ff("-f", "lavfi", "-i", "anoisesrc=color=pink:a=0.3:seed=2:r=48000:d=3", "-f", "lavfi", "-i", "anoisesrc=color=pink:a=0.3:seed=3:r=48000:d=3", "-filter_complex", "amerge=inputs=2", "-c:a", "pcm_s16le", wide);
  const found = async (project: string | undefined, o: Record<string, unknown> = {}) => ((await api.audioCheck(project, { out: join(tmp, "mono-check.png"), ...o })) as any).findings.filter((f: any) => f.type === "mono_loss");
  const source = (f: string) => found(undefined, { source: f });
  const whole = (fs: any[], d = 3) => fs.length === 1 && fs[0].start === 0 && Math.abs(fs[0].end - d) < 0.05 && fs[0].track === undefined && /pan=-1/.test(fs[0].hint);
  const fi = await source(inv), fh = await source(half);
  check("an inverted channel is reported for a source file with its time and the dB lost", whole(fi) && fi[0].loss_db >= 60, fi);
  check("a partly inverted channel (-0.5) loses 10 dB and is reported", whole(fh) && Math.abs(fh[0].loss_db - 10) < 0.3, fh);
  const quiet: [string, string][] = [["identical channels", stereo("same.wav", "pan=stereo|c0=c0|c1=c0")], ["unrelated channels (wide stereo)", wide],
    ["a hard-panned sound", stereo("hard.wav", "pan=stereo|c0=c0|c1=0*c0")], ["a mono file", stereo("mono1.wav", "anull")], ["silence", stereo("hush.wav", "pan=stereo|c0=0*c0|c1=0*c0")],
    ["a 0.2 s anti-phase blip", stereo("blip.wav", "pan=stereo|c0=c0|c1='if(between(t,1,1.2),-1,1)*c0'".replace(/pan=.*/, "aeval=val(0)|val(0)*if(between(t\\,1\\,1.2)\\,-1\\,1):c=stereo"))],
    ["a surround file (not measured)", stereo("surround.wav", "pan=5.1|FL=c0|FR=-1*c0|FC=0*c0|LFE=0*c0|BL=0*c0|BR=0*c0")]];
  for (const [label, f] of quiet) { const got = await source(f); check(`no mono_loss for ${label}`, got.length === 0, got); }
  const project = async (name: string, ops: any[]) => {
    const P = join(tmp, `mono-${name}`);
    api.create(P, { width: 320, height: 240, fps: 24 });
    // no ducking: the two sounds keep their levels against each other
    await applyLatest(P, [{ op: "update_track", id: "music", set: { duck: 0 } }, { op: "add_clip", track: "main", type: "color", color: "black", duration: 4 }, ...ops]);
    return P;
  };
  const V = await project("voice", [{ op: "add_clip", track: "music", src: wide, at: 0, duration: 3 }, { op: "add_clip", track: "voice", src: inv, at: 1, duration: 2 }]);
  const fv = await found(V);
  check("an inverted voice under a wide bed is reported on its track, though the whole mix loses less",
    fv.length === 1 && fv[0].track === "voice" && Math.abs(fv[0].start - 1) < 0.05 && Math.abs(fv[0].end - 3) < 0.05 && fv[0].loss_db >= 20 && /update_track voice/.test(fv[0].hint), fv);
  await applyLatest(V, [{ op: "update_track", id: "voice", set: { pan: -1 } }]);
  const fixed = await found(V);
  check("the fix the hint names (pan=-1) removes the finding", fixed.length === 0, fixed);
  // each track is one-sided (3 dB), together they are each other's inverse
  const X = await project("across", [{ op: "add_clip", track: "music", src: join(m, "hard.wav"), at: 0, duration: 3 },
    { op: "add_clip", track: "voice", src: stereo("right-neg.wav", "pan=stereo|c0=0*c0|c1=-1*c0"), at: 0, duration: 3 }]);
  const fx = await found(X);
  check("two tracks that cancel each other are reported on the mix, with no single track named", whole(fx) && fx[0].loss_db >= 20, fx);
}

console.log("audio_check on a 45-minute project, with a Node-sized stack (bun's own is larger and hid a spread over 135000 windows)");
{
  const L = join(tmp, "long-check"), long = join(m, "long45.wav");
  ff("-f", "lavfi", "-i", "sine=f=440:r=8000:d=2700", "-c:a", "pcm_s16le", long);
  api.create(L, { width: 64, height: 64, fps: 10 });
  await applyLatest(L, [{ op: "add_clip", track: "music", src: long, at: 0, duration: 2700 }]);
  const js = `const api = await import(${JSON.stringify(join(import.meta.dir, "author-api.ts"))});
try { const r = await api.audioCheck(${JSON.stringify(L)}, { out: ${JSON.stringify(join(tmp, "long-check.png"))} }); console.log(JSON.stringify({ lanes: r.lanes })); }
catch (e) { console.log(JSON.stringify({ error: String(e) })); }`;
  const r = spawnSync(process.execPath, ["--no-install", "-e", js], { encoding: "utf8", env: { ...process.env, BUN_JSC_maxPerThreadStackUsage: "1000000" } });
  let out: any; try { out = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? ""); } catch { out = { stdout: r.stdout.slice(-300), stderr: r.stderr.slice(-300) }; }
  check("audio_check reports a 45-minute music lane and the mix with no RangeError", out?.lanes?.length === 2 && out.lanes.every((l: any) => Number.isFinite(l.peak_dbfs)), out);
}

console.log("the mix leaves the event loop free and an abort stops its ffmpeg");
{
  let ticks = 0;
  const iv = setInterval(() => ticks++, 10); // a blocking mix fires none: the 5 ffmpeg runs of this mix take well over 50 ms
  await mix("loop", -14);
  clearInterval(iv);
  check(`timers fire while the mix runs (${ticks} ticks)`, ticks >= 5, ticks);
  {
    // a stand-in ffmpeg records its pid and then waits: the abort must end that very process
    const bin = join(tmp, "fakebin"), pidFile = join(tmp, "fake.pid"), Q = join(tmp, "abort-proj");
    const realFfmpeg = realBin("ffmpeg");
    // waits 60 s, after writing its pid, when its arguments joined by spaces contain `key`
    const stall = (key: string) => `if (process.argv.slice(2).join(" ").includes(${JSON.stringify(key)})) { (await import("node:fs")).writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise((r) => setTimeout(r, 60000)); process.exit(0); }\n`;
    // the stand-in waits only when an argument contains `key` (any call when key is empty); every other call runs the real ffmpeg
    const standIn = (key: string) => fakeBin(bin, "ffmpeg", `if (process.argv[2] === "-version") process.exit(0);\n${stall(key)}${passThrough(realFfmpeg)}`);
    api.create(Q, { width: 320, height: 240, fps: 24 });
    await applyLatest(Q, [{ op: "add_clip", track: "voice", src: join(m, "tone.wav"), at: 0, duration: 2 }]);
    hasCodec("encoders", "pcm_s16le"); // the encoder list is read once per process: read it from the real ffmpeg before the stand-in takes PATH
    const pq = api.openProject(Q), realPath = process.env.PATH!;
    // the stand-in sleeps 60 s, so a rejection within 5 s of the abort shows the abort stopped it rather than the child ending on its own
    // `tool`: the stand-in is that tool's own binary (it waits when an argument contains `key`, else exits `other`), and ffmpeg runs for real around it
    const stallTool = (tool: string, key: string, other: number) => fakeBin(bin, tool, `${stall(key)}process.exit(${other});`);
    // `ends`: the call is not rejected by the abort but ends with a result that satisfies it (the step is past the point where a cancel takes effect)
    const abortRun = async (name: string, key: string, start: (signal: AbortSignal) => Promise<unknown>, tool?: { name: string; other?: number }, ends?: (r: any) => unknown) => {
      const ac = new AbortController();
      if (tool) {
        await settled(() => rmSync(fakePath(join(bin, "ffmpeg")), { force: true })); stallTool(tool.name, key, tool.other ?? 0);
        // a presented platform's lookup wants the name without .exe: on Windows an empty file of that name answers it, the start finds <name>.exe
        if (process.platform === "win32") writeFileSync(join(bin, tool.name), "");
      } else standIn(key);
      let err: any, res: any, pid = 0, aliveBefore = false, took = -1;
      rmSync(pidFile, { force: true });
      process.env.PATH = bin + delimiter + realPath;
      try {
        const done = start(ac.signal).then((r) => { res = r; }, (e) => { err = e; });
        for (let i = 0; i < 200 && !pid; i++) { await sleep(25); if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8")) || 0; }
        aliveBefore = pid > 0 && isAlive(pid);
        const t0 = Date.now();
        ac.abort();
        await done;
        took = Date.now() - t0;
      } finally { process.env.PATH = realPath; }
      const aliveAfter = pid > 0 && isAlive(pid);
      const outcome = ends ? !err && !!ends(res) : err?.name === "AbortError";
      check(`abort during ${name}: the call ${ends ? "ends done with the step skipped" : "rejects with the abort"} within 5 s and the child it started is gone`, pid > 0 && aliveBefore && outcome && took >= 0 && took < 5000 && !aliveAfter, { pid, aliveBefore, aliveAfter, took, err: err?.message, res });
    };
    await abortRun("the mix", "", (signal) => buildAudio(pq.absolutized(pq.load()), join(tmp, "abort.wav"), 0, undefined, signal));
    await abortRun("an audio render", "", (signal) => api.render(Q, { out: join(tmp, "abort-render.wav"), signal }));
    // the render tail: the stand-in waits only at the step under test, so the render reaches it with the real frames and segments
    const R = join(tmp, "abort-video");
    api.create(R, { width: 320, height: 240, fps: 24 });
    await applyLatest(R, [{ op: "add_clip", track: "main", src: join(m, "talk.mp4"), duration: 1 }]);
    await abortRun("the segment concat", "concat", (signal) => api.render(R, { out: join(tmp, "abort-concat.mp4"), workers: 2, sheet: false, signal }));
    await abortRun("the gif conversion", "palettegen", (signal) => api.render(R, { out: join(tmp, "abort.gif"), workers: 1, sheet: false, signal }));
    const { embedSubtitles } = await import("../src/subtitles.ts"), { loudness } = await import("../src/analyze.ts");
    const subbed = join(tmp, "abort-sub.mp4");
    await abortRun("the subtitle mux", "-c:s", async (signal) => { copyFileSync(join(m, "talk.mp4"), subbed); await embedSubtitles(subbed, [{ start: 0, end: 1, text: "x", clip: "c" }], undefined, signal); });
    await abortRun("a loudness measurement", "ebur128", (signal) => loudness(join(m, "talk.mp4"), signal));
    // the same steps reached through api.render, which hands o.signal to each
    await abortRun("the audio-render encode", "-map 0:a", (signal) => api.render(Q, { out: join(tmp, "abort-encode.wav"), signal }));
    await abortRun("the multi-worker mix", "pcm_f32le", (signal) => api.render(R, { out: join(tmp, "abort-mix.mp4"), workers: 2, sheet: false, signal }));
    await abortRun("the single-worker mix", "pcm_f32le", (signal) => api.render(R, { out: join(tmp, "abort-mix1.mp4"), workers: 1, sheet: false, signal }));
    const S = join(tmp, "abort-subs");
    api.create(S, { width: 320, height: 240, fps: 24 });
    await applyLatest(S, [{ op: "add_clip", track: "main", src: join(m, "talk.mp4"), duration: 1 }, { op: "add_captions", words: [{ text: "Hello", start: 0.1, end: 0.5 }], preset: "clean", at: 0 }]);
    await abortRun("the render subtitle mux", "-c:s", (signal) => api.render(S, { out: join(tmp, "abort-render-sub.mp4"), workers: 1, sheet: false, subtitles: true, signal }));
    // the video was committed before the mux: it stays, without a subtitle stream, and the mux's own part file and sidecar are gone
    const subOut = join(tmp, "abort-render-sub.mp4");
    const kinds = existsSync(subOut) ? probeValue(subOut, "stream=codec_type").split(/\r?\n/).filter(Boolean) : [];
    const beside = readdirSync(tmp).filter((f) => f.startsWith("abort-render-sub"));
    check("  and the output stays without a subtitle stream, with no part file or sidecar beside it", kinds.includes("video") && !kinds.includes("subtitle") && beside.join() === "abort-render-sub.mp4", { kinds, beside });
    // the output is written before the render's loudness measurement and contact sheet: an abort there stops the measurement's child, skips it with a mark, and the render is done
    await abortRun("the render-tail loudness", "ebur128", (signal) => api.render(R, { out: join(tmp, "abort-tail.mp4"), workers: 1, signal }), undefined,
      (r) => r.output === join(tmp, "abort-tail.mp4") && !r.loudness && /skipped/.test(r.loudness_error ?? "") && statSync(r.output).size > 0);
    // audio_check, scenes and scopes: the signal reaches each of their ffmpeg steps
    const src = join(m, "tone.wav");
    await abortRun("audio_check decoding a source", "pcm_s16le", (signal) => api.audioCheck(undefined, { source: src, out: join(tmp, "abort-check.png"), signal }));
    await abortRun("audio_check's loudness", "ebur128", (signal) => api.audioCheck(undefined, { source: src, out: join(tmp, "abort-check.png"), signal }));
    await abortRun("audio_check's spectrogram", "showspectrumpic", (signal) => api.audioCheck(undefined, { source: src, spectrogram: true, out: join(tmp, "abort-check.png"), signal }));
    await abortRun("audio_check's project mix", "", (signal) => api.audioCheck(Q, { out: join(tmp, "abort-check.png"), signal }));
    // the stems run with loudness null and the final mix does not, so this key reaches only the final mix's normalisation
    await abortRun("audio_check's final mix normalisation", "loudnorm", (signal) => api.audioCheck(Q, { out: join(tmp, "abort-check.png"), signal }));
    await abortRun("a scene scan", "scene", (signal) => api.analyze.scenes(join(m, "talk.mp4"), 0.3, signal));
    await abortRun("the scopes", "signalstats", (signal) => api.scopes(R, 0.2, { out: join(tmp, "abort-scopes.jpg"), signal }));
    // silence, transcribe and tts: the signal reaches the ffmpeg step each starts (a stand-in speech engine writes the tone, so tts reaches its convert step)
    await abortRun("a silence scan", "silencedetect", (signal) => api.analyze.silence(src, -35, 0.4, signal));
    // beats: f32le is the argument only its decode carries
    const BM = join(tmp, "abort-music");
    api.create(BM, { width: 320, height: 240, fps: 24 });
    await applyLatest(BM, [{ op: "add_clip", track: "music", src, duration: 2 }]);
    await abortRun("a beat analysis", "-f f32le", (signal) => api.analyze.beats(src, signal));
    await abortRun("review's music beats", "-f f32le", (signal) => api.review(BM, { beats: "music", signal }));
    await abortRun("snap_to_beats reading an audio file", "-f f32le", (signal) => applyLatest(BM, [{ op: "snap_to_beats", track: "main", beats: src }], { signal }));
    fakeBin(bin, "whisper-cli", "process.exit(0);"); // found on PATH and never started: the extraction stops first
    await abortRun("a transcription's audio extraction", "-ar 16000", (signal) => api.analyze.transcribe(src, "vi", src, undefined, undefined, signal));
    // this platform's speech engine: say and espeak-ng take the output after -o / -w, the PowerShell (SAPI) script reads it from AGENTCUT_SAPI_OUT
    const [engine, outFlag] = process.platform === "darwin" ? ["say", "-o"] : process.platform === "win32" ? ["powershell", ""] : ["espeak-ng", "-w"];
    fakeBin(bin, engine, `const a = process.argv.slice(2), i = a.indexOf(${JSON.stringify(outFlag)}), out = process.env.AGENTCUT_SAPI_OUT || (i >= 0 ? a[i + 1] : "");
if (out) (await import("node:fs")).copyFileSync(${JSON.stringify(src)}, out);`);
    await abortRun("the speech conversion", "p0.wav", (signal) => api.analyze.tts("Hello there.", join(tmp, "abort-tts.wav"), undefined, undefined, Q, signal));
    await abortRun("the speech join", "parts.txt", (signal) => api.analyze.tts("Hello there.", join(tmp, "abort-join.wav"), undefined, undefined, Q, signal));
    // each speech tool: the stand-in is the tool and the key an argument only that call has. An engine's branch is chosen by process.platform, so a row presents the platform whose engine it stops
    const asPlatform = async (platform: string, f: () => Promise<unknown>) => {
      const was = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: platform });
      try { return await f(); } finally { Object.defineProperty(process, "platform", was); }
    };
    const withEnv = async (vars: Record<string, string | undefined>, f: () => Promise<unknown>) => {
      const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
      const set = (v: Record<string, string | undefined>) => { for (const [k, x] of Object.entries(v)) if (x === undefined) delete process.env[k]; else process.env[k] = x; };
      set(vars);
      try { return await f(); } finally { set(was); }
    };
    const speak = (voice?: string) => (signal: AbortSignal) => api.analyze.tts("Hello there.", join(tmp, "abort-tool.wav"), voice, undefined, Q, signal);
    await abortRun("say", " -f ", (signal) => asPlatform("darwin", () => speak()(signal)), { name: "say" });
    await abortRun("espeak-ng", "-w ",(signal) => asPlatform("linux", () => speak()(signal)), { name: "espeak-ng" });
    await abortRun("espeak-ng's voice listing", "--voices", (signal) => asPlatform("linux", () => speak("vi")(signal)), { name: "espeak-ng", other: 1 });
    await abortRun("powershell", "-NoProfile", (signal) => asPlatform("win32", () => speak()(signal)), { name: "powershell" });
    await abortRun("piper", "--output_file", (signal) => withEnv({ AGENTCUT_PIPER_MODEL: src }, () => speak("piper")(signal)), { name: "piper" });
    { // HTTP TTS abort: a hanging loopback server; aborting the signal rejects with the abort reason promptly
      const { createServer } = await import("node:http");
      const hang = createServer((_req, _res) => { /* never answers */ });
      await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
      const port = (hang.address() as any).port, ctl = new AbortController(), reason = new EditError("stopped", "aborted");
      const t1 = Date.now();
      setTimeout(() => ctl.abort(reason), 150);
      let err: any;
      try { await withEnv({ AGENTCUT_TTS_URL: `http://127.0.0.1:${port}/v1` }, () => speak("openai:alloy")(ctl.signal)); }
      catch (e) { err = e; }
      finally { hang.closeAllConnections?.(); hang.close(); }
      check("aborting HTTP TTS stops the request and rejects with the abort reason", err === reason && Date.now() - t1 < 3000, { err, ms: Date.now() - t1 });
    }
    await abortRun("whisper-cli", "-oj", (signal) => api.analyze.transcribe(src, "vi", src, undefined, undefined, signal), { name: "whisper-cli" });
    await abortRun("whisper", "--word_timestamps", (signal) => withEnv({ AGENTCUT_WHISPER_MODEL: undefined }, () => api.analyze.transcribe(src, "vi", undefined, undefined, undefined, signal)), { name: "whisper" });
    // output past the cap stops a child that ignores SIGTERM: the call settles with status null and the child is gone
    {
      let pid = 0, res: any, took = -1;
      rmSync(pidFile, { force: true });
      const t1 = Date.now();
      const settled = await Promise.race([
        run(fakeBin(bin, "spew", `${ARGS}process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const line = Buffer.alloc(65536, "y\\n"), more = () => process.stdout.write(line, more); more();`), [], { maxBuffer: 4096 }).then((r) => { res = r; took = Date.now() - t1; return true; }),
        new Promise((r) => setTimeout(() => r(false), 5000)),
      ]);
      if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8")) || 0;
      const alive = pid > 0 && isAlive(pid);
      if (alive) process.kill(pid, "SIGKILL"); // a child that outlived the bound is the failure; do not leave it running
      check("output past the cap: a child that ignores SIGTERM is killed and the call settles with status null within 5 s", pid > 0 && settled === true && res?.status === null && !alive && took < 5000, { pid, settled, status: res?.status, alive, took });
    }
  }
}

console.log("beats: the DSP hands the event loop back and stops on an abort");
{
  // 7 s mono 16-bit clip at 22.05 kHz (the decode's own rate, so ffmpeg does not resample it): a 100 bpm click and a seeded noise bed; 301 frames, so three batches
  const sr = 22050, n = sr * 7, pcm = Buffer.alloc(44 + 2 * n);
  pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + 2 * n, 4); pcm.write("WAVEfmt ", 8); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(sr, 24); pcm.writeUInt32LE(2 * sr, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(2 * n, 40);
  let seed = 12345;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const click = Math.sin((2 * Math.PI * 1000 * i) / sr) * Math.exp(-60 * ((i / sr) % 0.6));
    pcm.writeInt16LE(Math.round(8000 * click + 800 * (seed / 2 ** 32 - 0.5)), 44 + 2 * i);
  }
  const clip = join(tmp, "beats-clip.wav");
  writeFileSync(clip, pcm);
  const { beats } = await import("../src/analyze.ts");
  // the clicks start every 0.6 s, so these are their attacks; the batches change none of it
  const EXPECT = { source: "clip", tempo_bpm: 100, beat_interval: 0.6, count: 12, beats: [0, 0.6, 1.2, 1.8, 2.4, 3, 3.6, 4.2, 4.8, 5.4, 6, 6.6], bars: [1.2, 3.6, 6], duration: 7 };
  const got = { ...(await beats(clip)), source: "clip" };
  check("beats of the 7 s clip equal the stored result", JSON.stringify(got) === JSON.stringify(EXPECT), got);
  // the DSP is the only code that yields to setImmediate: abort at its first yield and count the yields up to the rejection
  const realImmediate = globalThis.setImmediate;
  let yields = 0, err: any;
  const ac = new AbortController();
  (globalThis as any).setImmediate = (fn: () => void, ...a: unknown[]) => { if (++yields === 1) ac.abort(); return realImmediate(fn, ...a); };
  const t1 = Date.now();
  try { await beats(clip, ac.signal); } catch (e) { err = e; } finally { globalThis.setImmediate = realImmediate; }
  check(`an abort at the DSP's first yield rejects with the abort within 2 s, before the next yield (${yields} yield, ${Date.now() - t1} ms)`, err?.name === "AbortError" && yields === 1 && Date.now() - t1 < 2000, { name: err?.name, yields });
}

console.log("beats: each time is where the sound is heard to attack");
{
  // a sound's attack is where its level is half way up its rise: at its onset when it starts at full level, half way up a linear attack
  type Voice = (d: number) => number;
  const wave = (hz: number, d: number) => Math.sin(2 * Math.PI * hz * d);
  let seed = 99;
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  const click: Voice = (d) => 0.8 * wave(1500, d) * Math.exp(-d / 0.006);
  const kick: Voice = (d) => 0.8 * Math.sin(2 * Math.PI * (55 * d + 2 * (1 - Math.exp(-d / 0.02)))) * Math.exp(-d / 0.09);
  const stab: Voice = (d) => (d < 0.03 ? d / 0.03 : Math.exp(-(d - 0.03) / 0.12)) * 0.2 * (wave(261.6, d) + wave(329.6, d) + wave(392, d));
  const snare: Voice = (d) => (0.5 * noise() + 0.3 * wave(190, d)) * Math.exp(-d / 0.05);
  const hat: Voice = (d) => 0.12 * noise() * Math.exp(-d / 0.012);
  const pad = (t: number) => 0.1 * (wave(220, t) + wave(277, t) + wave(330, t));
  /** 12 s: `hits(k)` are beat k's sounds with their offsets in beats; a beat in `silent` has none */
  const measure = async (name: string, bpm: number, start: number, sr: number, half: number, hits: (k: number) => [number, Voice][], bed: (t: number) => number = () => 0, silent: number[] = []) => {
    const T = 60 / bpm, x = Float64Array.from({ length: sr * 12 }, (_, i) => bed(i / sr)), truth: number[] = [];
    for (let k = 0; start + k * T < 11.7; k++) {
      truth.push(start + k * T + half);
      if (silent.includes(k)) continue;
      for (const [off, v] of hits(k)) { const t0 = start + (k + off) * T; for (let i = Math.ceil(t0 * sr); i < Math.min(x.length, t0 * sr + 2 * sr); i++) x[i] += v(i / sr - t0); }
    }
    const b = Buffer.alloc(44 + 2 * x.length);
    b.write("RIFF", 0); b.writeUInt32LE(36 + 2 * x.length, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(sr, 24); b.writeUInt32LE(2 * sr, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(2 * x.length, 40);
    for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + 2 * i);
    const path = join(tmp, `beat-times-${name}.wav`);
    writeFileSync(path, b);
    const got = (await api.analyze.beats(path)).beats;
    const err = got.map((t: number) => (t - truth.reduce((a, c) => (Math.abs(c - t) < Math.abs(a - t) ? c : a))) * 1000);
    const median = [...err].sort((p, q) => p - q)[err.length >> 1], worst = Math.max(...err.map(Math.abs));
    check(`${name} at ${bpm} bpm from ${start} s, ${sr} Hz: every beat within 12 ms of its attack, the median within 5`,
      got.length >= truth.length - 3 && Math.abs(median) <= 5 && worst <= 12, { count: got.length, of: truth.length, median, worst, got: got.slice(0, 6) });
  };
  await measure("clicks", 90, 0.5, 48000, 0, () => [[0, click]]);
  await measure("kicks", 128, 0.137, 44100, 0, () => [[0, kick]]);
  await measure("soft chord stabs", 120, 1.013, 22050, 0.015, () => [[0, stab]]);
  await measure("a drum pattern", 100, 0.37, 44100, 0, (k) => [[0, k % 2 ? snare : kick], [0, hat], [0.5, hat]]);
  await measure("kicks under a held chord", 120, 0.5, 44100, 0, () => [[0, kick]], pad);
  // the tracker keeps the pulse through beats with no sound: those move as the others do
  await measure("clicks with two beats left out", 120, 0.5, 48000, 0, () => [[0, click]], () => 0, [9, 10]);
}

console.log("beats: a cut on a beat shows its first new picture on the frame nearest to the beat");
{
  const { applyOps } = await import("../src/ops.ts");
  const { newTimeline } = await import("../src/model.ts");
  const { Renderer } = await import("../src/render.ts");
  const RED = "#ff0000", BLUE = "#0000ff";
  /** color clips of the given lengths, red and blue in turn (every cut changes the picture), with an optional transition into each but the first */
  const reel = async (fps: number, lengths: number[], transition?: number) => (await applyOps(null as any, newTimeline(64, 36, fps), lengths.map((duration, i) =>
    ({ op: "add_clip", track: "main", type: "color", color: i % 2 ? BLUE : RED, duration, ...(i && transition ? { transition: { type: "crossfade", duration: transition } } : {}) }))))[0];
  const snap = async (tl: any, a: Dict) => (await applyOps(null as any, tl, [{ op: "snap_to_beats", track: "main", ...a }]))[0] as any;
  const clipsOf = (tl: any) => tl.tracks.find((t: any) => t.id === "main").clips as any[];
  /** frame i shows time i / fps, and a clip is on it from the first frame at or after its start */
  const firstFrame = (start: number, fps: number) => Math.ceil((start - 1e-9) * fps);
  /** the cuts (indices from 'from') whose clip does not start on the frame nearest to its beat */
  const missed = (tl: any, fps: number, beats: number[], from = 1) => beats.flatMap((beat, j) => {
    const c = clipsOf(tl)[from + j], got = firstFrame(c.start, fps), want = Math.round(beat * fps);
    return got === want ? [] : [{ id: c.id, beat: +beat.toFixed(6), start: c.start, got, want }];
  });
  // irregular beats, so that they fall on every part of a frame
  const track = Array.from({ length: 201 }, (_, j) => j && +(j * 0.4137 + ((j * 7) % 11) / 1000).toFixed(6));
  for (const fps of [24, 25, 29.97, 30, 60]) {
    const long = await snap(await reel(fps, Array(201).fill(1)), { beats: track });
    const cuts = track.slice(1);
    const off = missed(long, fps, cuts);
    check(`${fps} fps: 200 cuts each start on the frame nearest to their beat, with no error building up`, off.length === 0, { off: off.length, first: off.slice(0, 3), last: off.at(-1) });
    // the rendered picture, not only the start: the frame before still shows the old clip, the beat's frame the new one
    const R = new Renderer(structuredClone(long), 1), px = async (i: number) => { const cv = await R.frame(i / fps), d = cv.getContext("2d").getImageData(32, 18, 1, 1).data; return d[0] > 127 ? RED : d[2] > 127 ? BLUE : "?"; };
    const wrong: unknown[] = [];
    for (const [j, beat] of cuts.entries()) {
      const k = Math.round(beat * fps), now = (j + 1) % 2 ? BLUE : RED, before = await px(k - 1), at = await px(k);
      if (before === now || at !== now) wrong.push({ cut: j + 1, beat, frame: k, before, at });
    }
    check(`  and in the rendered frames the first new picture of every cut is that frame`, wrong.length === 0, { wrong: wrong.length, first: wrong.slice(0, 3) });

    // a run that starts later in the cut, off the frame grid: its beats are counted from there
    const rel = [0, 0.5049, 1.0151, 1.52, 2.0333];
    const late = await snap(await reel(fps, [1.0137, 1, 1, 1, 1, 1]), { beats: rel, from: "main#1" }), origin = clipsOf(late)[1].start;
    const lateOff = missed(late, fps, rel.slice(1).map((t) => origin + t), 2);
    check("  a run that starts later, off the frame grid, lands each cut on the frame nearest to its beat", origin === 1.0137 && lateOff.length === 0, { origin, off: lateOff });

    const fades = [0.7001, 1.2603, 1.8205, 2.3807];
    const faded = await snap(await reel(fps, Array(6).fill(2), 0.25), { beats: [0, ...fades] });
    check("  with a transition into each clip the incoming clip starts on the frame nearest to its beat", missed(faded, fps, fades).length === 0, missed(faded, fps, fades));
    // beats closer than the transitions are long: the overlap is capped by the clips' lengths, and the cuts still land
    const tight = [0.4013, 0.8026, 1.2039, 1.6052];
    const capped = await snap(await reel(fps, Array(5).fill(2), 0.6), { beats: [0, ...tight] });
    check("  and so does it when the beats are closer than the transition is long", missed(capped, fps, tight).length === 0, missed(capped, fps, tight));
  }
  const refusal = async (fps: number, beats: number[]) => snap(await reel(fps, [1, 1, 1, 1]), { beats }).then(() => "accepted", (e: any) => `${e.code}: ${e.message} | ${e.hint}`);
  const one = await refusal(10, [0, 1.06, 1.12, 2]), short = await refusal(30, [0, 1.017, 1.068, 2]), apart = await refusal(30, [0, 1.017, 1.085, 2]);
  check("two beats that fall on one frame are refused, naming the frame", /^bad_beats: .*1.06 s.*same frame.*10 fps.*| .*every/.test(one), one);
  check("  as are two that leave a clip of one frame, 0.05 s or less; two that leave more are taken", /^bad_beats: .*1 frame.*0.05 s.*| .*every/.test(short) && apart === "accepted", { short, apart });
}

console.log("beats: one decode per file version across analyze_beats, review and snap_to_beats");
{
  const song = join(tmp, "beats-shared.wav"), decodes = join(tmp, "beats-decodes.log"), bbin = join(tmp, "beatsbin"), realPath = process.env.PATH!;
  copyFileSync(join(tmp, "beats-clip.wav"), song);
  fakeBin(bbin, "ffmpeg", `if (process.argv.includes("f32le")) (await import("node:fs")).appendFileSync(${JSON.stringify(decodes)}, "decode\\n");
${passThrough(realBin("ffmpeg"))}`);
  const BS = join(tmp, "beats-shared");
  api.create(BS, { width: 320, height: 240, fps: 24 });
  await applyLatest(BS, [{ op: "add_clip", track: "music", src: song, duration: 7 }]);
  process.env.PATH = bbin + delimiter + realPath;
  let a: any, b: any;
  try { a = await api.analyze.beats(song); b = await api.analyze.beats(song); await api.review(BS, { beats: "music" }); await applyLatest(BS, [{ op: "snap_to_beats", track: "main", beats: song }]).catch(() => {}); }
  finally { process.env.PATH = realPath; }
  const n = existsSync(decodes) ? readFileSync(decodes, "utf8").trim().split("\n").length : 0;
  check("the beats of one unchanged file are decoded once for two analyze_beats calls, review's music beats and snap_to_beats", n === 1 && a.count === b.count && a.count > 0, { decodes: n, a: a?.count, b: b?.count });
  // a file that is gone is the user's error, never an internal one: analyze_beats says decode_failed (as before the cache); review refuses the timeline first
  rmSync(song);
  const gone = await api.analyze.beats(song).catch((e: any) => e), rv = await api.review(BS, { beats: "music" }).catch((e: any) => e);
  check("  a missing file: analyze_beats fails with decode_failed and review's music beats with invalid_timeline (EditErrors), not a raw ENOENT",
    gone?.constructor?.name === "EditError" && gone.code === "decode_failed" && rv?.constructor?.name === "EditError" && rv.code === "invalid_timeline", { gone: [gone?.constructor?.name, gone?.code], rv: [rv?.constructor?.name, rv?.code] });
}

console.log("enhance_voice");
const v = (await tracks()).find((t: any) => t.id === "voice");
check("track carries the voice chain", v.denoise === 0.5 && v.compressor === "voice" && v.normalize === true && v.eq.includes("voice_clarity"), v);
await apply([{ op: "add_clip", track: "main", src: join(m, "talk.mp4"), duration: 4 }, { op: "detach_audio", id: "vid1" }]);
const ev = (await apply([{ op: "enhance_voice", id: "vid1", strength: 0.8 }]))[0];
check("video with detached audio -> enhances the audio clip", ev.clips.length === 1 && ev.clips[0] !== "vid1" && (await clip(ev.clips[0])).denoise === 0.8 && (await clip(ev.clips[0])).attach_to === "vid1" && (await clip("vid1")).denoise === undefined, ev);
check("needs id or track", await rejects(() => apply([{ op: "enhance_voice" }]), "missing_arg"));
check("bad strength", await rejects(() => apply([{ op: "enhance_voice", track: "voice", strength: 3 }]), "bad_arg"));

console.log("validation");
for (const [set, name] of [[{ pan: 2 }, "pan out of range"], [{ pitch: 20 }, "pitch out of range"], [{ eq: "voice_clarty" }, "unknown eq preset"],
  [{ eq: [{ type: "peak", f: 1000, gain: 40 }] }, "eq gain out of range"], [{ eq: [{ type: "high_pass", gain: 3 }] }, "gain not a high_pass param"],
  [{ compressor: "vocal" }, "unknown compressor preset"], [{ compressor: { ratio: 50 } }, "compressor ratio out of range"], [{ normalize: 0 }, "normalize out of range"]] as const)
  check(`rejects ${name}`, await rejects(() => apply([{ op: "update_clip", id: "aud1", set }]), "validation_failed"));
check("rejects track eq typo", await rejects(() => apply([{ op: "update_track", id: "music", set: { eq: "lowcut" } }]), "validation_failed"));

console.log("subtitles");
await apply([{ op: "add_captions", words: [{ text: "Hello", start: 0.1, end: 0.5 }, { text: "world.", start: 0.5, end: 1 }, { text: "Second", start: 1.5, end: 2 }, { text: "page", start: 2, end: 2.6 }], preset: "clean", uppercase: true, at: 0.5 }]); // upper case is burned in only: the cues keep the source case
const srt = await api.exportCaptions(P, { out: join(tmp, "s.srt") });
const srtTxt = readFileSync(srt.output, "utf8");
check("srt: 2 cues in timeline time (captions start at 0.5)", srt.cues === 2 && srtTxt.startsWith("1\n00:00:00,600 --> 00:00:02,000\nHello world.\n\n2\n00:00:02,000 --> 00:00:03,400\nSecond page"), srtTxt);
const vtt = readFileSync((await api.exportCaptions(P, { out: join(tmp, "s.vtt") })).output, "utf8");
check("vtt header + dot millis", vtt.startsWith("WEBVTT\n\n00:00:00.600 --> 00:00:02.000\n"), vtt);
check("no captions in ids -> empty", await rejects(() => api.exportCaptions(P, { out: join(tmp, "x.srt"), ids: ["nope"] }), "empty"));
{
  const Q = join(tmp, "pages"), said = ["Hello", "my", "good", "friends,", "welcome", "back.", "Yes."];
  api.create(Q, { width: 320, height: 240, fps: 24 });
  await applyLatest(Q, [{ op: "add_captions", words: said.map((text, i) => ({ text, start: i * 0.3, end: (i + 1) * 0.3 })), preset: "clean", max_words: 3 }]);
  const cues = readFileSync((await api.exportCaptions(Q, { out: join(tmp, "pages.srt") })).output, "utf8").trim().split(/\n\n/).map((b) => b.split("\n").slice(2).join(" "));
  check("max_words 3 closes a page one word early rather than leave the word that ends the clause alone; a one-word sentence stays alone",
    JSON.stringify(cues) === JSON.stringify(["Hello my", "good friends,", "welcome back.", "Yes."]), cues);
}
const out = join(tmp, "sub.mp4");
const r: any = await api.render(P, { out, subtitles: true, start: 1, workers: 1, sheet: false });
const streams = probeJson(out).streams;
check("mp4 has a mov_text subtitle stream", streams.some((s: any) => s.codec_name === "mov_text"), streams.map((s: any) => s.codec_name));
const dumped = spawnSync("ffmpeg", ["-v", "error", "-i", out, "-map", "0:s", "-f", "srt", "-"], { encoding: "utf8" }).stdout;
check("embedded cues shifted to the rendered range (start=1), in the source case", r.subtitles?.cues === 2 && dumped.includes("00:00:00,000 --> 00:00:01,000") && dumped.includes("00:00:01,000 --> 00:00:02,400") && dumped.includes("Hello world."), dumped);
const mkv = join(tmp, "sub.mkv");
await api.render(P, { out: mkv, subtitles: true, end: 2, workers: 1, sheet: false });
check("mkv gets an srt stream", probeValue(mkv, "stream=codec_name").includes("subrip"));
check("subtitles on .gif rejected before rendering", await rejects(() => api.render(P, { out: join(tmp, "x.gif"), subtitles: true }), "bad_format"));

console.log("frame-evaluated volume expressions follow their curve to within a frame of a few ms");
{
  // the gain expression is evaluated once per audio frame: with decoder-sized frames (~85 ms) the duck ramp and a fast keyframe drop lag by up to a frame
  const D = join(tmp, "duck");
  api.create(D, { width: 320, height: 240, fps: 24 });
  const dmix = (tag: string) => { const p = api.openProject(D), tl = p.absolutized(p.load()); tl.settings.loudness = null; return buildAudio(tl, join(tmp, `${tag}.wav`)); };
  const at = 1.013; // not a multiple of the 20 ms analysis window
  await applyLatest(D, [
    { op: "update_track", id: "music", set: { duck: -30 } },
    { op: "add_clip", track: "music", src: join(m, "tone.wav"), at: 0, duration: 4 },
    { op: "add_clip", track: "voice", src: join(m, "tone.wav"), at, duration: 2, muted: true }, // muted: only the music is in the mix, the voice interval still ducks it
  ]);
  const dk = await dmix("duck-onset"), full = rms(dk, 0.2, 0.7), steady = rms(dk, at + 0.5, at + 1.5);
  check(`duck -30: music steady ${full.toFixed(1)} -> ${steady.toFixed(1)} dB`, Math.abs(full - steady - 30) < 0.5);
  const first = rms(dk, at, at + 0.03);
  check(`music already at the ducked level in the first 30 ms of the voice (${first.toFixed(1)} vs ${steady.toFixed(1)} dB)`, Math.abs(first - steady) < 2);

  await applyLatest(D, [{ op: "update_track", id: "music", set: { duck: null } }, { op: "set_keyframes", id: "aud1", prop: "volume", keyframes: [[0, 1], [1.1, 1], [1.12, 0.0316]] }]);
  const kf = await dmix("kf-drop"), top = rms(kf, 0.2, 0.7), low = rms(kf, 2, 3), after = rms(kf, 1.13, 1.17);
  check(`volume keyframe drop 1.10 -> 1.12 s: ${top.toFixed(1)} -> ${low.toFixed(1)} dB, already there at 1.13-1.17 s (${after.toFixed(1)})`, Math.abs(top - low - 30) < 0.5 && Math.abs(after - low) < 2);

  // 130 separate voice intervals (ffmpeg rejects an expression nested ~100 deep) over a bed split in two clips: every interval ducks, the gaps do not
  ff("-f", "lavfi", "-i", "sine=f=220:d=140:r=8000", "-ac", "1", join(m, "bed140.wav"));
  const V = join(tmp, "many");
  api.create(V, { width: 320, height: 240, fps: 24 });
  await applyLatest(V, [
    { op: "add_clip", track: "music", src: join(m, "bed140.wav"), at: 0, duration: 70 }, { op: "add_clip", track: "music", src: join(m, "bed140.wav"), at: 70, duration: 70 },
    ...Array.from({ length: 130 }, (_, i) => ({ op: "add_clip", track: "voice", src: join(m, "tone.wav"), at: 1 + i, duration: 0.3, muted: true })),
  ]);
  const pv = api.openProject(V), tv = pv.absolutized(pv.load());
  tv.settings.loudness = null;
  const many = await buildAudio(tv, join(tmp, "many.wav"));
  const dips = [10, 69, 70, 100].map((t) => [rms(many, t + 1.1, t + 1.25), rms(many, t + 1.58, t + 1.72)]); // interval at 1+t.., gap after it
  check(`130 voice intervals: each sampled one ducks by ~20 dB and its gap does not (${dips.map(([a, b]) => `${a.toFixed(0)}/${b.toFixed(0)}`).join(" ")} dB)`, dips.every(([a, b]) => Math.abs(b - a - 20) < 1.5), dips);

  // 130 volume keyframes on one clip (beat-pumped volume): 65 plateaus of 0.1 s, alternating 1 and 0.25, joined by 0.1 s ramps (ffmpeg rejects an expression nested ~100 deep)
  const W = join(tmp, "pump");
  api.create(W, { width: 320, height: 240, fps: 24 });
  const plateau = (j: number) => (j % 2 ? 0.25 : 1);
  await applyLatest(W, [
    { op: "add_clip", track: "music", src: join(m, "bed140.wav"), at: 0, duration: 14 },
    { op: "set_keyframes", id: "aud1", prop: "volume", keyframes: Array.from({ length: 130 }, (_, i) => [Math.round((Math.floor(i / 2) * 0.2 + (i % 2) * 0.1) * 100) / 100, plateau(Math.floor(i / 2))]) },
  ]);
  const pw = api.openProject(W), tw = pw.absolutized(pw.load());
  tw.settings.loudness = null;
  let pump: string | null = null;
  try { pump = await buildAudio(tw, join(tmp, "pump.wav")); } catch (e: any) { check("130 volume keyframes: the mix succeeds", false, e.message); }
  if (pump) {
    const js = [0, 1, 2, 31, 63, 64].map((j) => rms(pump!, j * 0.2 + 0.02, j * 0.2 + 0.08) - rms(pump!, 0.02, 0.08)); // dB relative to plateau 0 (gain 1)
    check(`130 volume keyframes: sampled plateaus sit at their keyframe value (${js.map((x) => x.toFixed(1)).join(" ")} dB)`, [0, 1, 2, 31, 63, 64].every((j, k) => Math.abs(js[k] - 20 * Math.log10(plateau(j))) < 1), js);
  }

  // the expression is a binary tree over the keyframe times: same value as the plain definition (first segment with t < its end time, linear; before the first / after the last: held) for every t
  const evalExpr = (e: string, t: number): number => new Function("lt", "iff", "t", `return ${e.replace(/\bif\(/g, "iff(")}`)((a: number, b: number) => (a < b ? 1 : 0), (c: number, a: number, b: number) => (c ? a : b), t);
  const plain = (pts: number[][], t: number): number => {
    if (t < pts[0][0]) return pts[0][1];
    for (let i = 0; i < pts.length - 1; i++) {
      const [t0, v0] = pts[i], [t1, v1] = pts[i + 1];
      if (t < t1) return v0 + (v1 - v0) * (t - t0) / Math.max(1e-6, t1 - t0);
    }
    return pts[pts.length - 1][1];
  };
  const depth = (e: string): number => { let d = 0, max = 0; for (const ch of e) { if (ch === "(") max = Math.max(max, ++d); else if (ch === ")") d--; } return max; };
  const sets: number[][][] = [
    [[0.5, 0.7]], [[0, 1], [2, 0.2]], [[0, 1], [1, 0.5], [3, 0]], [[1, 0.2], [2, 1], [2.5, 1], [4, 0.1]], [[0, 0], [1, 1], [2, 0], [3, 1], [4, 0]],
    [[0, 1], [1, 1], [1, 0], [2, 0]], [[0.5, 1], [0.5, 0.3], [0.5, 0.9]], // zero-length segments: the step lands on the later keyframe's side at t = 1 / 0.5
  ];
  let worst = 0;
  for (const pts of sets) {
    const e = kfExpr(pts), times = [-1, ...pts.map(([t]) => t), ...pts.flatMap(([t]) => [t - 1e-9, t + 1e-9, t + 0.123]), 9];
    for (const t of times) worst = Math.max(worst, Math.abs(evalExpr(e, t) - plain(pts, t)));
  }
  check(`kfExpr: 1-5 keyframes (also at every keyframe time, duplicates, before the first, after the last) match the plain definition (max diff ${worst.toExponential(1)})`, worst < 1e-9);
  const big = Array.from({ length: 130 }, (_, i) => [i * 0.1, i % 2]), eb = kfExpr(big);
  check(`kfExpr: 130 keyframes nest ${depth(eb)} deep (<= 30) and still match at every keyframe and midway`, depth(eb) <= 30 && big.every(([t], i) => [t, t + 0.05].every((x) => Math.abs(evalExpr(eb, x) - plain(big, x)) < 1e-9)), depth(eb));
}

{
  const throws = (f: () => unknown) => { try { f(); return false; } catch { return true; } };
  check("eq and compressor build the same filters from numbers", eqFilters({ type: "peak", f: 1000, q: 2, gain: 3 })[0] === "equalizer=f=1000:t=q:w=2:g=3"
    && compressorFilter("voice")[0].startsWith("acompressor=threshold=0.100000:ratio=4:"), [eqFilters({ type: "peak", f: 1000, q: 2, gain: 3 }), compressorFilter("voice")]);
  check("eq refuses a non-numeric value", throws(() => eqFilters({ type: "peak", f: "1000,more" })) && throws(() => eqFilters([{ type: "high_pass", f: Number.NaN }])) && throws(() => eqFilters({ type: "de_ess", intensity: Infinity })));
  check("compressor refuses a non-numeric value", throws(() => compressorFilter({ ratio: "4,more" })) && throws(() => compressorFilter({ type: "voice", threshold: Number.NaN })));
}

console.log("inherited names are no eq or compressor presets");
{
  const { audioFxIssues } = await import("../src/audiofx.ts");
  const paths = audioFxIssues({ eq: "constructor", compressor: "toString" }, "$").map((x) => x.path);
  check("eq and compressor preset names that only the prototype chain holds are refused", paths.includes("$.eq") && paths.includes("$.compressor"), paths);
}

{ // a file whose sound starts after its picture: the mix keeps that lead-in as silence instead of playing the sound early
  const v = join(tmp, "late-src.mp4"), late = join(tmp, "late.mp4"), L = join(tmp, "late-proj");
  ff("-f", "lavfi", "-i", "color=c=gray:s=160x90:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", v);
  ff("-i", v, "-itsoffset", "0.5", "-i", v, "-map", "0:v", "-map", "1:a", "-c", "copy", late);
  const a0 = Number(probeValue(late, "stream=start_time", { stream: "a:0" }));
  api.create(L, { preset: "square" });
  await applyLatest(L, [{ op: "add_clip", track: "main", src: late, duration: 2 }]);
  const r: any = await api.render(L, { out: join(L, "renders", "late.wav") });
  const head = rms(r.output, 0, a0 - 0.05), body = rms(r.output, a0 + 0.05, a0 + 0.5);
  check(`late sound (starts at ${a0.toFixed(3)} s): silent before it, the tone after`, a0 > 0.3 && !(head > -60) && body > -30, { a0, head, body });
}

console.log("a transition on a magnetic track crossfades the sound of its two clips, as the FCPXML hand-off's audio crossfade does");
{
  const mx = join(tmp, "xfade"), P = join(tmp, "xfade-proj");
  mkdirSync(mx);
  for (const [f, hz] of [["a.mp4", 440], ["b.mp4", 660]] as const)
    ff("-f", "lavfi", "-i", "color=c=gray:s=64x64:r=10:d=3", "-f", "lavfi", "-i", `sine=f=${hz}:r=48000:d=3`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", join(mx, f));
  api.create(P, { width: 64, height: 64, fps: 10 });
  await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", src: join(mx, "a.mp4"), duration: 3 },
    { op: "add_clip", track: "main", src: join(mx, "b.mp4"), duration: 3, transition: { type: "crossfade", duration: 1 } }]);
  const p = api.openProject(P), wav = await buildAudio(p.absolutized(p.load()), join(tmp, "xfade.wav"));
  const alone = rms(wav, 0.5, 1.5), steps = [2.05, 2.25, 2.45, 2.65, 2.85].map((t) => +(rms(wav, t, t + 0.1) - alone).toFixed(2)), after = rms(wav, 3.5, 4.5);
  check("the sound holds its level through the 1 s overlap (no +3 dB of two full-level clips) and each side is at full level outside it", steps.every((d) => Math.abs(d) <= 0.5) && Math.abs(after - alone) <= 0.2,
    { alone: +alone.toFixed(2), overlap: steps, after: +after.toFixed(2) });
  check("  the outgoing tone fades out and the incoming one fades in across it", freq(wav, 2.02, 2.12) < 500 && freq(wav, 2.88, 2.98) > 600, { start: freq(wav, 2.02, 2.12), end: freq(wav, 2.88, 2.98) });
}

console.log("a transition crossfades a clip's detached sound (detach_audio) as it does the sound on the clip");
{
  const mx = join(tmp, "xfade-det");
  mkdirSync(mx);
  for (const [f, hz] of [["a.mp4", 440], ["b.mp4", 660]] as const)
    ff("-f", "lavfi", "-i", "color=c=gray:s=64x64:r=10:d=3", "-f", "lavfi", "-i", `sine=f=${hz}:r=48000:d=3`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", join(mx, f));
  const mixOf = async (tag: string, detach: string[], more: object[] = []) => {
    const P = join(tmp, `xfade-det-${tag}`);
    api.create(P, { width: 64, height: 64, fps: 10 });
    await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", src: join(mx, "a.mp4"), duration: 3 },
      { op: "add_clip", track: "main", src: join(mx, "b.mp4"), duration: 3, transition: { type: "crossfade", duration: 1 } }, ...detach.map((id) => ({ op: "detach_audio", id }))]);
    for (const op of more) await applyLatest(P, [op]);
    const p = api.openProject(P), tl = p.absolutized(p.load()), wav = await buildAudio(tl, join(tmp, `xfade-det-${tag}.wav`));
    const alone = rms(wav, 0.5, 1.5), overlap = [2.05, 2.25, 2.45, 2.65, 2.85].map((t) => +(rms(wav, t, t + 0.1) - alone).toFixed(2));
    const part = await buildAudio(tl, join(tmp, `xfade-det-${tag}-part.wav`), 2, 3, undefined, { preroll: 1, master: false });
    return { alone: +alone.toFixed(2), overlap, after: +(rms(wav, 3.5, 4.5) - alone).toFixed(2), part: [2.05, 2.45, 2.85].map((t) => +(rms(part, t - 2, t - 1.9) - rms(wav, t, t + 0.1)).toFixed(2)) };
  };
  for (const [what, ids] of [["both clips' sound detached", ["vid1", "vid2"]], ["only the outgoing clip's sound detached", ["vid1"]], ["only the incoming clip's sound detached", ["vid2"]]] as const) {
    const r = await mixOf(ids.join("-"), [...ids]);
    check(`${what}: the sound holds its level through the overlap (no +3 dB), and a bounded mix of it matches the whole mix`,
      r.overlap.every((d) => Math.abs(d) <= 0.5) && Math.abs(r.after) <= 0.2 && r.part.every((d) => Math.abs(d) <= 0.1), r);
  }
  const flat = await mixOf("flat", ["vid1", "vid2"]), made = await mixOf("made", ["vid1", "vid2"], [{ op: "make_compound", ids: ["vid1", "vid2", "aud1", "aud2"], id: "cmp" }]);
  const back = await mixOf("back", ["vid1", "vid2"], [{ op: "make_compound", ids: ["vid1", "vid2", "aud1", "aud2"], id: "cmp" }, { op: "expand_compound", id: "cmp" }]);
  check("  the pair and its detached sound sound the same grouped into a compound and expanded again (within 0.1 dB)",
    [made, back].every((r) => Math.abs(r.alone - flat.alone) <= 0.1 && r.overlap.every((d, k) => Math.abs(d - flat.overlap[k]) <= 0.1)), { flat, made, back });
}

console.log("a crossfade sounds the same inside a compound, and a transition into a compound crossfades into the clips it holds");
{
  const mx = join(tmp, "xfade-cmp"), P = join(tmp, "xfade-cmp-proj");
  mkdirSync(mx);
  for (const [f, hz] of [["a.mp4", 440], ["b.mp4", 660], ["c.mp4", 550]] as const)
    ff("-f", "lavfi", "-i", "color=c=gray:s=64x64:r=10:d=3", "-f", "lavfi", "-i", `sine=f=${hz}:r=48000:d=3`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", join(mx, f));
  api.create(P, { width: 64, height: 64, fps: 10 });
  await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", src: join(mx, "a.mp4"), duration: 3 },
    { op: "add_clip", track: "main", src: join(mx, "b.mp4"), duration: 3, transition: { type: "crossfade", duration: 1 } },
    { op: "add_clip", track: "main", src: join(mx, "c.mp4"), duration: 3, transition: { type: "crossfade", duration: 1 } }]);
  const p = api.openProject(P), mixOf = async (tag: string) => buildAudio(p.absolutized(p.load()), join(tmp, `xfade-cmp-${tag}.wav`));
  const flat = await mixOf("flat");
  // B and C into one compound: A -> compound is a transition into it, B -> C a crossfade inside it
  const made: any = await applyLatest(P, [{ op: "make_compound", ids: ["main#1", "main#2"] }]);
  const nested = await mixOf("nested"), level = (f: string) => [0.5, 2.05, 2.45, 2.85, 3.5, 4.05, 4.45, 4.85, 5.5].map((t) => +rms(f, t, t + 0.1).toFixed(2));
  const a = level(flat), b = level(nested), spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
  check("both overlaps hold the clips' level, as on the storyline, and the compound's mix matches it within 0.1 dB at every point",
    made.results?.[0]?.op === "make_compound" && spread(b) <= 0.5 && a.every((x, i) => Math.abs(x - b[i]) <= 0.1), { flat: a, nested: b });
}

console.log("a free-track clip that plays on past a transition into a clip over it keeps its sound: only a pair whose outgoing sound ends in the transition crossfades");
{
  const mx = join(tmp, "xfade-free"), P = join(tmp, "xfade-free-proj");
  mkdirSync(mx);
  for (const [f, hz, d] of [["a.mp4", 440, 6], ["b.mp4", 660, 3]] as const)
    ff("-f", "lavfi", "-i", `color=c=gray:s=64x64:r=10:d=${d}`, "-f", "lavfi", "-i", `sine=f=${hz}:r=48000:d=${d}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", join(mx, f));
  api.create(P, { width: 64, height: 64, fps: 10 });
  await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "overlay", src: join(mx, "a.mp4"), at: 0, duration: 6, id: "A" },
    { op: "add_clip", track: "overlay", src: join(mx, "b.mp4"), at: 2, duration: 2, id: "B", transition: { type: "crossfade", duration: 0.5 } }]);
  const p = api.openProject(P), wav = await buildAudio(p.absolutized(p.load()), join(tmp, "xfade-free.wav"));
  const alone = rms(wav, 1, 1.1), after = [4.6, 5.5].map((t) => +(rms(wav, t, t + 0.1) - alone).toFixed(2)), both = [2.05, 3].map((t) => +(rms(wav, t, t + 0.1) - alone).toFixed(2));
  check("A plays at its level after B (no fade to silence while it is still on screen), and the two sum from B's start as before: neither side fades",
    after.every((d) => Math.abs(d) <= 0.2) && both.every((d) => Math.abs(d - 3.01) <= 0.3), { alone: +alone.toFixed(2), after, both });
}

console.log("a bounded mix (the UI's quick Play) plays the whole mix's samples for its range, and its pieces join with no seam");
{
  // clips that start before the range (cut at the origin, or kept whole for denoise, normalize, tempo and pitch), a bus compressor that needs its preroll,
  // ducking under the voice, volume automation, fades, a crossfade, and media read from far into their files (the input seek)
  const sr = 48000, mb = join(tmp, "bounded"), B = join(tmp, "bounded-proj");
  mkdirSync(mb);
  ff("-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.05:seed=3:duration=30", "-f", "lavfi", "-i", "sine=f=330:duration=30", "-filter_complex",
    "[1]volume='0.3+0.25*sin(t*2)':eval=frame[s];[0][s]amix=inputs=2:normalize=0", "-ac", "2", "-ar", String(sr), join(mb, "music.wav"));
  ff("-f", "lavfi", "-i", "sine=f=600:duration=12", "-af", "volume='0.5*gt(sin(t*5),0)':eval=frame", "-ac", "2", "-ar", String(sr), join(mb, "voice.wav"));
  ff("-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=10", "-f", "lavfi", "-i", "sine=f=220:duration=10", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(mb, "v.mp4"));
  api.create(B, { width: 160, height: 120, fps: 24 });
  await applyLatest(B, [
    { op: "add_clip", track: "main", src: join(mb, "v.mp4"), duration: 6, fade_in: 0.5 },
    { op: "add_clip", track: "main", src: join(mb, "v.mp4"), in: 2, duration: 6, speed: 1.5, transition: "crossfade", pan: -0.4 },
    { op: "add_clip", track: "main", src: join(mb, "v.mp4"), duration: 8, eq: [{ type: "high_pass", f: 200 }], pitch: 2 },
    { op: "add_clip", track: "music", src: join(mb, "music.wav"), until_end: true, fade_in: 1, fade_out: 2 },
    { op: "add_clip", track: "music", src: join(mb, "music.wav"), at: 4, in: 9.37, duration: 7, volume: 0.5 },
    { op: "add_clip", track: "music", src: join(mb, "v.mp4"), at: 9, in: 5.11, duration: 4.5 },
    { op: "add_clip", track: "voice", src: join(mb, "voice.wav"), at: 3, duration: 10, denoise: true },
    { op: "add_clip", track: "voice", src: join(mb, "voice.wav"), at: 15, duration: 4, normalize: true },
    { op: "set_keyframes", id: "aud1", prop: "volume", keyframes: [[0, 1], [6, 0.4], [12, 1]] },
    { op: "update_track", id: "music", set: { compressor: "music", eq: [{ type: "low_shelf", gain: 3 }] } },
  ]);
  const { PREVIEW_MIX } = await import("../src/audio.ts");
  const pb = api.openProject(B), tlOf = (loud: number | null = null) => { const tl = pb.absolutized(pb.load()); tl.settings.loudness = loud; return tl; };
  const pcm = (f: string) => { const r = spawnSync("ffmpeg", ["-v", "error", "-i", f, "-f", "f32le", "-ac", "2", "-ar", String(sr), "-"], { maxBuffer: 1 << 28 }); return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4); };
  /** how far b is from a (the first n values of a from i0), in dB under a's level */
  const errDb = (a: Float32Array, i0: number, b: Float32Array) => { let e = 0, s = 0; for (let i = 0; i < b.length; i++) { e += (b[i] - a[i0 + i]) ** 2; s += a[i0 + i] ** 2; } return e === 0 ? -Infinity : 10 * Math.log10(e / s); };
  const whole = pcm(await buildAudio(tlOf(), join(tmp, "bounded-whole.wav")));
  const rows: Record<string, unknown>[] = [];
  for (const [a, b] of [[0, 5], [4.3, 9.1], [11, 16], [14.2, 18.7], [16.5, 19.4]]) {
    const got = pcm(await buildAudio(tlOf(), join(tmp, "bounded.wav"), a, b, undefined, PREVIEW_MIX.bounds));
    rows.push({ range: [a, b], samples: got.length / 2, want: Math.round(b * sr) - Math.round(a * sr), errDb: +errDb(whole, Math.round(a * sr) * 2, got).toFixed(1) });
  }
  // -60 dB: the tempo filter (atempo) reads its windows from where the input is opened, and the input seek moves that by whole seconds: ~-70 dB here
  check("each range of a bounded mix is the whole mix's samples there (loudness master off on both), at its exact length",
    rows.every((r) => r.samples === r.want && (r.errDb as number) < -60), rows);
  // the master on: a bounded mix has a fixed limiter at the master's ceiling in place of loudness normalization, so pieces join sample for sample
  const one = pcm(await buildAudio(tlOf(-14), join(tmp, "bounded-one.wav"), 3, 15, undefined, PREVIEW_MIX.bounds));
  const parts: number[] = [];
  for (const [a, b] of [[3, 5], [5, 9], [9, 15]]) parts.push(...pcm(await buildAudio(tlOf(-14), join(tmp, "bounded-piece.wav"), a, b, undefined, PREVIEW_MIX.bounds)));
  let peak = 0; for (const x of one) peak = Math.max(peak, Math.abs(x));
  check("bounded pieces of a range join into the range mixed at once, sample for sample, and stay under the master's ceiling",
    parts.length === one.length && errDb(one, 0, Float32Array.from(parts)) === -Infinity && 20 * Math.log10(peak) <= -1.4, { parts: parts.length, one: one.length, peakDb: 20 * Math.log10(peak) });

  // a long fade-out the origin falls inside: a 60 s clip fading over its last 30 s, played from 46 s (origin 36 s, 6 s into the fade), and pieces across 48 s
  const F = join(tmp, "bounded-fade"), tone = join(mb, "tone60.wav");
  ff("-f", "lavfi", "-i", "sine=f=330:duration=60", "-ac", "2", "-ar", String(sr), tone);
  api.create(F, { width: 160, height: 120, fps: 24 });
  await applyLatest(F, [{ op: "add_clip", track: "music", src: tone, duration: 60, fade_out: 30 }]);
  const pf = api.openProject(F), tlF = () => { const tl = pf.absolutized(pf.load()); tl.settings.loudness = null; return tl; };
  const wholeF = pcm(await buildAudio(tlF(), join(tmp, "fade-whole.wav")));
  const fade: { range: number[]; errDb: number }[] = [];
  for (const [a, b] of [[46, 48], [48, 52], [46, 52]]) fade.push({ range: [a, b], errDb: errDb(wholeF, Math.round(a * sr) * 2, pcm(await buildAudio(tlF(), join(tmp, "fade-piece.wav"), a, b, undefined, PREVIEW_MIX.bounds))) });
  check("  a bounded mix whose origin falls inside a long fade-out plays the whole mix's samples (the fade is not restarted at the cut), pieces included",
    fade.every((f) => f.errDb === -Infinity), fade);


  // a 44.1 kHz source in a 48 kHz project, starting one frame in (30 fps): a piece far into it cuts the source at a time that is no whole 44.1 kHz sample;
  // the resampler's phase must stay the whole mix's, or a high tone comes out shifted (a high tone shows it most)
  const H = join(tmp, "bounded-441"), hi = join(mb, "hi441.wav");
  ff("-f", "lavfi", "-i", "sine=f=9000:sample_rate=44100:duration=40", "-ac", "2", hi);
  api.create(H, { width: 160, height: 120, fps: 30 });
  await applyLatest(H, [{ op: "add_clip", track: "main", type: "color", color: "#000000", duration: 1 / 30 }, { op: "add_clip", track: "main", type: "color", color: "#000000", duration: 30 }, { op: "add_clip", track: "music", src: hi, at: 1 / 30, duration: 30 }]);
  const ph = api.openProject(H), tlH = () => { const tl = ph.absolutized(ph.load()); tl.settings.loudness = null; return tl; };
  const wholeH = pcm(await buildAudio(tlH(), join(tmp, "h-whole.wav")));
  const phase: { range: number[]; errDb: number }[] = [];
  for (const [a, b] of [[12.3, 14], [20.7, 22.2], [26.01, 27.5]]) phase.push({ range: [a, b], errDb: +errDb(wholeH, Math.round(a * sr) * 2, pcm(await buildAudio(tlH(), join(tmp, "h-piece.wav"), a, b, undefined, PREVIEW_MIX.bounds))).toFixed(1) });
  check("  a bounded mix of a 44.1 kHz source in a 48 kHz project plays the whole mix's samples far into it (the resampler's phase is kept)", phase.every((r) => r.errDb < -60), phase);
  // a compressor that holds its state longer than the base preroll: 2 s attack and 9 s release (the longest the schema allows) on a track whose sound
  // drops from loud to quiet at 20 s. A piece from 30 s must start with the gain the whole mix has there (with a fixed 10 s preroll it was 35-40 dB off)
  const K = join(tmp, "bounded-slow-comp"), lq = join(mb, "loud-quiet.wav");
  ff("-f", "lavfi", "-i", "sine=f=330:duration=40", "-af", "volume='if(lt(t,20),0.9,0.05)':eval=frame", "-ac", "2", "-ar", String(sr), lq);
  api.create(K, { width: 160, height: 120, fps: 24 });
  await applyLatest(K, [{ op: "add_clip", track: "music", src: lq, duration: 40 }, { op: "add_clip", track: "voice", src: lq, duration: 40, compressor: { type: "music", threshold: -40, ratio: 8, attack: 2000, release: 9000 } },
    { op: "update_track", id: "music", set: { compressor: { type: "music", threshold: -40, ratio: 8, attack: 2000, release: 9000 } } }]);
  const pk = api.openProject(K), tlK = () => { const tl = pk.absolutized(pk.load()); tl.settings.loudness = null; return tl; };
  const wholeK = pcm(await buildAudio(tlK(), join(tmp, "slow-whole.wav")));
  const slow: { range: number[]; errDb: number }[] = [];
  for (const [a, b] of [[30, 34], [24, 28]]) slow.push({ range: [a, b], errDb: errDb(wholeK, Math.round(a * sr) * 2, pcm(await buildAudio(tlK(), join(tmp, "slow-piece.wav"), a, b, undefined, PREVIEW_MIX.bounds))) });
  check("  a bounded mix under a slow compressor (attack 2 s, release 9 s; on the track's bus and on a clip) plays the whole mix's samples: its preroll follows the compressor's time",
    slow.every((x) => x.errDb === -Infinity), slow);
}

console.log("a preview render that fails stops its encoder");
{
  // the encoder reads its sound from a pipe this process writes: while that pipe is open, an ffmpeg told to stop still waits for it
  const { encodeFrames } = await import("../src/encode.ts");
  // every encoder a render starts: its frames arrive as raw video
  const encoders: ChildProcess[] = [], proto = ChildProcess.prototype as any, start = proto.spawn;
  proto.spawn = function (o: any) { if (o.args?.includes("rawvideo")) encoders.push(this); return start.call(this, o); };
  const F = join(tmp, "feed-fails"), song = join(tmp, "feed.wav"), out = join(tmp, "feed.mp4");
  api.create(F, { width: 320, height: 180, fps: 24 });
  let reached: any; // what held when a row's failure came: a row that never got there is a wrong setup, not a hang
  /** how f ends within 20 s, and whether every encoder it started had exited by then; one that had not is killed and free called, so that f ends */
  const ends = async (f: () => Promise<unknown>, free = () => {}) => {
    encoders.length = 0; reached = undefined;
    const within = async (p: Promise<string>, s: number) => { let timer: any; try { return await Promise.race([p, new Promise<string>((r) => { timer = setTimeout(() => r(`still running after ${s} s`), s * 1000); })]); } finally { clearTimeout(timer); } };
    const from = performance.now(), running = f().then(() => "done", (e) => String(e?.message ?? e)), how = await within(running, 20), ms = Math.round(performance.now() - from), at = reached;
    const exited = encoders.map((c) => c.exitCode !== null || c.signalCode !== null);
    for (const c of encoders) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    free();
    await within(running, 10);
    return { how, exited, ms, reached: at };
  };
  const fresh = async () => { ff("-f", "lavfi", "-i", "sine=duration=3", song); };
  await fresh();
  await applyLatest(F, [{ op: "add_clip", track: "main", type: "color", color: "red", duration: 3 }, { op: "add_clip", track: "music", src: song, duration: 3 }]);
  const play = (o: any) => api.render(F, { out, draft: true, scale: 0.25, preview: true, sheet: false, ...o });
  const gone = await ends(() => play({ onPart: () => rmSync(song) }));
  check("a Play whose sound cannot be mixed rejects with the mix's error, its encoder exited", /^audio mix failed/.test(gone.how) && gone.exited.join() === "true", gone);
  await fresh();
  const stopped = await ends(() => play({ progress: (d: number) => { if (d === 24) throw new Error("stop here"); } }));
  check("a Play whose progress callback fails rejects with that error, its encoder exited", stopped.how === "stop here" && stopped.exited.join() === "true", stopped);
  // The rows below fail while the encoder runs and waits for its sound. Frame 1 goes in two parts, and the first is accepted once the encoder reads it, so by
  // frame 3 it takes a stop as a running ffmpeg does. ffmpeg 8.0 takes no second frame before its sound: the later frames are a few bytes, which the pipe holds.
  const px = Buffer.alloc(640 * 360 * 4), part = 900_000;
  let written = 0;
  const encode = (feed: (sink: any, signal?: AbortSignal) => Promise<void>, o: { frame?: (n: number) => Promise<void>; onFrame?: (d: number) => void; whole?: boolean } = {}) => {
    let n = 0;
    written = 0;
    const r: any = { fps: 24, W: 640, H: 360, frame: async () => { await o.frame?.(++n); }, close: async () => {},
      pixels: () => (o.whole ? px : written === 0 ? px.subarray(0, part) : written === 1 ? px.subarray(part) : px.subarray(0, 16)) };
    return encodeFrames(r, 0, 0, 24, ["-c:v", "libx264"], out, { a: ["-c:a", "aac"], sr: 48000, feed }, (d) => { written = d; o.onFrame?.(d); });
  };
  /** a row's failure: 300 ms for the encoder to come to wait for its sound, then a note of what holds, then the error */
  const fail = async (why: string, more: () => object = () => ({})) => {
    await sleep(300);
    reached = { written, running: encoders.length === 1 && encoders[0].exitCode === null && encoders[0].signalCode === null, ...more() };
    throw new Error(why);
  };
  const third = (more?: () => object) => async (n: number) => { if (n === 3) await fail("no frame", more); };
  /** the row's failure came with the encoder running and that many frames written, and the call ended with it, the encoder exited */
  const failed = (x: any, why: string, frames: number) => x.reached?.written === frames && x.reached.running && x.how === why && x.exited.join() === "true";
  let drawn = () => {};
  /** a feed that fails once frame d is written */
  const after = (d: number) => { const p = new Promise<void>((ok) => { drawn = ok; }); return { feed: async () => { await p; await fail("no sound"); }, onFrame: (k: number) => { if (k === d) drawn(); } }; };
  const last = after(24), late = await ends(() => encode(last.feed, last), () => drawn());
  check(`  the sound fails after the last frame: the same (${JSON.stringify(late.reached)})`, failed(late, "no sound", 24), late);
  // whole frames: where ffmpeg takes no second one before its sound, the frame's write waits for it, and the sound's failure has to end that wait
  const early = after(1), stuck = await ends(() => encode(early.feed, { ...early, whole: true }), () => drawn());
  check(`  the sound fails while whole frames are written: the same (${JSON.stringify(stuck.reached)})`, stuck.reached?.written >= 1 && failed(stuck, "no sound", stuck.reached.written), stuck);
  // some sound, then none: the encoder waits for more, and only the closed pipe ends the feed
  const idle = await ends(() => encode((sink) => new Promise<void>((ok) => { sink.write(Buffer.alloc(9600)); sink.once("close", ok); }), { frame: third() }));
  check(`  a frame fails while the encoder waits for the sound: the same (${JSON.stringify(idle.reached)})`, failed(idle, "no frame", 2), idle);
  // sound until the encoder takes no more, so that the feed waits for a drain. Bun on Windows accepts every write at once (64 MiB measured), so no feed waits
  // for a drain there: past the limit the feed waits for the pipe's close alone, and the row prints which wait it was
  let sent = 0, waitsFor = "";
  const waits = await ends(() => encode(async (sink) => {
    const next = (...events: string[]) => new Promise<void>((ok) => { const go = () => { for (const e of events) sink.off(e, go); waitsFor = ""; ok(); }; for (const e of events) sink.on(e, go); });
    while (!sink.destroyed && sent < 64 << 20) { sent += 65536; if (!sink.write(Buffer.alloc(65536))) { waitsFor = "drain"; await next("drain", "close"); } }
    if (!sink.destroyed) { waitsFor = "close, as no write returned false"; await next("close"); }
  }, { frame: third(() => ({ sent, waitsFor })) }));
  check(`  a frame fails while the sound waits for the encoder: the same (${JSON.stringify(waits.reached)})`, waits.reached?.waitsFor && failed(waits, "no frame", 2), waits);
  // a mix whose ffmpeg runs until it is told to stop (or go is there), the encoder being the real one; the first frame is drawn once it runs
  const at = join(tmp, "mix.at"), go = join(tmp, "mix.go"), bin = join(tmp, "mix-bin"), was = process.env.PATH, real = realBin("ffmpeg"), tl = api.openProject(F).load();
  fakeBin(bin, "ffmpeg", `if (process.argv.some((a) => a.includes(".graph.txt"))) { const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(at)}, String(process.pid)); while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 10)); }
${passThrough(real)}`);
  const mixerAt = () => (existsSync(at) ? Number(readFileSync(at, "utf8")) : 0);
  const mixing = await ends(() => encode(async (_, signal) => { process.env.PATH = bin + delimiter + was; await buildAudio(tl, join(tmp, "mix.wav"), 0, 3, signal); },
    { frame: async (n) => { await until(mixerAt, 15_000); await third(() => ({ mixing: mixerAt() > 0 && isAlive(mixerAt()) }))(n); } }), () => writeFileSync(go, ""));
  process.env.PATH = was;
  proto.spawn = start;
  const mixer = mixerAt();
  check(`  a frame fails while the sound is mixed: the same, and the mix's ffmpeg is gone too (${JSON.stringify(mixing.reached)})`, mixing.reached?.mixing && failed(mixing, "no frame", 2) && !isAlive(mixer), { ...mixing, mixer });
}

console.log("a quick Play's sound is its two lead mixes and one for the rest");
{
  const Q = join(tmp, "one-mix"), src = join(tmp, "one-mix.wav");
  ff("-f", "lavfi", "-i", "sine=f=330:duration=40", "-ac", "2", "-ar", "48000", src);
  api.create(Q, { width: 160, height: 120, fps: 12 });
  await applyLatest(Q, [{ op: "add_clip", track: "music", src, duration: 40 }, { op: "add_clip", track: "main", type: "color", color: "#202020", duration: 40 }]);
  const runs: string[][] = [], proto = ChildProcess.prototype as any, start = proto.spawn;
  proto.spawn = function (o: any) { runs.push(o.args ?? []); return start.call(this, o); };
  try { await api.render(Q, { out: join(tmp, "one-mix.mp4"), draft: true, sheet: false, workers: 1, scale: 0.25, preview: true }); }
  finally { proto.spawn = start; }
  const mixes = runs.filter((a) => a.some((x) => x.endsWith(".graph.txt"))), wavs = runs.map((a) => a.at(-1)!).filter((x) => x.endsWith(".wav"));
  check("a 40 s quick Play runs its two lead mixes and one for the rest, and writes no mixed audio to disk", mixes.length === 3 && wavs.length === 0, { mixes: mixes.length, wavs: wavs.length });
}

console.log("sound effects");
{
  const { sfxWav, SFX, SFX_KINDS, sfxLead } = await import("../src/sfx.ts");
  const samplesOf = (wav: Uint8Array) => { const x = new Int16Array(wav.buffer, 44); return { l: Float64Array.from({ length: x.length / 2 }, (_, i) => x[2 * i]), r: Float64Array.from({ length: x.length / 2 }, (_, i) => x[2 * i + 1]) }; };
  const loudestAt = (x: ArrayLike<number>) => { let top = 0, at = 0; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > top) { top = Math.abs(x[i]); at = i; } return { s: at / 48000, top }; };
  const level = (x: Float64Array, a: number, b: number) => { const part = x.subarray(Math.round(a * x.length), Math.round(b * x.length)); return 10 * Math.log10(part.reduce((s, v) => s + v * v, 0) / part.length / 32768 ** 2 + 1e-12); };
  /** zero crossings per second of the stretch [a, b) of the whole: where its energy sits */
  const crossings = (x: Float64Array, a: number, b: number) => { const part = x.subarray(Math.round(a * x.length), Math.round(b * x.length)); let n = 0; for (let i = 1; i < part.length; i++) if (part[i - 1] < 0 !== part[i] < 0) n++; return (n * 48000) / part.length; };
  const shape = SFX_KINDS.flatMap((kind) => [SFX[kind].min, SFX[kind].def, SFX[kind].max].map((duration) => {
    const wav = sfxWav(kind, duration, 1, 0), { l, r } = samplesOf(wav), mono = l.map((v, i) => (v + r[i]) / 2);
    const top = Math.max(loudestAt(l).top, loudestAt(r).top), mean = (x: Float64Array) => Math.abs(x.reduce((s, v) => s + v, 0) / x.length);
    const own = (x: Float64Array) => x.reduce((s, v) => s + v * v, 0), lost = 10 * Math.log10((own(l) + own(r)) / 2 / own(mono));
    return { kind, duration, samples: l.length, peak_db: 20 * Math.log10(top / 32767), dc: Math.max(mean(l), mean(r)), ends: [l[0], r[0], l.at(-1)!, r.at(-1)!].map(Math.abs), lost };
  }));
  check("every kind at its shortest, default and longest length: that many samples, peak at its level (never clipped), no DC, silent first and last samples, under 1 dB lost in mono",
    shape.every((x) => x.samples === Math.round((x.duration + (x.kind === "riser" ? 0.2 : 0)) * 48000) && Math.abs(x.peak_db - SFX[x.kind].peak_db) < 0.05 && x.dc < 2 && x.ends.every((v) => v <= 1) && x.lost < 1), shape);
  check("the same arguments give the same bytes; another variation or pitch gives others", SFX_KINDS.every((k) => {
    const a = Buffer.from(sfxWav(k, SFX[k].def, 1, 0));
    return a.equals(sfxWav(k, SFX[k].def, 1, 0)) && !a.equals(sfxWav(k, SFX[k].def, 2, 0)) && !a.equals(sfxWav(k, SFX[k].def, 1, 3));
  }));
  // one golden per kind: every OS runs this suite, so a runtime whose maths differs by more than the rounding of a 16-bit step shows here
  const GOLDEN: Record<string, number[]> = {"whoosh":[-10,401,1822,106,-236,-3263,1244,-997],"riser":[96,-105,-194,-156,-9,-159,603,-957],"pop":[-13742,-9393,-4162,-5030,173,1149,-610,-148],"hit":[-7526,8450,3239,-1744,-1450,2833,-1886,96]};
  const drift = SFX_KINDS.map((k) => { const { l } = samplesOf(sfxWav(k, SFX[k].def, 1, 0)), got = Array.from({ length: 8 }, (_, i) => l[Math.floor(((i + 0.5) * l.length) / 16)]); return { k, got, off: Math.max(...got.map((v, i) => Math.abs(v - (GOLDEN[k]?.[i] ?? 1e9)))) }; });
  check("the samples are within 2 sixteen-bit steps of the recorded ones", drift.every((d) => d.off <= 2), drift);
  const of = (kind: "whoosh" | "riser" | "pop" | "hit") => samplesOf(sfxWav(kind, SFX[kind].def, 1, 0)).l;
  const w = of("whoosh"), sweep = [crossings(w, 0.1, 0.2), crossings(w, 0.5, 0.6), crossings(w, 0.85, 0.95)];
  check("a whoosh sweeps: its energy moves up to the peak and back down", sweep[1] > 2 * sweep[0] && sweep[1] > 1.5 * sweep[2], sweep);
  const ri = of("riser").subarray(0, SFX.riser.def * 48000), climb = [0, 1, 2].map((i) => ({ db: level(ri, i / 3, (i + 1) / 3), hz: crossings(ri, i / 3, (i + 1) / 3) }));
  check("a riser rises: each third is louder and higher than the one before", climb[1].db > climb[0].db + 3 && climb[2].db > climb[1].db + 3 && climb[1].hz > climb[0].hz && climb[2].hz > climb[1].hz, climb);
  const po = of("pop");
  check("a pop is short: its second half is 20 dB under its first tenth", level(po, 0.5, 1) < level(po, 0, 0.1) - 20, [level(po, 0, 0.1), level(po, 0.5, 1)]);
  const h = of("hit"), low = new Float64Array(h.length), k = 1 - Math.exp((-2 * Math.PI * 200) / 48000);
  for (let i = 0, y = 0; i < h.length; i++) low[i] = y += k * (h[i] - y);
  check("a hit has a low body: most of its energy is under 200 Hz", level(low, 0, 1) > level(h, 0, 1) - 3, [level(low, 0, 1), level(h, 0, 1)]);

  // on the timeline, measured on the rendered mix
  const P = join(tmp, "sfx"), media = () => readdirSync(join(P, "media")).sort();
  api.create(P, { width: 64, height: 64, fps: 10 });
  await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", type: "color", color: "#000000", duration: 6 }]);
  const mixed = async (name: string) => { const out = join(tmp, name); await api.render(P, { out }); return pcmOf(out); };
  const landed: Dict[] = [];
  for (const kind of SFX_KINDS) {
    const r: any = await applyLatest(P, [{ op: "add_sound_effect", kind, at: 3 }]), x = await mixed(`sfx-${kind}.wav`), peak = loudestAt(x);
    const audible = x.findIndex((v) => Math.abs(v) > 0.003) / 48000;
    landed.push({ kind, off_ms: (peak.s - 3) * 1000, start: r.results[0].start, audible, after: kind === "riser" ? loudestAt(x.subarray(3.1 * 48000)).top / peak.top : 0 });
    await undoLatest(P);
  }
  check("each kind asked at 3 s is loudest within 10 ms of 3 s in the rendered mix, without align_sound; it starts its lead earlier, and a riser is 20 dB down 0.1 s after",
    landed.every((x) => Math.abs(x.off_ms) <= 10 && Math.abs(x.start - (3 - sfxLead(x.kind, SFX[x.kind as "pop"].def))) < 1e-6 && x.audible >= x.start - 0.002 && x.after < 0.1), landed);
  check("  undo takes the clip off again", (await api.info(P, "json")).timeline.tracks.every((t: any) => t.id !== "sfx" || !t.clips.length));

  for (const f of media()) rmSync(join(P, "media", f));
  const two: any = await applyLatest(P, [{ op: "add_sound_effect", kind: "pop", at: 1 }, { op: "add_sound_effect", kind: "pop", at: 2 }]);
  const tl = (await api.info(P, "json")).timeline, sfx = tl.tracks.find((t: any) => t.id === "sfx");
  check("the same request twice uses one file and one asset, on an audio track 'sfx' that does not duck", media().join() === "sfx-pop-120ms-v1.wav" && sfx.kind === "audio" && sfx.role === "sfx" && !sfx.duck
    && sfx.clips.length === 2 && sfx.clips[0].asset === sfx.clips[1].asset && two.results[0].path === two.results[1].path, { media: media(), sfx });
  await applyLatest(P, [{ op: "add_sound_effect", kind: "pop", at: 3, variation: 2 }]);
  check("  another variation is another file", media().join() === "sfx-pop-120ms-v1.wav,sfx-pop-120ms-v2.wav", media());
  const before = media().join();
  await applyLatest(P, [{ op: "add_sound_effect", kind: "hit", at: 1 }], { dryRun: true });
  const refused = await applyLatest(P, [{ op: "add_sound_effect", kind: "hit", at: 1 }, { op: "remove_clip", id: "nope" }]).then(() => "", (e: any) => e.code);
  check("a dry run or a refused batch leaves no file behind", refused === "not_found" && media().join() === before, { refused, media: media() });
  writeFileSync(join(P, "media", "sfx-riser-2000ms-v1.wav"), "not ours");
  const kept: any = await applyLatest(P, [{ op: "add_sound_effect", kind: "riser", at: 4 }]);
  check("  a file of the same name with other bytes is left as it is", kept.results[0].path === "media/sfx-riser-2000ms-v1-1.wav" && readFileSync(join(P, "media", "sfx-riser-2000ms-v1.wav"), "utf8") === "not ours", kept.results[0]);

  const why = (op: Dict) => applyLatest(P, [{ op: "add_sound_effect", ...op }], { dryRun: true }).then(() => ({ code: "applied" }) as any, (e: any) => ({ code: e.code, hint: e.hint }));
  const bad = [
    await why({ at: 1 }), await why({ kind: "boom", at: 1 }), await why({ kind: "pop" }), await why({ kind: "pop", at: 1, duration: 2 }), await why({ kind: "riser", at: 9, duration: 0.1 }),
    await why({ kind: "pop", at: 1, variation: 0 }), await why({ kind: "pop", at: 1, variation: 1.5 }), await why({ kind: "pop", at: 1, pitch: 13 }), await why({ kind: "pop", at: -1 }), await why({ kind: "pop", at: 1, gain: 2 }),
    await why({ kind: "pop", at: 1, track: "voice" }), await why({ kind: "pop", at: 1, track: "music" }), await why({ kind: "pop", at: 1, track: "main" }),
  ].map((x) => x.code);
  check("missing, unknown and out-of-range values and a speech, music or video track are refused", bad.join() === "missing_arg,bad_value,missing_arg,bad_value,bad_value,bad_value,bad_value,bad_value,bad_value,bad_arg,bad_value,bad_value,bad_value", bad);
  const early = await why({ kind: "riser", at: 1.5 }), short = await why({ kind: "whoosh", at: 0.05 });
  check("a time too early for the lead is out_of_range and the hint gives the earliest time and the length that fits; a pop or hit can sit at 0",
    early.code === "out_of_range" && early.hint.includes("at >= 2") && early.hint.includes("duration <= 1.5") && short.code === "out_of_range" && !short.hint.includes("duration")
    && (await why({ kind: "hit", at: 0 })).code === "applied" && (await why({ kind: "riser", at: 1.5, duration: 1.5 })).code === "applied", { early, short });

  // beside speech and music: what a voice clip does to the music does not reach the effect
  const V = join(tmp, "sfx-voice"), tone = join(tmp, "sfx-voice.wav");
  ff("-f", "lavfi", "-i", "sine=f=300:duration=4", "-af", "volume=0.5", "-ac", "2", "-ar", "48000", tone);
  api.create(V, { width: 64, height: 64, fps: 10 });
  await applyLatest(V, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", type: "color", color: "#000000", duration: 4 }, { op: "add_clip", track: "voice", src: tone }]);
  const render = async (name: string) => { await api.render(V, { out: join(tmp, name) }); return pcmOf(join(tmp, name)); };
  const alone = await render("sfx-voice-a.wav");
  await applyLatest(V, [{ op: "add_sound_effect", kind: "hit", at: 1 }]);
  const both = await render("sfx-voice-b.wav"), own = samplesOf(sfxWav("hit", 1, 1, 0));
  const off = Math.max(...Array.from({ length: 24000 }, (_, i) => Math.abs(both[48000 + i] - alone[48000 + i] - (own.l[i] + own.r[i]) / 65536)));
  check("under speech the effect is in the mix at its own level", off < 0.002, off);

  const C = join(tmp, "sfx-check");
  api.create(C, { width: 64, height: 64, fps: 10 });
  await applyLatest(C, [{ op: "add_clip", track: "main", type: "color", color: "#000000", duration: 8 }, ...SFX_KINDS.map((kind, i) => ({ op: "add_sound_effect", kind, at: 1.5 + 2 * i }))]);
  const audit: any = await api.audioCheck(C, {});
  check("audio_check finds no clipping, mono loss or cut-off in the four", !audit.findings.some((f: any) => ["clipping", "over", "mono_loss", "cut_off"].includes(f.type)), audit.findings);

  const cli = (...args: string[]) => JSON.parse(spawnSync(process.execPath, [join(import.meta.dir, "..", "src", "cli.ts"), ...args], { encoding: "utf8", cwd: tmp }).stdout);
  const heard = cli("sfx", "riser", "-o", join(tmp, "cli-riser.wav"), "--duration", "1500ms", "--variation", "4", "--pitch", "-2");
  check("agentcut sfx writes the effect to hear", heard.ok && heard.lands_at === 1.5 && readFileSync(heard.path).equals(sfxWav("riser", 1.5, 4, -2)), heard);
  const refusedCli = [cli("sfx", "boom", "-o", "x.wav"), cli("sfx", "pop"), cli("sfx", "pop", "-o", join(P, "project.json"), "-p", P)].map((x) => x.error?.code);
  check("  and refuses an unknown kind, a missing output and a project file as output", refusedCli[0] === "bad_value" && refusedCli[1] === "missing_input" && !!refusedCli[2] && !existsSync(join(tmp, "x.wav")), refusedCli);
  const found = ["sound effect", "whoosh", "swoosh", "riser"].map((search) => Object.keys(api.opsDoc({ search }))[0]);
  check("an op search for sound effect, whoosh, swoosh or riser puts add_sound_effect first", found.every((n) => n === "add_sound_effect"), found);
}

console.log("where a stretch was cut out, the sound does not click");
{
  // 200 Hz (5 ms a period) with a 3 kHz marker from 2 s to 3 s: removing 2..3.00125 takes the marker out and leaves the two ends a quarter period apart
  const src = join(m, "joins.wav");
  ff("-f", "lavfi", "-i", "aevalsrc=exprs='if(between(t\\,2\\,2.9999)\\,0.4*sin(2*PI*3000*t)\\,0.4*sin(2*PI*200*t))':s=48000:d=8", "-c:a", "pcm_f32le", src);
  let n = 0;
  const project = async (ops: Dict[]) => {
    const dir = join(tmp, `joins-${++n}`);
    api.create(dir, { width: 64, height: 64, fps: 100 });
    await applyLatest(dir, [{ op: "set_settings", loudness: null }, ...ops]);
    return dir;
  };
  const mix = async (dir: string, o: Dict = {}) => { const out = join(tmp, `joins-${++n}.wav`); await api.render(dir, { out, ...o }); return pcmOf(out); };
  const add = { op: "add_clip", track: "voice", src, id: "a", duration: 5 };
  const cut = { op: "remove_range", id: "a", start: 2, end: 3.00125 };
  /** the largest second difference of [a, b) in samples: what a click is */
  const click = (x: Float32Array, a: number, b: number) => { let worst = 0; for (let i = Math.max(1, a); i < Math.min(b, x.length - 1); i++) worst = Math.max(worst, Math.abs(x[i + 1] - 2 * x[i] + x[i - 1])); return worst; };
  const diff = (x: Float32Array, y: Float32Array, a: number, b: number) => { let worst = 0; for (let i = a; i < b; i++) worst = Math.max(worst, Math.abs(x[i] - y[i])); return worst; };

  const whole = await mix(await project([{ ...add, duration: 6 }]));
  const own = click(whole, 4800, 90000);
  const dir = await project([add, cut]), got = await mix(dir);
  check("remove_range: the join is as smooth as the tone itself, where a hard cut steps by its whole amplitude", click(got, 95000, 97000) < 2 * own, { at: click(got, 95000, 97000) / own });
  check("  no clip moves and no sample shifts: the tone before the join and after it is the file's, to the sample",
    diff(got, whole, 4800, 96000 - 241) < 1e-4 && got.length === 191940 && Math.max(...Array.from({ length: 4000 }, (_, i) => Math.abs(got[96240 + i] - whole[144060 + 240 + i]))) < 1e-4,
    { before: diff(got, whole, 4800, 96000 - 241), length: got.length });
  check("  and nothing of the removed stretch is read", click(got, 95000, 97000) < 2 * own && Math.max(...Array.from(got.subarray(95000, 97000), Math.abs)) <= Math.max(...Array.from(whole.subarray(4800, 9600), Math.abs)) + 1e-4);

  const split = await mix(await project([add, { op: "split_clip", id: "a", at: 2 }]));
  check("a plain split skips nothing, so it is not faded", diff(split, whole, 0, 5 * 48000 - 100) < 1e-4, diff(split, whole, 0, 5 * 48000 - 100));
  const faded = await mix(await project([add, cut, { op: "update_clip", id: "a", set: { fade_out: 0.5 } }]));
  check("a fade the person set on a side wins over the join's", Math.abs(faded[84060]) < 0.6 * Math.abs(got[84060]) && click(faded, 95000, 97000) < 2 * own, [faded[84060], got[84060]]);

  // close cuts, pieces shorter than two fades and than one
  const many = await mix(await project([add, { op: "remove_range", id: "a", start: 4, end: 4.00125 }, { op: "remove_range", id: "aud1", start: 4.00625, end: 4.0075 }, { op: "remove_range", id: "aud2", start: 4.02, end: 4.02125 }]));
  check("close cuts and pieces shorter than the fades leave no click", click(many, 190000, 195000) < 3 * own, click(many, 190000, 195000) / own);

  // detached audio and a compound go the same way
  const pic = { op: "add_clip", track: "main", src: join(m, "joins.mp4"), id: "v", duration: 5 };
  ff("-f", "lavfi", "-i", "color=c=black:size=64x64:rate=100:duration=8", "-i", src, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "flac", "-strict", "-2", join(m, "joins.mp4"));
  const vcut = { op: "remove_range", id: "v", start: 2, end: 3.00125 };
  for (const [name, ops] of [
    ["a video's own sound", [pic, vcut]],
    ["detached audio", [pic, { op: "detach_audio", id: "v" }, vcut]],
    ["denoised sound", [pic, vcut, { op: "update_clip", id: "v", set: { denoise: true } }, { op: "update_clip", id: "vid1", set: { denoise: true } }]],
    ["a cut inside a compound", [pic, vcut, { op: "make_compound", ids: ["v", "vid1"], id: "cmp" }]],
  ] as [string, Dict[]][]) {
    const x = await mix(await project(ops));
    check(`${name}: the join does not click`, click(x, 95000, 97000) < 2 * own && rms(src, 0.5, 1) > -20, click(x, 95000, 97000) / own);
  }
  const part = await mix(dir, { start: 1.9, duration: 0.3 });
  check("a mix of just the range round the join has the whole mix's samples", diff(part, got.subarray(91200), 0, part.length - 100) < 1e-4, diff(part, got.subarray(91200), 0, part.length - 100));

  /** how much of a `hz` tone [a, b) holds: the marker's is 0.4 where it is read */
  const tone = (x: Float32Array, a: number, b: number, hz: number) => { let re = 0, im = 0; for (let i = a; i < b; i++) { re += x[i] * Math.cos(2 * Math.PI * hz * i / 48000); im += x[i] * Math.sin(2 * Math.PI * hz * i / 48000); } return 2 * Math.hypot(re, im) / (b - a); };
  // slowing down, atempo leaves single samples of its own (about 30 times the tone); a hard step is over 1000 times
  for (const speed of [0.5, 1.5, 2]) {
    // the piece before the join plays the file up to 2 s: 2/speed seconds of timeline
    const at = 2 / speed, x = await mix(await project([{ ...add, speed, duration: 5 / speed }, { op: "remove_range", id: "a", start: at, end: at + 1.00125 / speed }]));
    const j = Math.round(at * 48000), high = tone(x, j - 2400, j + 2400, 3000);
    check(`speed ${speed}: no click at the join, and the removed sound is not read to fill the end`, click(x, j - 1000, j + 1000) < (speed < 1 ? 60 : 3) * own && high < 0.02, { click: click(x, j - 1000, j + 1000) / own, high });
  }

  const out = join(tmp, "joins.fcpxml");
  const hand: any = await api.exportTimeline(dir, { out });
  check("the plain hand-off keeps the hard cut and says the fades are not carried", hand.approximated.some((a: any) => a.type === "join_fade" && a.id === "a"), hand.approximated);
  const baked: any = await api.exportTimeline(dir, { out: join(tmp, "joins-baked.fcpxml"), bake: true });
  const sounds = baked.baked.filter((f: any) => f.file.endsWith(".wav")).map((f: any) => pcmOf(isAbsolute(f.file) ? f.file : join(tmp, f.file)));
  check("  bake=true renders the sound of both sides, faded as the render fades it", !baked.approximated.some((a: any) => a.type === "join_fade") && sounds.length === 2
    && sounds.every((x: Float32Array) => click(x, 1, x.length - 1) < 2 * own), { baked: baked.baked, approximated: baked.approximated, clicks: sounds.map((x: Float32Array) => click(x, 1, x.length - 1) / own) });
}

const el = ((performance.now() - t0) / 1000).toFixed(1);
if (!process.argv.includes("--keep")) await removeTmp(tmp);
if (failures()) { console.log(`\n${failures()} check(s) FAILED in ${el}s`); process.exit(1); }
console.log(`\nOK - all audio checks passed in ${el}s`);
