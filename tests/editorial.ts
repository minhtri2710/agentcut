// Editorial findings of review (src/editorial.ts): each kind has a bad fixture (found at its time, with confidence, thresholds, limits and a correcting op),
// the corrected fixture (not found, the fix applied), and a false-positive fixture (not found). Built on the moment catalog: no media is decoded by review.
// Run: bun tests/editorial.ts [--keep]          (needs ffmpeg on PATH)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("editorial");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { readCatalog, transcriptFile } = await import("../src/catalog.ts");
const t0 = performance.now();

const P = join(tmp, "proj"), M = join(P, "media"), S = "size=320x180:rate=24";
api.create(P, { width: 320, height: 180, fps: 24 });
const pic = (name: string, src: string, d = 8) => ff("-f", "lavfi", "-i", src + (src.includes("=") ? ":" : "=") + S + ":duration=" + d, "-pix_fmt", "yuv420p", join(M, name));
pic("bars.mp4", "smptebars"); pic("rgb.mp4", "rgbtestsrc"); pic("test.mp4", "testsrc2");
pic("dark.mp4", "color=c=0x303030", 4); pic("light.mp4", "color=c=0xe0e0e0", 4); pic("black.mp4", "color=c=black", 4);
// a clip with a quiet base and one loud burst at 1.0-1.3 s: a detectable sound event (a level rise, not a named sound)
ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=4", "-f", "lavfi", "-i", "sine=f=300:duration=4,volume='if(between(t,1,1.3),1,0.0001)':eval=frame", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(M, "burst.mp4"));
ff("-f", "lavfi", "-i", "sine=f=200:duration=4", join(M, "bed.wav"));
ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=4", "-f", "lavfi", "-i", "sine=f=250:duration=4", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(M, "talk.mp4")); // steady sound: no event
const ids = ["bars", "rgb", "test", "dark", "light", "black", "burst", "talk"];
await applyLatest(P, [...ids.map((n) => ({ op: "import_media", path: join(M, n + ".mp4"), id: n })), { op: "import_media", path: join(M, "bed.wav"), id: "bed" }]);
await api.moments.index(P);
const rv = async () => (await api.review(P, { black: false })) as any;
const of = (r: any, type: string) => r.findings.filter((f: any) => f.type === type);
const wipe = async () => { const tl = (await api.info(P, "json")).timeline as any; const ops = tl.tracks.flatMap((t: any) => t.clips.filter((c: any) => !c.attach_to || t.id === "text").map((c: any) => ({ op: "remove_clip", id: c.id }))); if (ops.length) await applyLatest(P, ops, { allowLargeDelete: true }); }; // a clip attached to another goes with it
const main = (...c: any[]) => c.map((x) => ({ op: "add_clip", track: "main", ...x }));
const complete = (f: any) => typeof f.confidence === "number" && f.confidence > 0 && f.confidence <= 1 && f.basis && Object.keys(f.basis).length && typeof f.limits === "string" && f.limits.length > 20 && f.hint;

console.log("repetitive shots");
await applyLatest(P, main({ asset: "bars", in: 0, duration: 2, id: "a" }, { asset: "rgb", in: 0, duration: 2, id: "b" }, { asset: "bars", in: 4, duration: 2, id: "c" }));
let r = await rv(), rep = of(r, "repetitive_shot");
check("a shot that shows an earlier picture is found at its time, with its measure, threshold, limits and the op that removes it",
  rep.length === 1 && rep[0].id === "c" && Math.abs(rep[0].t - 4) < 0.01 && complete(rep[0]) && rep[0].basis.earlier === "a" && rep[0].fix.ops[0].op === "remove_clip", rep);
await applyLatest(P, rep[0].fix.ops);
r = await rv();
check("  the corrected cut has none", of(r, "repetitive_shot").length === 0, r.findings);
await wipe();
await applyLatest(P, main({ asset: "bars", in: 0, duration: 2, id: "a" }, { asset: "bars", in: 2, duration: 2, id: "b" }, { asset: "rgb", in: 0, duration: 2, id: "c" }));
r = await rv();
check("  false positive: the next part of one take (a splice of the same source) and a different picture are not repeats", of(r, "repetitive_shot").length === 0, of(r, "repetitive_shot"));
await wipe();

console.log("pacing");
await applyLatest(P, main(...[0, 1, 2, 3, 4, 5, 6].map((i) => ({ asset: "test", in: i, duration: 1, id: "p" + i }))));
r = await rv();
const mono = of(r, "pacing_monotone");
check("seven cuts of one length are found as one run from its first cut, with the run length and tolerance", mono.length === 1 && Math.abs(mono[0].t) < 0.01 && mono[0].basis.run === 7 && complete(mono[0]), mono);
await applyLatest(P, [{ op: "trim_clip", id: "p2", trim_end: 0.4 }, { op: "trim_clip", id: "p5", trim_end: 0.5 }]);
r = await rv();
check("  varied lengths (the correction) leave none", of(r, "pacing_monotone").length === 0, of(r, "pacing_monotone"));
await wipe();
await applyLatest(P, [...main(...[0, 1, 2, 3, 4, 5, 6].map((i) => ({ asset: "test", in: i, duration: 1, id: "p" + i }))), ...[0, 1, 2, 3, 4, 5, 6].map((i) => ({ op: "add_marker", t: i, label: "beat" + i }))]);
r = await rv();
check("  false positive: an even pace whose cuts all sit on known beats is the music's rhythm", of(r, "pacing_monotone").length === 0, of(r, "pacing_monotone"));
await wipe(); await applyLatest(P, (((await api.info(P, "json")).timeline as any).markers ?? []).map((m: any) => ({ op: "remove_marker", id: m.id })).filter((o: any) => o.id));

console.log("light continuity");
await applyLatest(P, main({ asset: "dark", in: 0, duration: 2, id: "d" }, { asset: "light", in: 0, duration: 2, id: "l" }));
r = await rv();
const cont = of(r, "continuity_light");
check("a cut from dark to light jumps in mean light: found at the cut, with both lights and an exposure fix", cont.length === 1 && cont[0].id === "l" && Math.abs(cont[0].t - 2) < 0.01 && complete(cont[0]) && cont[0].basis.after > cont[0].basis.before && cont[0].fix.ops[0].set.color.exposure < 0, cont);
await applyLatest(P, cont[0].fix.ops);
r = await rv();
check("  the grade it proposes brings the two shots together: none left (the grade is read, not only the file)", of(r, "continuity_light").length === 0, of(r, "continuity_light"));
await wipe();
await applyLatest(P, main({ asset: "test", in: 0, duration: 2, id: "x" }, { asset: "test", in: 4, duration: 2, id: "y" }));
r = await rv();
check("  false positive: two shots of similar light are not flagged", of(r, "continuity_light").length === 0, of(r, "continuity_light"));
await wipe();

console.log("readability");
await applyLatest(P, [...main({ asset: "light", in: 0, duration: 3, id: "bg" }), { op: "add_clip", track: "text", type: "text", text: "WHITE ON WHITE", at: 0.5, duration: 2, id: "tx", color: "#ffffff" }]);
r = await rv();
const unr = of(r, "text_unreadable");
check("white text over a light shot is found: its ratio, the threshold and an op that adds a box", unr.length === 1 && unr[0].id === "tx" && complete(unr[0]) && unr[0].basis.ratio < 2 && unr[0].fix.ops[0].set.background, unr);
await applyLatest(P, unr[0].fix.ops);
r = await rv();
check("  with the box (the correction) none is found", of(r, "text_unreadable").length === 0, of(r, "text_unreadable"));
await applyLatest(P, [{ op: "update_clip", id: "tx", set: { background: null } }, { op: "update_clip", id: "bg", set: { enabled: false } }]);
await applyLatest(P, main({ asset: "dark", in: 0, duration: 3, id: "bg2" }));
r = await rv();
check("  false positive: white text over a dark shot is not flagged", of(r, "text_unreadable").length === 0, of(r, "text_unreadable"));
await wipe();
await applyLatest(P, [...main({ asset: "black", in: 0, duration: 3, id: "bg" }), { op: "add_clip", track: "text", type: "text", text: "DARK ON BLACK", at: 0.5, duration: 2, id: "tx", color: "#333333" }]);
r = await rv();
check("  the ratio over black is the WCAG one (black is light 0: sRGB has a straight segment there)", of(r, "text_unreadable")[0]?.basis.ratio === 1.66, of(r, "text_unreadable"));
await wipe();

console.log("original sound");
await applyLatest(P, main({ asset: "burst", in: 0, duration: 3, id: "bu", muted: true }));
r = await rv();
let snd = of(r, "original_sound_muted");
check("a muted clip whose own sound holds an event is found, saying an event is a rise in level, not an identified sound", snd.length === 1 && snd[0].id === "bu" && complete(snd[0]) && snd[0].basis.events >= 1 && /not an identified sound/.test(snd[0].limits) && snd[0].basis.words === "unchecked", snd);
check("  speech is reported unchecked (no transcript), never taken as absent", r.checked.editorial.speech_unchecked?.includes("burst"), r.checked);
await applyLatest(P, snd[0].fix.ops);
r = await rv();
check("  unmuted (the correction): none", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
await applyLatest(P, [{ op: "update_clip", id: "bu", set: { muted: true } }, { op: "add_clip", track: "voice", asset: "bed", at: 0, duration: 3, id: "vo" }]);
r = await rv();
check("  false positive: a voice track speaking over the muted clip is the sound it was replaced by", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
await wipe();
await applyLatest(P, main({ asset: "talk", in: 0, duration: 3, id: "q", muted: true }));
r = await rv();
check("  a muted clip with no event and no transcript is not flagged (nothing was measured to say)", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
mkdirSync(dirname(transcriptFile(P, join(M, "talk.mp4"))), { recursive: true });
writeFileSync(transcriptFile(P, join(M, "talk.mp4")), JSON.stringify({ engine: "whisper", model: null, language: "en", words: ["we", "found", "the", "dog"].map((text, i) => ({ text, start: 0.2 + i * 0.4, end: 0.5 + i * 0.4 })) }));
r = await rv();
snd = of(r, "original_sound_muted");
check("  with a transcript that has words in it the same clip is found as speech, confidence 0.9, words counted", snd.length === 1 && snd[0].id === "q" && snd[0].basis.words === 4 && snd[0].confidence === 0.9 && !r.checked.editorial.speech_unchecked, snd);
await wipe();

console.log("original sound: judged at the moment it plays (detached audio, coverage, gating)");
{
  const idx = (clips: any[]) => clips; void idx;
  // D3: detach_audio puts the sound on an audio clip and mutes the video: the sound is heard, so there is nothing to unmute (a fix that unmutes would double it)
  await applyLatest(P, main({ asset: "burst", in: 0, duration: 3, id: "dv" }));
  await applyLatest(P, [{ op: "detach_audio", id: "dv" }]);
  r = await rv();
  check("detach_audio: the muted video whose sound lives on its detached audio clip is not flagged, and no fix would unmute (and double) it", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
  await applyLatest(P, [{ op: "update_clip", id: ((await api.info(P, "json")).timeline as any).tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "audio" && c.attach_to === "dv").id, set: { muted: true } }]);
  r = await rv();
  check("  the detached audio muted too: now the sound is lost and it is found", of(r, "original_sound_muted").length === 1 && of(r, "original_sound_muted")[0].id === "dv", of(r, "original_sound_muted"));
  await wipe();
  // D5: a voice clip over 0-1 s does not replace an event at 2 s of a muted 3 s clip
  await applyLatest(P, [...main({ asset: "burst", in: 0, duration: 3, id: "bu2", muted: true }), { op: "add_clip", track: "voice", asset: "bed", at: 0, duration: 0.3, id: "vshort" }]);
  r = await rv();
  const ev = of(r, "original_sound_muted");
  check("a voice clip over the first 0.3 s of a muted clip does not cover a sound event later in it: found", ev.length === 1 && ev[0].id === "bu2", { ev, vclip: 0.3 });
  await applyLatest(P, [{ op: "update_clip", id: "vshort", set: { volume: 0 } }, { op: "update_clip", id: "vshort", set: { duration: 3 } }]);
  r = await rv();
  check("  a voice clip at volume 0 over the whole clip is silence, not a replacement: found", of(r, "original_sound_muted").length === 1, of(r, "original_sound_muted"));
  await applyLatest(P, [{ op: "update_clip", id: "vshort", set: { volume: 1 } }]);
  r = await rv();
  check("  at volume 1 over the whole clip it is a replacement: none", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
  await wipe();
  // keep_sound gating: a gate that keeps the event audible is not a loss; one that keeps another range is
  await applyLatest(P, main({ asset: "burst", in: 0, duration: 3, id: "gt" }));
  const evs = (readCatalog(P, join(M, "burst.mp4"))!.sound!.events as any[]).filter((e) => e.confidence >= 0.5);
  await applyLatest(P, [{ op: "keep_sound", id: "gt", ranges: [[Math.max(0, evs[0].start - 0.1), evs[0].end + 0.1]] }]);
  r = await rv();
  check("keep_sound around the event: audible there, not flagged", of(r, "original_sound_muted").length === 0, of(r, "original_sound_muted"));
  await applyLatest(P, [{ op: "keep_sound", id: "gt", ranges: [[2.8, 2.95]] }]);
  r = await rv();
  check("  keep_sound on a range that leaves the event silent: flagged, with no unmute fix (the sound is gated, not muted)", of(r, "original_sound_muted").length === 1 && !of(r, "original_sound_muted")[0].fix, of(r, "original_sound_muted"));
  await wipe();
}

console.log("stale findings");
await applyLatest(P, main({ asset: "bars", in: 0, duration: 2, id: "a" }, { asset: "rgb", in: 0, duration: 2, id: "b" }, { asset: "bars", in: 4, duration: 2, id: "c" }));
const seen = await api.info(P);
r = await rv();
const fix = of(r, "repetitive_shot")[0].fix.ops;
await applyLatest(P, [{ op: "update_clip", id: "b", set: { name: "other edit" } }]);
const refused = await api.apply(P, fix, { revision: seen.revision }).then(() => "applied", (e: any) => e.code);
check("a correction applied at the revision the review saw is a conflict when the project changed since: nothing is applied", refused === "conflict" && !!((await api.info(P, "json")).timeline as any).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "c"), refused);

console.log("catalog reuse");
const w = performance.now(); for (let i = 0; i < 5; i++) await rv(); const per = (performance.now() - w) / 5;
check("a review reads the cached catalogs and decodes nothing new: " + per.toFixed(0) + " ms for 5 runs on a 3-shot cut", (await rv()).checked.editorial.catalogs >= 2, per);

const failed = failures();
console.log(failed ? "FAILED - " + failed + " check(s) failed" : "OK - all checks passed in " + ((performance.now() - t0) / 1000).toFixed(1) + "s  (" + tmp + ")");
if (!process.argv.includes("--keep") && !failed) await removeTmp(tmp);
process.exit(failed ? 1 : 0);
