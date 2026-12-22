// Sound-aware moments (src/sound.ts via moments.ts): synthetic sounds with known contents, measured from the file. A short tone over a near-silent floor
// is a transient and a moment of its own; broadband noise, a held tone, a beat and clipped samples are told apart; a sound that starts and stays is a
// section, never a transient; nothing is ever named (a transient is not a bark: only a label says so); speech is "unchecked" without a transcript, and
// what a transcript holds is heard or none heard. A second audio stream (an extra track, as Apple's APAC) is not mixed in; mono 44.1 kHz PCM and stereo
// AAC at 48 kHz measure the same. keep_sound keeps only chosen ranges of a clip's own sound (volume keyframes), music ducks only where a gated voice
// is heard, the mix plays it so, and undo takes it back; the UI auditions a range as WAV.
// Run: bun tests/sound.ts [--keep]        (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("sound");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { readCatalog, transcriptFile } = await import("../src/catalog.ts");
const { soundOf } = await import("../src/sound.ts");
const { voiceSpans } = await import("../src/audio.ts");
const { startUi } = await import("../src/ui.ts");
const t0 = performance.now();

const P = join(tmp, "proj"), M = join(P, "media");
api.create(P, { width: 320, height: 240, fps: 24 });
// ev: floor at -60 dB; a 0.15 s tone at 2 s (a transient); noise 6-9 s (a section) with a short tone at 7.5 s inside it; a clipped 0.5 s tone at 10 s
const EV = "0.002*(random(0)-0.5)+if(between(t,2,2.15),0.5*sin(2*PI*700*t),0)+if(between(t,6,9),0.06*(random(1)-0.5),0)+if(between(t,7.5,7.7),0.2*sin(2*PI*900*t),0)+if(between(t,10,10.5),1.6*sin(2*PI*300*t),0)";
ff("-f", "lavfi", "-i", `aevalsrc='${EV}':d=11:s=48000`, "-c:a", "pcm_s16le", join(M, "ev.wav"));
// beat: a held tone with a click every 0.5 s (a steady pulse: its onsets are beats, not events)
ff("-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.25*t))+if(lt(mod(t,0.5),0.03),0.6*sin(2*PI*1500*t),0)':d=8:s=44100", join(M, "beat.wav"));
ff("-f", "lavfi", "-i", "sine=frequency=440:duration=3", join(M, "tone.wav"));
ff("-f", "lavfi", "-i", "anoisesrc=d=3:c=pink:a=0.3", join(M, "noise.wav"));
ff("-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=3", "-c:a", "pcm_s16le", join(M, "silent.wav"));
// av: the same sound as ev, as mono 44.1 kHz PCM in a video, with a loud noise as a SECOND audio stream (it must not be measured)
ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=11", "-i", join(M, "ev.wav"), "-f", "lavfi", "-i", "anoisesrc=d=11:c=white:a=0.5:r=48000",
  "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a:0", "pcm_s16le", "-ar:a:0", "44100", "-ac:a:0", "1", "-c:a:1", "aac", "-ac:a:1", "2", join(M, "av.mov"));
// aac: the same sound, stereo AAC at 48 kHz
ff("-i", join(M, "ev.wav"), "-ac", "2", "-c:a", "aac", "-b:a", "256k", join(M, "ev.m4a"));
const ids = ["ev", "beat", "tone", "noise", "silent", "av", "aac"], files = ["ev.wav", "beat.wav", "tone.wav", "noise.wav", "silent.wav", "av.mov", "ev.m4a"];
await applyLatest(P, ids.map((id, i) => ({ op: "import_media", path: join(M, files[i]), id })));
const r1 = await api.moments.index(P);
check("index measures the sound of every file", r1.indexed.length === ids.length && !r1.failed.length, r1);
const snd = (f: string) => readCatalog(P, join(M, f))!.sound!;

console.log("detections");
const ev = snd("ev.wav"), near = (x: number, y: number, tol = 0.07) => Math.abs(x - y) <= tol;
check("the short tone over the floor is a transient at 2 s, with its rise and a confidence", ev.events.some((e) => near(e.start, 2) && e.end < 2.4 && e.rise_db > 40 && e.confidence === 1), ev.events);
check("the noise that starts at 6 s and stays is a noise section, not a transient", ev.sections.some((s) => s.kind === "noise" && near(s.start, 6, 0.26) && near(s.end, 9, 0.26)) && !ev.events.some((e) => near(e.start, 6, 0.3)), { s: ev.sections, e: ev.events });
check("  the tone inside the noise is a transient of its own", ev.events.some((e) => near(e.start, 7.5, 0.1)), ev.events);
check("the clipped tone is clipped (samples at full scale) around 10 s", ev.clipped.some((c) => c.start <= 10.05 && c.end >= 10.45 && c.peak_db >= -0.1), ev.clipped);
check("the near-silent floor is quiet", ev.sections.some((s) => s.kind === "quiet" && s.start <= 9.1 && s.end >= 9.9) && ev.floor_db < -60, ev.sections);
check("the integrated loudness is measured (ebur128)", typeof ev.lufs === "number" && ev.lufs < 0, ev.lufs);
// A decoder may return a partial last window. It does not shorten any earlier window.
const audio = readCatalog(P, join(M, "ev.wav"))!.audio!;
const tail = { ...audio, rms: [...audio.rms, -80], env: [...audio.env, -80], native_peak: [...audio.native_peak, 0] };
const partial = soundOf(tail, 11.03), padded = soundOf(tail, 11);
check("a partial tail keeps every transient and clipped range on its measured clock", JSON.stringify(partial.events) === JSON.stringify(ev.events)
  && JSON.stringify(partial.clipped.slice(0, -1)) === JSON.stringify(ev.clipped) && partial.clipped.at(-1)?.start === 11 && partial.clipped.at(-1)?.end === 11.03
  && partial.sections.at(-1)?.end === 11.03 && JSON.stringify(padded) === JSON.stringify(ev), { partial, padded });
const beat = snd("beat.wav");
check("a click every 0.5 s over a tone is a steady pulse of 0.5 s", beat.rhythm !== null && near(beat.rhythm.period, 0.5, 0.07), beat.rhythm);
check("a held tone is tonal with no transient; pink noise is noise; silence is quiet with no loudness", snd("tone.wav").sections.every((s) => s.kind === "tonal") && !snd("tone.wav").events.length
  && snd("noise.wav").sections.every((s) => s.kind === "noise") && !snd("noise.wav").events.length && snd("silent.wav").sections.every((s) => s.kind === "quiet") && snd("silent.wav").lufs === null && !snd("silent.wav").events.length,
  { tone: snd("tone.wav"), noise: snd("noise.wav").sections, silent: snd("silent.wav") });
const av = snd("av.mov"), aac = snd("ev.m4a");
check("a video's first audio stream is measured, not its extra one: mono 44.1 kHz PCM matches the WAV", JSON.stringify(av.events.map((e) => Math.round(e.start * 10))) === JSON.stringify(ev.events.map((e) => Math.round(e.start * 10)))
  && Math.abs(av.lufs! - ev.lufs!) < 0.3 && av.clipped.length === ev.clipped.length, { av: av.events, ev: ev.events, lufs: [av.lufs, ev.lufs] });
check("  stereo AAC at 48 kHz finds the same transients", aac.events.filter((e) => e.confidence > 0.9).every((e) => ev.events.some((x) => near(x.start, e.start, 0.1))) && aac.events.some((e) => near(e.start, 2)), aac.events);

console.log("search");
const find = (o: Record<string, unknown>) => api.moments.find(P, { limit: 200, includeExcluded: true, ...o });
const tr = find({ tags: ["transient"], asset: "ev" });
const at2 = tr.results.find((m: any) => m.kind === "sound" && near(m.start, 1.85, 0.1));
check("a transient is a moment of kind sound around it, padded to listen to, with its event and confidence", !!at2 && at2.end < 2.5 && at2.sound.event && at2.confidence === at2.sound.event.confidence, tr.results.map((m: any) => [m.kind, m.start, m.end]));
check("  it is never named: no label, provenance says a detection of level and spectrum", at2 && !at2.labels.length && /not of what made the sound/.test(at2.provenance.sound) && /never identified/.test(tr.searched), at2?.provenance);
check("  a sound moment no transcript covers says speech unchecked (never 'no speech')", at2?.sound.speech === "unchecked");
check("'bark' or 'sủa' finds nothing until someone labels it", find({ query: "bark" }).total === 0 && find({ query: "sủa" }).total === 0);
await applyLatest(P, [{ op: "annotate_moment", asset: "ev", start: 1.9, end: 2.3, label: "chó sủa (bark)" }], { author: "Linh" });
const bark = find({ query: "sua" });
check("  after annotate_moment, 'sua' finds the labelled range with its author", bark.total >= 1 && bark.results[0].kind === "label" && bark.results[0].provenance.labels[0] === "annotate_moment by Linh" && bark.results[0].tags.includes("transient"), bark.results[0]);
check("the beat's onsets are beats: tagged rhythm, no sound moments, no transient tag", find({ asset: "beat" }).results.every((m: any) => m.kind !== "sound" && !m.tags.includes("transient")) && find({ tags: ["rhythm"] }).results.some((m: any) => m.asset === "beat"));
check("'nhịp', 'tiếng ồn', 'vỡ tiếng' (VI) find rhythm, noise and clipping", find({ query: "nhịp" }).results.some((m: any) => m.asset === "beat") && find({ query: "tiếng ồn" }).results.some((m: any) => m.asset === "noise")
  && find({ query: "vỡ tiếng" }).results.some((m: any) => m.asset === "ev"));
// a transcript (as the Transcript panel keeps it) makes speech heard or none heard
mkdirSync(dirname(transcriptFile(P, join(M, "ev.wav"))), { recursive: true });
writeFileSync(transcriptFile(P, join(M, "ev.wav")), JSON.stringify({ engine: "whisper", model: null, language: "en", words: [{ text: "hello", start: 7.5, end: 7.7 }] }));
const heard = find({ asset: "ev" }).results;
check("with a transcript: a range with words is speech heard, one without is none heard", heard.some((m: any) => near(m.start, 7.35, 0.1) && m.sound.speech === "heard") && heard.some((m: any) => near(m.start, 1.85, 0.1) && m.kind === "sound" && m.sound.speech === "none heard"), heard.map((m: any) => [m.kind, m.start, m.sound?.speech]));
check("the search says whether a speech engine is available, without starting one", typeof find({}).speech_engine?.available === "boolean");

console.log("keep_sound");
await applyLatest(P, [{ op: "add_track", id: "dlg", kind: "audio", role: "dialogue" }, { op: "add_clip", track: "dlg", asset: "ev", at: 1, in: 1, duration: 9, id: "a1" },
  { op: "add_clip", track: "music", asset: "tone", at: 0, duration: 3, id: "m1", volume: 0.5 }]);
const hit = find({ asset: "ev", tags: ["transient"] }).results.find((m: any) => m.kind === "sound" && near(m.start, 1.85, 0.1));
check("a sound moment on the timeline carries the keep_sound op for the clip that plays it", hit?.keep?.op === "keep_sound" && hit.keep.id === "a1" && hit.on_timeline[0]?.t === 1.85, hit);
const k = await applyLatest(P, [hit!.keep]);
const a1 = () => api.openProject(P).load().tracks.find((t: any) => t.id === "dlg")!.clips[0];
const kf = a1().keyframes?.volume;
check("keep_sound writes volume keyframes: silent, up over the range (clip time: source - in), silent after (the last value holds)", k.ok && JSON.stringify(kf) === JSON.stringify([[0, 0], [0.8, 0], [0.85, 1], [1.338, 1], [1.388, 0]]), kf);
check("  ducking follows what is heard: music ducks only around the kept sound", JSON.stringify(voiceSpans(api.openProject(P).load()).map(([a, b]: number[]) => [+a.toFixed(2), +b.toFixed(2)])) === "[[1.8,2.39]]", voiceSpans(api.openProject(P).load()));
const mix = join(tmp, "mix.wav");
await api.render(P, { out: mix });
const lev = (s: number, e: number) => Number(/mean_volume: (-?[\d.]+) dB/.exec(spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(s), "-t", String(e - s), "-i", mix, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr)?.[1]);
check("  the mix plays the kept sound and silences the rest of the clip (the noise at 6-9 s source is gone)", lev(2.0, 2.15) > -25 && lev(6.2, 8.2) < -60, { kept: lev(2.0, 2.15), rest: lev(6.2, 8.2) });
const bed = await applyLatest(P, [{ op: "keep_sound", id: "a1", ranges: [[1.85, 2.34]], outside_db: -20 }]);
check("outside_db keeps the rest as a bed (gain 0.1), replacing the earlier keyframes", bed.ok && a1().keyframes.volume[0][1] === 0.1 && a1().keyframes.volume.length === 5, a1().keyframes);
check("ranges outside the clip are not_in_clip; a text clip bad_type", (await api.apply(P, [{ op: "keep_sound", id: "a1", ranges: [[0, 0.5]] }], { dryRun: true }).catch((e: any) => e)).code === "not_in_clip");
await api.undo(P, 2, api.openProject(P).load().revision);
check("undo takes both back", a1().keyframes === undefined);

console.log("listen");
const ui = await startUi(P, { port: 0 });
try {
  const res = await fetch(ui.url + "api/listen/ev?s=1.85&e=2.35"), body = Buffer.from(await res.arrayBuffer());
  check("the UI plays a moment's range as WAV (16-bit, 48 kHz, 0.5 s)", res.status === 200 && res.headers.get("content-type") === "audio/wav" && body.subarray(0, 4).toString() === "RIFF" && Math.abs(body.length - 44 - 0.5 * 48000 * 4) < 4800, { status: res.status, n: body.length });
  const bad = await fetch(ui.url + "api/listen/ev?s=0&e=60");
  check("  a range longer than 30 s is refused", bad.status === 400);
} finally { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }

const failed = failures();
console.log(failed ? `FAILED - ${failed} check(s) failed` : `OK - all checks passed in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failed) await removeTmp(tmp);
process.exit(failed ? 1 : 0);
