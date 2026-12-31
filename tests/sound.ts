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

console.log("align_sound: the hit, not the file start, lands on the moment (measured on the rendered mix)");
{
  const H = join(tmp, "hit"), hm = join(H, "media");
  api.create(H, { width: 320, height: 240, fps: 60 });
  // a hit: a decaying 1 kHz burst that starts `lead` s into its file, over silence
  const burst = (lead: number, at = "", amp = 0.8) => `if(gte(t,${lead}),${amp}*sin(2*PI*1000*(t-${lead}))*exp(-30*(t-${lead})),0)${at}`;
  const make = (name: string, expr: string, d = 1.5) => { const f = join(hm, name); ff("-f", "lavfi", "-i", `aevalsrc='${expr}':d=${d}:s=48000`, "-c:a", "pcm_s16le", f); return f; };
  mkdirSync(hm, { recursive: true });
  const b0 = make("lead0.wav", burst(0)), b37 = make("lead37.wav", burst(0.037)), b400 = make("lead400.wav", burst(0.4));
  // two hits: a tick at 0.1 s (26 dB under the second: not a clear one) and clear hits at 0.6 and 1.6 s
  const two = make("two.wav", `${burst(0.1, "", 0.04)}+${burst(0.6)}+${burst(1.6)}`, 2.5);
  // a whoosh: noise swelling over 0.6 s to its loudest at 0.6 s, then gone
  const whoosh = make("whoosh.wav", "(random(0)-0.5)*if(lt(t,0.6),exp(9*(t-0.6)),exp(-40*(t-0.6)))");
  const flat: [string, string][] = [["a steady tone", make("tone.wav", "0.3*sin(2*PI*440*t)", 3)], ["a steady tone after silence", make("late-tone.wav", "if(gte(t,0.3),0.3*sin(2*PI*440*t),0)", 1.2)],
    ["steady noise", make("noise.wav", "0.2*(random(1)-0.5)", 3)], ["silence", make("silent.wav", "0", 2)], ["a music bed", make("bed.wav", "0.2*sin(2*PI*220*t)*(0.7+0.3*sin(2*PI*0.5*t))", 4)]];
  const clips = () => api.openProject(H).load().tracks.flatMap((t: any) => t.clips), one = (id: string) => clips().find((c: any) => c.id === id);
  /** the onsets of the rendered mix: each first ms at half the peak or more after 100 ms under it */
  const rendered = async () => {
    const out = join(tmp, "hit-mix.wav");
    await api.render(H, { out });
    const r = spawnSync("ffmpeg", ["-v", "error", "-i", out, "-af", "pan=mono|c0=c0", "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 28 });
    const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    const at: number[] = [];
    let last = -1e9;
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) >= peak / 2) { if (i - last > 4800) at.push(i / 48000); last = i; }
    return at;
  };
  await applyLatest(H, [{ op: "update_track", id: "music", set: { duck: 0 } }, { op: "add_clip", track: "main", type: "color", color: "black", duration: 8 }]);
  const revision = () => api.openProject(H).load().revision;
  for (const [label, src, clip, want] of [["no lead", b0, {}, 0], ["a 37 ms lead", b37, {}, 0.037], ["a 400 ms lead", b400, {}, 0.4],
    ["a trimmed clip (in 0.3: the tick and the file start are cut off)", two, { in: 0.3 }, 0.3], ["a clip at speed 2 (the time stretch itself moves the hit, so the lead is near 0.4 / 2, not exactly it)", b400, { speed: 2 }, 0.2]] as const) {
    await applyLatest(H, [{ op: "add_clip", track: "music", src, at: 1, id: "h1", ...clip }]);
    const res = (await applyLatest(H, [{ op: "align_sound", id: "h1", to: 3 }])).results[0] as any;
    const got = await rendered();
    check(`${label}: the hit is in the mix at 3 s (${got[0]?.toFixed(4)}), lead ${res.lead}, start ${res.start}`,
      Math.abs(got[0] - 3) < 0.005 && Math.abs(res.lead - want) < ("speed" in clip ? 0.02 : 0.004) && Math.abs(res.start - (3 - res.lead)) < 0.001 && res.hit_at === 3 && res.peak_db < 0 && res.peak_db > -7 && Math.abs(one("h1").start - res.start) < 1e-6, { res, got });
    await api.undo(H, 1, revision());
    check(`  one undo step puts it back at 1 s`, one("h1").start === 1);
    await api.undo(H, 1, revision());
  }
  await applyLatest(H, [{ op: "add_clip", track: "music", src: two, at: 0, id: "h2" }]);
  let res = (await applyLatest(H, [{ op: "align_sound", id: "h2", to: "00:03" }])).results[0] as any;
  check("with several hits the first clear one counts (the faint tick does not); the others are listed where they now are", Math.abs(res.lead - 0.6) < 0.004 && res.other_hits.length === 1 && Math.abs(res.other_hits[0] - 4) < 0.004, res);
  res = (await applyLatest(H, [{ op: "align_sound", id: "h2", to: 3, range: [1.2, 2.2] }])).results[0] as any;
  check("range (source seconds) picks the hit", Math.abs(res.lead - 1.6) < 0.004 && Math.abs(res.start - 1.4) < 0.004, res);
  res = (await applyLatest(H, [{ op: "align_sound", id: "h2", to: "end-2" }])).results[0] as any;
  check("to accepts end-2", Math.abs(res.hit_at - 6) < 1e-6, res);
  await applyLatest(H, [{ op: "remove_clip", id: "h2" }, { op: "add_clip", track: "music", src: whoosh, at: 0, id: "w" }]);
  res = (await applyLatest(H, [{ op: "align_sound", id: "w", to: 2 }])).results[0] as any;
  check("a whoosh's hit is where it nears its loudest, not where it starts to swell", res.lead > 0.5 && res.lead <= 0.61, res);
  await applyLatest(H, [{ op: "remove_clip", id: "w" }]);
  const code = async (op: Record<string, unknown>) => api.apply(H, [op], { dryRun: true }).then(() => "ok", (e: any) => `${e.code}|${e.hint ?? ""}|${e.message}`);
  for (const [label, src] of flat) {
    await applyLatest(H, [{ op: "add_clip", track: "music", src, at: 0, id: "f" }]);
    const c = await code({ op: "align_sound", id: "f", to: 3 });
    check(`${label} has no clear hit: refused with a reason`, /no_hit\|.+/.test(c), c);
    await applyLatest(H, [{ op: "remove_clip", id: "f" }]);
  }
  // near 0: the lead is silence, so it is trimmed off instead
  await applyLatest(H, [{ op: "add_clip", track: "music", src: b400, at: 2, id: "n" }]);
  res = (await applyLatest(H, [{ op: "align_sound", id: "n", to: 0.1 }])).results[0] as any;
  const trimmed = one("n"), got = await rendered();
  check("a hit asked before its lead: the silent head is trimmed (in 0.3, start 0) and the hit is at 0.1 s", trimmed.start === 0 && Math.abs(trimmed.in - 0.3) < 0.004 && Math.abs(trimmed.duration - 1.2) < 0.004 && Math.abs(res.trimmed - 0.3) < 0.004 && Math.abs(got[0] - 0.1) < 0.005, { res, trimmed, got });
  await applyLatest(H, [{ op: "add_clip", track: "voice", src: b400, at: 2, speed: 2, id: "s2" }]);
  const s2 = (await applyLatest(H, [{ op: "align_sound", id: "s2", to: 0.05 }])).results[0] as any;
  await applyLatest(H, [{ op: "update_clip", id: "n", set: { muted: true } }]);
  const sped = await rendered();
  check("  the same at speed 2: the head is cut and the stretched hit is still at 0.05 s in the mix", one("s2").start === 0 && s2.trimmed > 0.1 && Math.abs(sped[0] - 0.05) < 0.005, { s2, sped });
  await applyLatest(H, [{ op: "remove_clip", id: "s2" }, { op: "update_clip", id: "n", set: { muted: false } }]);
  // at half speed the estimate `lead - cut` is 10 ms off what is then played: the trimmed clip's own measure decides
  await applyLatest(H, [{ op: "update_clip", id: "n", set: { muted: true } }, { op: "add_clip", track: "voice", src: b400, at: 2, speed: 0.5, id: "s5" }]);
  const s5 = (await applyLatest(H, [{ op: "align_sound", id: "s5", to: 0.2 }])).results[0] as any;
  const slowed = await rendered();
  check("  at speed 0.5 the cut clip is measured again: the hit is at 0.2 s in the mix", Math.abs(slowed[0] - 0.2) < 0.005 && Math.abs(s5.hit_at - 0.2) < 0.001, { s5, slowed });
  await applyLatest(H, [{ op: "remove_clip", id: "s5" }]);
  // a 44.1 kHz file, pitched: measured in the order the mix filters it
  const low = join(hm, "lead400-44k.wav");
  ff("-f", "lavfi", "-i", `aevalsrc='${burst(0.4)}':d=1.5:s=44100`, "-c:a", "pcm_s16le", low);
  await applyLatest(H, [{ op: "add_clip", track: "voice", src: low, at: 2, pitch: 5, id: "p5" }]);
  await applyLatest(H, [{ op: "align_sound", id: "p5", to: 3 }]);
  const pitched = await rendered();
  check("  a pitched 44.1 kHz file: the hit is at 3 s in the mix", Math.abs(pitched[0] - 3) < 0.005, pitched);
  await applyLatest(H, [{ op: "remove_clip", id: "p5" }, { op: "update_clip", id: "n", set: { muted: false } }]);
  await applyLatest(H, [{ op: "split_clip", id: "n", at: 0.5 }]);
  check("  a later split keeps the source in step", Math.abs(clips().filter((c: any) => c.asset === trimmed.asset).at(-1).in - 0.8) < 0.004, clips());
  await applyLatest(H, [{ op: "add_clip", track: "voice", src: two, at: 2, id: "t" }]);
  const loud = await code({ op: "align_sound", id: "t", to: 0.2 });
  check("a head with sound in it is not cut off: refused, with the earliest moment in the hint", /^out_of_range\|.*0\.5/.test(loud), loud);
  // clips the op refuses, each with a hint
  await applyLatest(H, [{ op: "add_track", id: "mag", kind: "audio", magnetic: true }, { op: "add_clip", track: "mag", src: b400, id: "g" },
    { op: "add_clip", track: "voice", src: b400, at: 5, reverse: true, id: "rv" }, { op: "add_clip", track: "voice", src: b400, at: 7, loop: true, duration: 3, id: "lp" }]);
  for (const [id, want] of [["g", "magnetic"], ["rv", "unsupported"], ["lp", "unsupported"], [clips()[0].id, "bad_type"]]) {
    const c = await code({ op: "align_sound", id, to: 3 });
    check(`align_sound on '${id}' is ${want} with a hint`, c.startsWith(`${want}|`) && !c.startsWith(`${want}||`), c);
  }
  await applyLatest(H, [{ op: "update_track", id: "voice", set: { locked: true } }]);
  check("a clip on a locked track is refused (locked)", (await code({ op: "align_sound", id: "t", to: 4 })).startsWith("locked|"));
  await applyLatest(H, [{ op: "update_track", id: "voice", set: { locked: false } }, { op: "add_clip", track: "music", src: b400, attach_to: clips()[0].id, offset: 1, id: "at" }]);
  await applyLatest(H, [{ op: "align_sound", id: "at", to: 3 }]);
  check("an attached clip moves by its offset and stays attached", one("at").attach_to === clips()[0].id && Math.abs(one("at").offset - 2.6) < 0.004, one("at"));
  check("a negative or missing time is refused", !(await code({ op: "align_sound", id: "at", to: -1 })).startsWith("ok") && (await code({ op: "align_sound", id: "at" })).startsWith("missing_arg|"));
}

console.log("listen");
const ui = await startUi(P, { port: 0 });
try {
  const res = await fetch(ui.url + "api/listen/ev?s=1.85&e=2.35"), body = Buffer.from(await res.arrayBuffer());
  check("the UI plays a moment's range as WAV (16-bit, 48 kHz, 0.5 s)", res.status === 200 && res.headers.get("content-type") === "audio/wav" && body.subarray(0, 4).toString() === "RIFF" && Math.abs(body.length - 44 - 0.5 * 48000 * 4) < 4800, { status: res.status, n: body.length });
  const pcm = async (q: string) => Buffer.from(await (await fetch(ui.url + "api/listen/ev?" + q)).arrayBuffer()).subarray(-Math.round(0.25 * 48000 * 4));
  const two = await fetch(ui.url + "api/listen/ev?s=1.85&e=2.35&s=3&e=3.25"), joined = Buffer.from(await two.arrayBuffer());
  check("  several ranges play one after the other, as a cut between them would sound", two.status === 200 && Math.abs(joined.length - 44 - 0.75 * 48000 * 4) < 4800 && joined.subarray(-Math.round(0.25 * 48000 * 4)).equals(await pcm("s=3&e=3.25")), { status: two.status, n: joined.length });
  const bad = await fetch(ui.url + "api/listen/ev?s=0&e=60");
  check("  a range longer than 30 s is refused", bad.status === 400);
  const long = await fetch(ui.url + "api/listen/ev?s=0&e=20&s=30&e=50"), unpaired = await fetch(ui.url + "api/listen/ev?s=0&e=1&s=2");
  check("  as are ranges that are longer than that together, and a start with no end", long.status === 400 && unpaired.status === 400, [long.status, unpaired.status]);
} finally { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }

{ // a range is heard as the mix has it: a sound that starts late in its file, or has a hole in its timestamps, keeps that time as silence
  const C = join(tmp, "clock"), CM = join(C, "media");
  api.create(C, { width: 320, height: 240, fps: 24 });
  const tone = (file: string, delay: number, af: string[]) => { ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:duration=6", "-itsoffset", String(delay), "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,0,1)+between(t,2.5,4))':s=48000:d=4", ...af, "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", join(CM, file)); return join(CM, file); };
  // late: heard in [2,3] and [4.5,6]. holed: 2 s of nothing from 2 s of the stream on, so its second stretch is heard in [4.5,6]
  const ts = join(CM, "late.ts");
  ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:duration=6", "-itsoffset", "2", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*between(t,1,2)':s=48000:d=4", "-pix_fmt", "yuv420p", ts);
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:a", "libmp3lame", join(CM, "tone.mp3"));
  ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:duration=6", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*between(t,3.5,4)':s=48000:d=6", "-c:v", "mpeg2video", "-c:a", "mp2", join(CM, "tone.mpg"));
  await applyLatest(C, [{ op: "import_media", path: ts, id: "ts" }, { op: "import_media", path: join(CM, "tone.mp3"), id: "mp3" }, { op: "import_media", path: join(CM, "tone.mpg"), id: "mpg" }]);
  await applyLatest(C, [{ op: "import_media", path: tone("late.mov", 2, []), id: "late" }, { op: "import_media", path: tone("holed.mkv", 0, ["-af", "asetpts=PTS+gte(T\\,2)*2/TB"]), id: "holed" }]);
  const ui = await startUi(C, { port: 0 });
  try {
    /** what a listen request plays: its length and the stretches with sound, seconds */
    const heard = async (id: string, q: string) => {
      const wav = Buffer.from(await (await fetch(ui.url + "api/listen/" + id + "?" + q)).arrayBuffer()), x = wav.subarray(wav.indexOf("data") + 8), sound: number[][] = [];
      for (let i = 0; i < x.length / 4; i += 48) if (Math.abs(x.readInt16LE(i * 4)) > 1000) { const l = sound.at(-1), t = i / 48000; if (l && t - l[1] < 0.05) l[1] = t + 0.001; else sound.push([t, t + 0.001]); }
      return { seconds: x.length / 4 / 48000, sound };
    };
    const is = (g: { seconds: number; sound: number[][] }, seconds: number, want: number[][]) => Math.abs(g.seconds - seconds) < 0.03 && g.sound.length === want.length && g.sound.every((r, i) => Math.abs(r[0] - want[i][0]) < 0.03 && Math.abs(r[1] - want[i][1]) < 0.03);
    for (const [name, id, q, seconds, want] of [
      ["a sound that starts late is heard after its lead", "late", "s=0&e=6", 6, [[2, 3], [4.5, 6]]],
      ["  also from inside the lead", "late", "s=1&e=2.5", 1.5, [[1, 1.5]]],
      ["  and in ranges one after the other, each as long as asked", "late", "s=0&e=1&s=4&e=5.5", 2.5, [[1.5, 2.5]]],
      ["a transport stream's late sound is heard where a player has it", "ts", "s=0&e=6", 6, [[3, 4]]],
      ["  also from inside its lead", "ts", "s=1&e=5", 4, [[2, 3]]],
      ["a range from the middle of an MP3 is heard from its first moment", "mp3", "s=4&e=5", 1, [[0, 1]]],
      ["a range from the third second of a program stream is not moved by the seek", "mpg", "s=3&e=4", 1, [[0.5, 1]]],
      ["a hole is heard as silence", "holed", "s=0&e=6", 6, [[0, 1], [4.5, 6]]],
      ["  also when the read is sought into the hole", "holed", "s=4&e=6", 2, [[0.5, 2]]],
      ["  also from inside the hole", "holed", "s=3&e=5", 2, [[1.5, 2]]],
    ] as const) {
      const got = await heard(id, q);
      check("listen: " + name, is(got, seconds, want as unknown as number[][]), got);
    }
  } finally { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }
}

{ // a catalogued sound is heard the same way: here one whose timestamps jump 2 s half way
  const lib = join(tmp, "holed-library");
  mkdirSync(lib, { recursive: true });
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-af", "asetpts=PTS+gte(T\\,2)*2/TB", "-c:a", "aac", join(lib, "gap.m4a"));
  await api.sounds.add(lib);
  const found = (await api.sounds.find({ limit: 100 })).results.find((r: any) => r.name === "gap.m4a");
  const ui = await startUi(P, { port: 0 });
  try {
    const wav = Buffer.from(await (await fetch(ui.url + "api/sounds/audio?id=" + found?.id)).arrayBuffer()), seconds = (wav.length - wav.indexOf("data") - 8) / 4 / 48000;
    check("a catalogued sound with a hole is auditioned with the hole in it", Math.abs(seconds - 6) < 0.1, { seconds, found });
  } finally { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }
}

const failed = failures();
console.log(failed ? `FAILED - ${failed} check(s) failed` : `OK - all checks passed in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failed) await removeTmp(tmp);
process.exit(failed ? 1 : 0);
