// Interchange export test: builds a small edit through the API, exports FCPXML + OTIO and checks the structure.
// Run: bun tests/export.ts [--keep]          (needs ffmpeg on PATH)
// Optional real roundtrip: AGENTCUT_OTIO_PY=/path/to/python (with `pip install opentimelineio otio-fcpx-xml-adapter`)
// reads both files back with OpenTimelineIO and compares track counts, clip ranges and durations.
// Optional DTD check: AGENTCUT_FCPXML_DTD=/path/to/FCPXMLv1_10.dtd (uses xmllint).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ARGS, fakeBin, passThrough, realBin } from "./fake-bin.ts";
import { check, failures, ff, removeTmp } from "./harness.ts";

const tmp = mkdtempSync(join(tmpdir(), "agentcut-export-"));
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
const { resolve } = await import("../src/model.ts");
const { Project } = await import("../src/project.ts");
const { exportFcpxml, exportOtio, exportTimeline } = await import("../src/export.ts");
const { loadCanvas } = await import("../src/canvas.ts");
const { resolveFont } = await import("../src/fonts.ts");
await loadCanvas();
const font = resolveFont(undefined, 700).family;

const m = join(tmp, "media dir"); // space + unicode exercise file:// URL encoding
mkdirSync(m);
const A = join(m, "a clip.mp4"), B = join(m, "bé.mp4"), G = join(m, "green.mp4"), P = join(m, "p.png"), MU = join(m, "beat.wav");
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-shortest", "-pix_fmt", "yuv420p", A);
ff("-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=300:duration=6", "-shortest", "-pix_fmt", "yuv420p", B);
ff("-f", "lavfi", "-i", "color=c=0x00ff00:size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", G);
ff("-f", "lavfi", "-i", "gradients=size=800x800:n=4", "-frames:v", "1", P);
ff("-f", "lavfi", "-i", "sine=f=60:d=12", "-ac", "2", MU);

const dir = join(tmp, "proj");
const created = api.create(dir, { preset: "square", fps: 30 });
const r = await api.apply(dir, [
  { op: "add_clip", track: "main", src: A, in: 0.5, duration: 2.5 },                                    // vid1 0..75
  { op: "add_clip", track: "main", src: P, duration: 2, transition: "crossfade", fit: "contain" },        // img1 60..120 (15f overlap)
  { op: "add_clip", track: "main", src: B, duration: 2, speed: 2, transition: { type: "dip_black", duration: 0.4 } }, // vid2 108..168
  { op: "add_clip", track: "main", src: A, in: 1, duration: 1.5, muted: true, effects: [{ type: "grain" }] }, // vid3 168..213
  { op: "add_clip", track: "text", text: "Hello & <world>", attach_to: "main#0", offset: 0.5, duration: 1.5, font: `${font} Bold`, font_size: 72, color: "#ffcc00" },
  { op: "add_clip", track: "overlay", src: G, at: 1, duration: 2 },
  { op: "add_clip", track: "overlay", src: G, at: 2, duration: 1.5 },                                    // overlaps -> second lane
  { op: "add_clip", track: "overlay", type: "shape", shape: "star", size: [100, 100], at: 0, duration: 1 }, // skipped
  { op: "add_clip", track: "music", src: MU, volume: 0.5, fade_in: 0.5, until_end: true },
  { op: "add_marker", t: 3, label: "check this" },
], { revision: created.revision });
check("project built", r.ok && r.errors === 0, r);
const ids = r.results.map((x: any) => x.id).filter(Boolean);
const [vid1, img1, vid2, vid3, txt1, ov1, ov2, shp1, mus1] = ids;

const p = new Project(dir);
const tl = p.absolutized(resolve(p.load()));

{
  const nativeFixture: typeof tl = {
    version: 1, revision: 0, name: "Native handoff", settings: { width: 160, height: 90, fps: 30, duration: 1.7 }, markers: [{ t: 0.33, label: "beat" }],
    assets: { picture: { kind: "video", path: join(tmp, "picture.mp4"), width: 160, height: 90, fps: 30, duration: 3 },
      voice: { kind: "audio", path: join(tmp, "voice.wav"), duration: 2 } },
    tracks: [
      { id: "main", kind: "video", magnetic: true, clips: [{ id: "first", type: "video", asset: "picture", start: 0, duration: 2 },
        { id: "second", type: "video", asset: "picture", start: 1.5, in: 0.5, duration: 1.5, transition: "crossfade" }] },
      { id: "voice", kind: "audio", role: "voice", clips: [{ id: "cue", type: "audio", asset: "voice", start: 0.01, duration: 0.013 }] },
    ],
  };
  const digest = (body: string) => createHash("sha256").update(Object.values(nativeFixture.assets)
    .reduce((text, a) => text.replaceAll(pathToFileURL(a.path).href, "file:///fixture/" + a.path.split(/[\\/]/).at(-1)), body)).digest("hex");
  check("no-bake FCPXML and OTIO match the origin/main bytes (only fixture URLs normalized)",
    digest(exportFcpxml(nativeFixture).xml) === "924c510aaada0da82323e713795db183d83a2cfee38b2993e671c560a7896083"
    && digest(exportOtio(nativeFixture).json) === "a28d32ee5028fe1499e3e287d38a2d3e8de2b28a103055b1152dc23952d1b650");
}

// ---------------------------------------------------------------- FCPXML
console.log("fcpxml");
const fx = exportFcpxml(tl);
const xml = fx.xml;
const tag = (name: string) => [...xml.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "g"))].map((x) => Object.fromEntries([...x[1].matchAll(/(\w[\w-]*)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
const byName = (t: string, n: string) => tag(t).find((a) => a.name === n) ?? {};
check("fcpxml 1.10 header", xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">'));
check("sequence format 100/3000s 1080x1080", tag("format")[0]?.frameDuration === "100/3000s" && tag("format")[0]?.width === "1080");
check("sequence duration 213f", tag("sequence")[0]?.duration === "21300/3000s", tag("sequence")[0]);
check("file:// URLs are encoded", xml.includes("file://") && xml.includes("media%20dir/a%20clip.mp4") && xml.includes("b%C3%A9.mp4"));
const v1 = byName("asset-clip", vid1), v2 = byName("asset-clip", vid2), v3 = byName("asset-clip", vid3);
check("vid1 trimmed to the cut (67f), in 15f", v1.offset === "0s" && v1.duration === "6700/3000s" && v1.start === "1500/3000s", v1);
check("still as clip>video, 67..114", byName("clip", img1).offset === "6700/3000s" && byName("clip", img1).duration === "4700/3000s", byName("clip", img1));
check("vid2 head-trimmed by 6f at speed 2 (local start 6f)", v2.offset === "11400/3000s" && v2.duration === "5400/3000s" && v2.start === "600/3000s", v2);
check("speed 2 -> timeMap", /<timeMap>\s*<timept time="0s" value="0s" interp="linear"\/>\s*<timept time="2s" value="4s" interp="linear"\/>/.test(xml));
check("muted -> srcEnable=video", v3.srcEnable === "video" && v3.offset === "16800/3000s" && v3.start === "1s", v3);
const tr = tag("transition");
check("two transitions centred on the cuts", tr.length === 2 && tr[0].offset === "2s" && tr[0].duration === "1500/3000s" && tr[1].offset === "10800/3000s" && tr[1].duration === "1200/3000s", tr);
const t1 = byName("title", txt1);
check("title anchored to vid1 at local 30f, lane 3", t1.lane === "3" && t1.offset === "1s" && t1.duration === "4500/3000s", t1);
check("title text escaped + style", xml.includes("Hello &amp; &lt;world&gt;") && xml.includes(`font="${font}" fontSize="72" fontFace="Bold" fontColor="1 0.8 0 1"`));
check("Basic Title effect", xml.includes('name="Basic Title"'));
const o1 = byName("asset-clip", ov1), o2 = byName("asset-clip", ov2);
check("overlapping overlays on lanes 1 and 2", o1.lane === "1" && o1.offset === "4500/3000s" && o2.lane === "2" && o2.offset === "7500/3000s", [o1, o2]);
const mu = byName("asset-clip", mus1);
check("music on lane -1, until_end 213f, music role", mu.lane === "-1" && mu.duration === "21300/3000s" && mu.audioRole === "music", mu);
check("volume 0.5 -> -6.02dB with fade-in", /<adjust-volume amount="-6.02dB">\s*<param name="amount">\s*<fadeIn type="easeIn" duration="1500\/3000s"\/>/.test(xml));
check("fit contain -> adjust-conform fit", /<clip [^>]*name="img1"[^>]*>\s*<adjust-conform type="fit"\/>/.test(xml));
check("marker on the covering clip", /<marker start="2300\/3000s" duration="100\/3000s" value="check this"\/>/.test(xml));
const sk = (id: string, type?: string) => fx.skipped.some((s) => s.id === id && (!type || s.type === type));
const ap = (r: { approximated?: { id: string; type: string }[] }, id: string, type: string) => (r.approximated ?? []).some((s) => s.id === id && s.type === type);
const unique = (r: { skipped: object[]; approximated?: object[] }) => [r.skipped, r.approximated ?? []].every((l) => new Set(l.map((e) => JSON.stringify(e))).size === l.length);
// a track setting is reported only where it changes the render: on a track that feeds the mix, and duck only under a voice clip, never on a voice track
const musicTr = tl.tracks.find((t) => t.id === "music")!;
const quiet = musicTr.clips.map((c) => ({ ...c, muted: true }));
const withEmpty = { ...tl, tracks: [...tl.tracks.map((t) => (t === musicTr ? { ...t, eq: "voice" } : t)),
  { id: "bed", kind: "audio", duck: -20, eq: "voice", clips: [] },
  { id: "off", kind: "audio", duck: -20, eq: "voice", muted: true, clips: musicTr.clips },
  { id: "quiet", kind: "audio", duck: -20, eq: "voice", clips: quiet },
  { id: "vo", kind: "audio", role: "voice", duck: -20, clips: musicTr.clips }] } as typeof tl;
const fxE = exportFcpxml(withEmpty).skipped;
const skE = (id: string, type?: string) => fxE.some((s) => s.id === id && (!type || s.type === type));
check("skipped: shape, effects, dip_black not skipped, no duck without a voice clip, duck + eq on the music track under a voice, nothing for an empty, muted or silent track or a ducked voice",
  sk(shp1, "shape") && sk(vid3, "fields") && !sk(vid2, "transition") && ap(fx, vid2, "transition") && !sk("music", "duck") && skE("music", "duck") && skE("music", "audio_fx") &&
  !skE("bed") && !skE("off") && !skE("quiet") && !skE("vo"), { skipped: fx.skipped, withEmpty: fxE });
const inherited = exportFcpxml({ ...tl, tracks: tl.tracks.map((t) => (t === musicTr ? { ...t, role: "toString" } : t)) }).xml;
check("a track role that only the prototype chain holds gives no audio role", !inherited.includes("native code") && !/<asset-clip[^>]*name="mus1"[^>]*audioRole/.test(inherited), inherited.match(/audioRole="[^"]*"/g));
check("clip count", fx.clips === 8, fx.clips);
const fcpOut = join(tmp, "out", "edit.fcpxml");
const res = exportTimeline(tl, "fcpxml", fcpOut);
check("exportTimeline writes fcpxml", res.output === fcpOut && readFileSync(fcpOut, "utf8") === xml && res.clips === 8);
const lint = spawnSync("xmllint", ["--noout", fcpOut], { encoding: "utf8" });
if (lint.error) console.log("  - xmllint not found, well-formedness check skipped");
else check("xmllint well-formed", lint.status === 0, lint.stderr);
if (!process.env.AGENTCUT_FCPXML_DTD) console.log("  - AGENTCUT_FCPXML_DTD not set: FCPXML DTD validation skipped");
else if (lint.error) console.log("  - xmllint not found: FCPXML DTD validation skipped");
else {
  const v = spawnSync("xmllint", ["--noout", "--dtdvalid", process.env.AGENTCUT_FCPXML_DTD, fcpOut], { encoding: "utf8" });
  check("valid against FCPXML DTD", v.status === 0, v.stderr);
}

// ---------------------------------------------------------------- OTIO
console.log("otio");
const ot = exportOtio(tl);
const doc = JSON.parse(ot.json);
const tracks = doc.tracks.children;
const names = tracks.map((t: any) => `${t.kind}:${t.name}`);
check("tracks: main, overlay x2, text, main audio, music", JSON.stringify(names) === JSON.stringify(["Video:main", "Video:overlay", "Video:overlay 2", "Video:text", "Audio:main audio", "Audio:music"]), names);
const dur = (t: any) => t.children.reduce((n: number, c: any) => n + (c.OTIO_SCHEMA === "Transition.1" ? 0 : c.source_range.duration.value), 0);
check("main track 213f", dur(tracks[0]) === 213, dur(tracks[0]));
const mainKids = tracks[0].children.map((c: any) => c.OTIO_SCHEMA === "Transition.1" ? `T${c.in_offset.value}/${c.out_offset.value}` : `${c.name}@${c.source_range.start_time.value}+${c.source_range.duration.value}`);
check("main: clips cut at overlap midpoints, transitions borrow handles", JSON.stringify(mainKids) === JSON.stringify([`${vid1}@15+67`, "T7/8", `${img1}@0+47`, "T6/6", `${vid2}@12+54`, `${vid3}@30+45`]), mainKids);
const c2 = tracks[0].children.find((c: any) => c.name === vid2);
check("speed 2 -> LinearTimeWarp", c2.effects[0]?.OTIO_SCHEMA === "LinearTimeWarp.1" && c2.effects[0].time_scalar === 2);
check("ExternalReference file:// url", c2.media_references.DEFAULT_MEDIA.target_url.endsWith("/b%C3%A9.mp4") && c2.active_media_reference_key === "DEFAULT_MEDIA");
const aud = tracks[4].children.map((c: any) => `${c.OTIO_SCHEMA.split(".")[0]}${c.name ? ":" + c.name : ""}+${c.source_range?.duration.value}`);
check("main audio: vid1, gap (still), vid2, gap (muted vid3)", JSON.stringify(aud) === JSON.stringify([`Clip:${vid1}+67`, "Gap+47", `Clip:${vid2}+54`, "Gap+45"]), aud);
const ovl = tracks[2].children.map((c: any) => `${c.OTIO_SCHEMA.split(".")[0]}+${c.source_range.duration.value}`);
check("overlay lane 2 padded with a gap", JSON.stringify(ovl) === JSON.stringify(["Gap+60", "Clip+45"]), ovl);
const txt = tracks[3].children.find((c: any) => c.metadata?.agentcut?.text);
check("text -> named Gap with metadata", txt?.OTIO_SCHEMA === "Gap.1" && txt.metadata.agentcut.text === "Hello & <world>" && txt.source_range.duration.value === 45);
const music = tracks[5].children[0];
check("music clip with volume metadata", music.OTIO_SCHEMA === "Clip.2" && music.source_range.duration.value === 213 && music.metadata.agentcut.volume === 0.5);
check("stack marker", doc.tracks.markers[0]?.name === "check this" && doc.tracks.markers[0].marked_range.start_time.value === 90);
check("otio: text is approximated (a named Gap), the shape is skipped", ap(ot, txt1, "text") && !ot.skipped.some((s) => s.id === txt1) && ot.skipped.some((s) => s.id === shp1));
check("no two entries of a result are identical", unique(fx) && unique(ot), { fcpxml: fx, otio: { skipped: ot.skipped, approximated: ot.approximated } });
// each approximation lands in `approximated` and not in `skipped`
const mut = (f: (t: typeof tl) => void) => { const t = structuredClone(tl); f(t); return { f: exportFcpxml(t), o: exportOtio(t) }; };
const clipOf = (t: typeof tl, id: string) => t.tracks.flatMap((x) => x.clips).find((c) => c.id === id)!;
const blur = mut((t) => { Object.assign(clipOf(t, vid1), { fit: "blur", effects: [{ type: "grain" }] }); });
const fitsOf = (r: { approximated?: { id: string; type: string; reason: string }[] }) => (r.approximated ?? []).filter((e) => e.id === vid1 && e.type === "fit");
check("fit blur: one approximated entry per format that names the fit it was exported as, none in skipped",
  fitsOf(blur.f).length === 1 && /fit 'blur' exported as fit 'contain'/.test(fitsOf(blur.f)[0].reason) && fitsOf(blur.o).length === 1 && /fit 'blur' exported as the NLE's default fit/.test(fitsOf(blur.o)[0].reason) &&
  !blur.f.skipped.some((e) => /fit/.test(e.reason)) && !blur.o.skipped.some((e) => /fit/.test(e.reason)) && unique(blur.f) && unique(blur.o), { f: blur.f.approximated, o: blur.o.approximated, fs: blur.f.skipped, os: blur.o.skipped });
check("a clip with an approximation and a dropped field gets one entry in each list",
  blur.f.skipped.filter((e) => e.id === vid1 && e.type === "fields").length === 1 && blur.o.skipped.filter((e) => e.id === vid1 && e.type === "fields").length === 1);
const stretch = mut((t) => { Object.assign(clipOf(t, vid1), { fit: "fill" }); });
check("fit fill (stretch) in FCPXML is exported as fit 'cover'", /fit 'fill' exported as fit 'cover'/.test(fitsOf(stretch.f)[0]?.reason ?? "") && !stretch.f.skipped.some((e) => /fit/.test(e.reason)));
const ramp = mut((t) => { Object.assign(clipOf(t, vid1), { keyframes: { speed: [{ t: 0, v: 1 }, { t: 1, v: 2 }] } }); });
check("speed ramp: approximated as constant speed in both formats", ap(ramp.f, vid1, "speed_ramp") && ap(ramp.o, vid1, "speed_ramp") && !ramp.f.skipped.some((e) => e.type === "speed_ramp") && !ramp.o.skipped.some((e) => e.type === "speed_ramp"));
const kfOf = (r: { skipped: { id: string; reason: string }[] }) => r.skipped.filter((e) => e.id === vid1 && /keyframes/.test(e.reason));
const mixed = mut((t) => { Object.assign(clipOf(t, vid1), { keyframes: { speed: [{ t: 0, v: 1 }, { t: 1, v: 2 }], opacity: [{ t: 0, v: 1 }, { t: 1, v: 0 }] } }); });
check("a speed-only ramp is listed only in approximated; with another keyframed property 'keyframes' stays in skipped too",
  !kfOf(ramp.f).length && !kfOf(ramp.o).length && ap(ramp.f, vid1, "speed_ramp") && kfOf(mixed.f).length === 1 && kfOf(mixed.o).length === 1 && ap(mixed.f, vid1, "speed_ramp"), { ramp: ramp.f.skipped, mixed: mixed.f.skipped });
const audioOnly = mut((t) => { t.tracks[0].clips.push({ ...structuredClone(clipOf(t, mus1)), id: "aud1", start: 8, duration: 1 }); });
check("an audio-only clip on the primary storyline is approximated as a gap", ap(audioOnly.f, "aud1", "audio") && ap(audioOnly.o, "aud1", "audio") && !audioOnly.f.skipped.some((e) => e.id === "aud1"), { f: audioOnly.f, o: audioOnly.o.approximated });
const squeezed = mut((t) => { clipOf(t, vid2).start = 70 / 30; });
check("a transition shortened to fit its clips is approximated", ap(squeezed.f, vid2, "transition") && (squeezed.f.approximated ?? []).some((e) => /shortened/.test(e.reason)) && !squeezed.f.skipped.some((e) => /shortened/.test(e.reason)), squeezed.f.approximated);
// the lists of the two formats name the same things; they differ only where a format carries more
const fieldsOf = (r: { skipped: { id: string; type: string; reason: string }[] }, id: string) => r.skipped.filter((e) => e.id === id && e.type === "fields").map((e) => e.reason);
check("a title's fill colour is exported, so it is not listed as a dropped colour grade (either format)", !fieldsOf(fx, txt1).length && !fieldsOf(ot, txt1).length, { f: fx.skipped, o: ot.skipped });
const titled = mut((t) => { Object.assign(clipOf(t, txt1), { enter: "fade", exit: "fade", shadow: true, effects: [{ type: "grain" }] }); });
check("a title with an animation, a shadow and an effect gets the same 'not exported' entry in both formats",
  fieldsOf(titled.f, txt1).length === 1 && /enter animation, exit animation/.test(fieldsOf(titled.f, txt1)[0]) && JSON.stringify(fieldsOf(titled.f, txt1)) === JSON.stringify(fieldsOf(titled.o, txt1)), { f: titled.f.skipped, o: titled.o.skipped });
const volOf = (r: { approximated?: { id: string; type: string; reason: string }[] }, id: string) => (r.approximated ?? []).filter((e) => e.id === id && e.type === "volume");
check("the same volume: OTIO lists it as kept only in metadata, FCPXML writes it and lists nothing", volOf(ot, mus1).length === 1 && /0\.5\b.*metadata/.test(volOf(ot, mus1)[0].reason) && !volOf(fx, mus1).length && /<adjust-volume amount="-6.02dB"/.test(xml), { o: ot.approximated, f: fx.approximated });
check("a clip at full volume has no volume entry", !volOf(ot, vid1).length && !volOf(fx, vid1).length);
const longer = (d: number, extra: object = {}) => mut((t) => { Object.assign(clipOf(t, mus1), { duration: d, ...extra }); });
const srcOf = (r: { approximated?: { id: string; type: string; reason: string }[] }) => (r.approximated ?? []).filter((e) => e.id === mus1 && e.type === "source_length");
const over = longer(14), edge = longer(12.04), edge2 = longer(12.06), looped = longer(14, { loop: true });
check("a clip longer than its source is approximated in both formats, with its need and the source length",
  [over.f, over.o].every((r) => srcOf(r).length === 1 && srcOf(r)[0].reason === `clip ${mus1} needs 14 s, source has 12 s` && !r.skipped.some((e) => /source/.test(e.reason))) && !srcOf(fx).length && !srcOf(ot).length, { f: over.f.approximated, o: over.o.approximated });
check("the margin is validate's: 0.04 s over is not listed, 0.06 s over is", !srcOf(edge.f).length && !srcOf(edge.o).length && srcOf(edge2.f).length === 1 && srcOf(edge2.o).length === 1);
check("a loop clip is listed as well: neither format writes the loop, so its range runs past the source", srcOf(looped.f).length === 1 && srcOf(looped.o).length === 1 && fieldsOf(looped.f, mus1).some((x) => /loop/.test(x)) && fieldsOf(looped.o, mus1).some((x) => /loop/.test(x)), { f: looped.f, o: looped.o.approximated });
const otioOut = join(tmp, "out", "edit.otio");
const viaApi = await api.exportTimeline(dir, { out: join(tmp, "out", "api.otio") });
check("api.exportTimeline picks otio from the extension", viaApi.format === "otio" && viaApi.clips > 0, viaApi);
check("exportTimeline writes otio", exportTimeline(tl, "otio", otioOut).format === "otio");
let threw = false;
try { exportTimeline(tl, "edl", join(tmp, "x.edl")); } catch (e: any) { threw = e.code === "bad_format"; }
check("unknown format rejected", threw);
// unknown / future clip types never crash
const weird = structuredClone(tl);
weird.tracks[0].clips.splice(1, 0, { id: "cmp1", type: "compound", duration: 1, start: 2, tracks: [] } as any);
weird.tracks[1].clips.push({ id: "zz1", type: "hologram", duration: 1, start: 0 } as any);
const wf = exportFcpxml(weird), wo = exportOtio(weird);
check("unknown types skipped, not fatal", wf.skipped.some((s) => s.id === "cmp1") && wo.skipped.some((s) => s.id === "zz1"));
{ // a picture of 8 frames at 30000/1001 lasts 0.2669333 s, recorded as 0.266933: the whole frames of that record are still 8
  const N8 = join(m, "ntsc8.mp4"), dirN = join(tmp, "proj-ntsc");
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30000/1001", "-frames:v", "8", "-pix_fmt", "yuv420p", N8);
  const cN = api.create(dirN, { width: 64, height: 64, fps: 30000 / 1001 });
  await api.apply(dirN, [{ op: "add_clip", track: "main", src: N8 }], { revision: cN.revision });
  const pN = new Project(dirN), tlN = pN.absolutized(resolve(pN.load()));
  const xmlN = exportFcpxml(tlN).xml, otioN = JSON.parse(exportOtio(tlN).json);
  const rangeN = otioN.tracks.children.flatMap((t: any) => t.children).find((x: any) => x.media_references)?.media_references?.DEFAULT_MEDIA?.available_range?.duration?.value;
  check("an NTSC picture of exactly 8 frames exports 8 frames in fcpxml (8008/30000s) and in otio", /<asset [^>]*duration="8008\/30000s"/.test(xmlN) && rangeN === 8, { asset: /<asset [^>]*duration="([^"]*)"/.exec(xmlN)?.[1], otio: rangeN });
}

// ---------------------------------------------------------------- real roundtrip through OpenTimelineIO (optional)
const PY = process.env.AGENTCUT_OTIO_PY;
if (PY) {
  console.log("opentimelineio roundtrip");
  const script = join(tmp, "rt.py");
  writeFileSync(script, `
import json, sys
import opentimelineio as otio
def desc(tl):
    out = []
    for t in tl.tracks:
        items = []
        for c in t:
            if isinstance(c, otio.schema.Transition):
                items.append({"s": "T", "in": c.in_offset.value, "out": c.out_offset.value}); continue
            r = c.trimmed_range_in_parent()
            items.append({"s": c.schema_name(), "name": c.name, "start": c.source_range.start_time.value, "dur": c.source_range.duration.value, "at": r.start_time.value,
                          "url": getattr(c.media_reference, "target_url", None) if isinstance(c, otio.schema.Clip) else None})
        out.append({"name": t.name, "kind": t.kind, "dur": t.duration().value, "items": items})
    return {"dur": tl.duration().value, "rate": tl.duration().rate, "tracks": out}
o = otio.adapters.read_from_file(sys.argv[1])
x = otio.adapters.read_from_file(sys.argv[2], adapter_name="fcpx_xml")
tl = x if isinstance(x, otio.schema.Timeline) else next(iter(x.find_children(descended_from_type=otio.schema.Timeline)), None) or x[0]
def norm(v):
    if isinstance(v, dict): return {k: norm(x) for k, x in v.items()}
    if isinstance(v, list): return [norm(x) for x in v]
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else v
same = norm(json.loads(otio.adapters.write_to_string(o, "otio_json"))) == norm(json.loads(open(sys.argv[1]).read()))
print(json.dumps({"otio": desc(o), "fcpx": desc(tl), "reserialized": same}))
`);
  const py = spawnSync(PY, [script, otioOut, fcpOut], { encoding: "utf8" });
  if (py.status !== 0) check("python roundtrip ran", false, py.stderr.slice(-1500));
  else {
    const rt = JSON.parse(py.stdout.trim().split("\n").at(-1)!);
    const O = rt.otio, Fx = rt.fcpx;
    check("otio: loads, 6 tracks, 213f", O.tracks.length === 6 && O.dur === 213 && O.rate === 30, { n: O.tracks.length, d: O.dur });
    check("otio: every track ends <= 213f", O.tracks.every((t: any) => t.dur <= 213), O.tracks.map((t: any) => t.dur));
    const om = O.tracks[0].items.filter((i: any) => i.s === "Clip").map((i: any) => [i.name, i.at, i.start, i.dur]);
    check("otio: main clip ranges", JSON.stringify(om) === JSON.stringify([[vid1, 0, 15, 67], [img1, 67, 0, 47], [vid2, 114, 12, 54], [vid3, 168, 30, 45]]), om);
    check("otio: reserialises identically", rt.reserialized === true);
    // fcpx_xml adapter: lanes become tracks; titles/transitions are not modelled by that adapter
    const fl = (lane: string) => Fx.tracks.find((t: any) => t.name === lane);
    const f0 = fl("0")?.items.filter((i: any) => i.s === "Clip").map((i: any) => [i.at, i.start, i.dur]);
    check("fcpx: storyline clip ranges (start = local time)", JSON.stringify(f0) === JSON.stringify([[0, 15, 67], [67, 0, 47], [114, 6, 54], [168, 30, 45]]), f0);
    check("fcpx: overlay lanes at 30f / 60f", fl("1")?.items.find((i: any) => i.s === "Clip")?.at === 30 && fl("2")?.items.find((i: any) => i.s === "Clip")?.at === 60, [fl("1"), fl("2")]);
    check("fcpx: music lane -1 audio 0..213", fl("-1")?.kind === "Audio" && fl("-1").items[0].at === 0 && fl("-1").items[0].dur === 213, fl("-1"));
    check("fcpx: storyline 213f", fl("0")?.dur === 213, fl("0")?.dur);
  }
} else console.log("  - AGENTCUT_OTIO_PY not set: OpenTimelineIO roundtrip skipped");

console.log("caption sources and subtitle export");
{
  const { captionWords, parseSrt, phrasesToWords } = await import("../src/captions.ts");
  const { formatCues } = await import("../src/subtitles.ts");
  const code = (f: () => unknown) => { try { f(); return "ok"; } catch (e: any) { return e.code ?? e.message; } };
  const ws: any[] = captionWords({ words: [{ text: "a", start: "1.5s", end: "00:02.5" }, { text: "b", s: "500ms", e: 3 }] });
  check("caption word times written as strings are parsed", ws[0].start === 1.5 && ws[0].end === 2.5 && ws[1].start === 0.5 && ws[1].end === 3, ws);
  check("a caption word time that is not a time is refused as bad_time", code(() => captionWords({ words: [{ text: "a", start: "soon", end: 1 }] })) === "bad_time");
  const cue = [{ start: 0, end: 1, text: "a --> b <i>x</i> & c", clip: "c1" }];
  for (const fmt of ["srt", "vtt"] as const) {
    const body = formatCues(cue, fmt).split("\n").filter((l) => l.includes("-->"));
    check(`${fmt}: only the timing line holds the cue arrow`, body.length === 1 && /^\d\d:\d\d:\d\d[,.]\d{3} --> /.test(body[0]), body);
  }
  check("srt: cue text keeps its characters (no entity shows literally)", formatCues(cue, "srt").includes("<i>x</i> & c") && !formatCues(cue, "srt").includes("&gt;"), formatCues(cue, "srt"));
  check("vtt: cue text markup characters are escaped", formatCues(cue, "vtt").includes("a --&gt; b &lt;i&gt;x&lt;/i&gt; &amp; c"), formatCues(cue, "vtt"));
  const rt = join(tmp, "arrow.srt");
  writeFileSync(rt, formatCues([{ start: 0, end: 1, text: "a --> b", clip: "c1" }], "srt"));
  check("an exported srt reads back to the same words (the cue arrow in text included)", parseSrt(rt).map((w) => w.text).join("|") === "a --> b", parseSrt(rt));
  // a .vtt reads back to the characters it was written from: entities are decoded (after the tags are stripped), SubRip text is not, and comment, style and region blocks are no cues
  const vttPath = join(tmp, "round.vtt");
  writeFileSync(vttPath, formatCues([{ start: 0, end: 1, text: "a & <b> c &amp; --> d", clip: "c1" }], "vtt"));
  check("an exported vtt reads back to the same words (&, <, > and the cue arrow in text included)", parseSrt(vttPath).map((w) => w.text).join("|") === "a & <b> c &amp; --> d", parseSrt(vttPath));
  writeFileSync(vttPath, "WEBVTT\n\n00:00.000 --> 00:01.000\n<i>x</i> &lt;i&gt; &nbsp;&#65;&#x42;&#0;&#1114112;&lrm;\n");
  check("vtt: tags are stripped before character references are decoded (named and numeric; an invalid number stays)", JSON.stringify(parseSrt(vttPath).map((w) => w.text)) === JSON.stringify(["x <i> \u00a0AB&#0;&#1114112;\u200e"]), parseSrt(vttPath));
  writeFileSync(vttPath, "WEBVTT\n\nNOTE 00:00.000 --> 00:01.000 a comment\nmore comment\n\nSTYLE\n::cue { color: red }\n\nREGION\nid:r\n\nNOTE\nsee 1\n\n00:02.000 --> 00:03.000\nreal\n");
  check("vtt: NOTE, STYLE and REGION blocks are not cues", JSON.stringify(parseSrt(vttPath).map((w) => w.text)) === JSON.stringify(["real"]), parseSrt(vttPath));
  writeFileSync(vttPath, "WEBVTT\n\n00:00.000 --> 00:01.000\n&Lt; &NBSP; &lt; &nbsp; &#X41;\n");
  check("vtt: character reference names are case-sensitive (&Lt; and &NBSP; stay as written, &lt; and &nbsp; decode)", JSON.stringify(parseSrt(vttPath).map((w) => w.text)) === JSON.stringify(["&Lt; &NBSP; < \u00a0 A"]), parseSrt(vttPath));
  writeFileSync(vttPath, "WEBVTT\n\n00:00.000 --> 00:01.000\n10&nbsp;km now\n");
  check("vtt: a decoded no-break space does not split a caption word", JSON.stringify(phrasesToWords(parseSrt(vttPath)).map((w) => w.text)) === JSON.stringify(["10\u00a0km", "now"]), phrasesToWords(parseSrt(vttPath)));
  // the same cue gives the same words everywhere text is split: sentence and clause paging, and the reveal count of a text clip
  const { scriptToWords, splitSentences } = await import("../src/captions.ts");
  check("a no-break space joins one word in sentence and clause paging too", splitSentences("Wait.\u00a010\u00a0km now.").length === 1
    && JSON.stringify(scriptToWords("Wait,\u00a010\u00a0km now.", [[0, 1], [1, 2]]).map((w) => w.text)) === JSON.stringify(["Wait,\u00a010\u00a0km", "now."]), scriptToWords("Wait,\u00a010\u00a0km now.", [[0, 1], [1, 2]]));
  const named = captionWords({ words: [{ text: "New\tYork", start: 1, end: 2.2 }, { text: "is", start: 2.2, end: 3 }, { text: "big", start: 3, end: 4 }] });
  check("a caption entry holding several words becomes one entry per word, its time shared by length, contiguous", named.map((w) => w.text).join("|") === "New|York|is|big" && named[0].start === 1 && named[1].end === 2.2 && named[0].end === named[1].start
    && Math.abs(named[0].end - (1 + 1.2 * 3 / 7)) < 1e-9, named);
  const { layout, TextStyle } = await import("../src/text.ts");
  check("the words of a caption page and the layout words of its text agree, so the active word is the one meant", layout(named.map((w) => w.text).join(" "), new TextStyle({ font_size: 40, color: "#fff" }, 1, 360), 1e5).count === named.length);
  const nb = join(tmp, "nbsp-reveal");
  const nbMade = api.create(nb, { preset: "square", empty: true });
  await api.apply(nb, [{ op: "add_clip", track: "text", type: "text", text: "10\u00a0km now", duration: 3, enter: { type: "words", duration: 1 } }], { revision: nbMade.revision });
  const half = readFileSync((await api.frame(nb, 0.5)).image), full = readFileSync((await api.frame(nb, 1.5)).image);
  check("a text clip of two words (one joined by a no-break space) shows one of them half way through a word reveal", !half.equals(full));
  const bomSrt = join(tmp, "bom.srt"); // the WEBVTT header marks WebVTT, not the .vtt extension
  writeFileSync(bomSrt, "\ufeffWEBVTT\n\n00:00.000 --> 00:01.000\na &lt;b&gt;\n");
  check("a body with a BOM and a WEBVTT header at a .srt path reads as WebVTT (decoded)", JSON.stringify(parseSrt(bomSrt).map((w) => w.text)) === JSON.stringify(["a <b>"]), parseSrt(bomSrt));
  const srtEnt = join(tmp, "ent.srt");
  writeFileSync(srtEnt, "1\n00:00:00,000 --> 00:00:01,000\na &amp; b &lt;\n");
  check("srt: character references stay literal text", parseSrt(srtEnt).map((w) => w.text).join("|") === "a &amp; b &lt;", parseSrt(srtEnt));
  // a soft subtitle stream keeps the caption's characters: webvtt stores entities (stream copy), mov_text and SubRip store plain text
  const { embedSubtitles } = await import("../src/subtitles.ts");
  const payload = (f: string) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-map", "0:s", "-c:s", "copy", "-f", "data", "-"], { encoding: "buffer" }).stdout;
  ff("-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=1", "-c:v", "libvpx-vp9", join(m, "sub.webm"));
  ff("-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(m, "sub.mp4"));
  ff("-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(m, "sub.mkv"));
  const raw = String.raw`a --> b {b} c \ d <i>x</i> & {\i1}e \N f {s:1} g`;
  await embedSubtitles(join(m, "sub.webm"), cue);
  await embedSubtitles(join(m, "sub.mp4"), [{ start: 0, end: 1, text: raw, clip: "c1" }]);
  await embedSubtitles(join(m, "sub.mkv"), [{ start: 0, end: 1, text: raw, clip: "c1" }]);
  check("webm: the cue text is stored escaped, so a player shows the literal characters", payload(join(m, "sub.webm")).toString("utf8") === "a --&gt; b &lt;i&gt;x&lt;/i&gt; &amp; c", payload(join(m, "sub.webm")).toString("utf8"));
  // the srt reader reads <tags>, {...} overrides and \N: each is stored with an invisible joiner after its first character, so no player acts on it
  const mp4 = payload(join(m, "sub.mp4")), mkv = payload(join(m, "sub.mkv")).toString("utf8");
  const live = (t: string) => /<(?!\u2060)|\{(?=\\)|\\(?=[Nn])/.test(t);
  const mp4Text = mp4.subarray(2, 2 + mp4.readUInt16BE(0)).toString("utf8");
  check("mp4: the cue text is stored as plain text with no style box, markup characters kept", mp4Text.replaceAll("\u2060", "") === raw && !live(mp4Text) && !mp4.includes("styl"), mp4.toString("utf8"));
  check("mkv: the SubRip packet holds the cue text with no live markup", mkv.replaceAll("\u2060", "") === raw && !live(mkv), mkv);
  const gone = join(tmp, "missing.srt");
  let err: any;
  try { parseSrt(gone); } catch (e) { err = e; }
  check("a missing srt is a named not_found error with the path in the hint", err?.code === "not_found" && err.hint?.includes(gone), { code: err?.code, hint: err?.hint });
  const asDir = join(tmp, "dir.srt");
  mkdirSync(asDir);
  let dirErr: any;
  try { parseSrt(asDir); } catch (e) { dirErr = e; }
  check("a directory given as the srt is a named error with the path in the hint, not an internal one", dirErr?.code === "bad_media" && dirErr.hint?.includes(asDir), { code: dirErr?.code, hint: dirErr?.hint });
  {
    // unreadable whoever runs it, root and an administrator included: on POSIX a symlink loop (ELOOP); on Windows, whose symlinks need a
    // privilege, another process holds a lock on its bytes, so the read fails. Not a deny ACL, nor a handle with no sharing: libuv opens
    // with backup semantics, and with an administrator's backup privilege enabled (Git Bash) both were read; a byte-range lock is checked at the read
    const locked = join(tmp, "locked.srt");
    let holder: ReturnType<typeof spawn> | undefined, held = "";
    if (process.platform === "win32") {
      writeFileSync(locked, "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
      const h = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$h = [IO.File]::Open($env:AC_HOLD, 'Open', 'ReadWrite', 'ReadWrite'); $h.Lock(0, 1MB); 'ready'; [void][Console]::In.ReadLine()"], { env: { ...process.env, AC_HOLD: locked }, stdio: ["pipe", "pipe", "inherit"] });
      holder = h;
      held = await new Promise<string>((r) => { let out = ""; h.stdout!.on("data", (d) => { out += d; if (out.includes("ready")) r("ready"); }); h.on("error", (e) => r(String(e))); h.on("exit", (c) => r(`exit ${c}`)); });
    } else { symlinkSync("loop.srt", locked); symlinkSync("locked.srt", join(tmp, "loop.srt")); }
    let lockErr: any;
    try { parseSrt(locked); } catch (e) { lockErr = e; }
    if (holder) { const h = holder; h.stdin!.end(); await new Promise((res) => (h.exitCode !== null ? res(0) : h.once("exit", res))); }
    check("an unreadable srt is a named error with the path in the hint", (!holder || held === "ready") && lockErr?.code === "bad_media" && lockErr.hint?.includes(locked),
      { code: lockErr?.code, message: lockErr?.message, hint: lockErr?.hint, ...(holder && { held }) });
  }
}

{
  const project = join(tmp, "bake");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", id: "native", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "graphic", track: "overlay", type: "color", color: "#ff0000", size: [80, 46], at: 0.5, duration: 1 },
  ], { revision: c.revision });
  const raw = (input: string | Buffer, args = []) => spawnSync("ffmpeg", [
    "-v", "error", "-threads", "1", ...args, "-i", typeof input === "string" ? input : "pipe:0", "-frames:v", "1",
    "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-",
  ], { input: Buffer.isBuffer(input) ? input : undefined }).stdout;
  const ref = raw((await api.frameImage(project, 0.5, { scale: 1, format: "png" })).data);
  const offset = (x: number, y: number) => 4 * (y * 160 + x);
  for (const format of ["fcpxml", "otio"]) {
    const out = join(tmp, "baked." + format), result = await api.exportTimeline(project, { out, bake: true });
    const bake = result.baked?.[0], text = readFileSync(out, "utf8");
    check(format + " keeps native media and uses a ProRes file for the baked frame range", result.baked?.length === 1 && bake?.id === "graphic"
      && bake.start_frame === 15 && bake.end_frame === 45 && result.skipped.length === 0 && text.includes("green.mp4") && text.includes("bake-1.mov"), result);
    if (bake) {
      const layer = raw(bake.file);
      const center = offset(80, 45), corner = offset(2, 2);
      check(format + " bakes the visual and transparent surround (within ProRes tolerance)", layer.length === 160 * 90 * 4
        && layer[center + 3] >= 254 && layer[corner + 3] <= 1
        && [0, 1, 2].every((k) => Math.abs(layer[center + k] - ref[center + k]) <= 4), { layer: [...layer.subarray(center, center + 4)], reference: [...ref.subarray(center, center + 4)] });
    }
  }
  const aborted = new AbortController();
  aborted.abort(new Error("cancel bake"));
  await api.exportTimeline(project, { out: join(tmp, "aborted.otio"), bake: true, signal: aborted.signal })
    .then(() => check("aborted bake should refuse", false), (e) => check("aborted bake is rejected", e.message === "cancel bake"));
  const bad = join(tmp, "directory.otio");
  mkdirSync(bad);
  await api.exportTimeline(project, { out: bad, bake: true }).then(() => check("directory output should refuse", false), (e) =>
    check("failed publication removes the baked sidecar and staging files", e.code === "unsafe_path" && !readdirSync(tmp).some((f) => f.startsWith("directory.otio.media"))));
}
{
  const project = join(tmp, "bake-context");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", id: "clean", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "voiceover", track: "voice", src: MU, at: 0.5, duration: 0.5 },
    { op: "add_clip", id: "score", track: "music", src: MU, at: 0, duration: 2 },
    { op: "add_effect", type: "vignette", start: 0.5, duration: 0.5 },
  ], { revision: c.revision });
  const out = join(tmp, "context.otio"), result = await api.exportTimeline(project, { out, bake: true });
  const span = result.baked?.find((x) => x.id === "settings"), bus = result.baked?.find((x) => x.id === "music");
  check("bakes only the global effect's frame window and the ducked bus, preserving native media", span?.start_frame === 15 && span.end_frame === 30
    && bus?.start_frame === 0 && bus.end_frame === 60 && bus.reasons.some((f) => f.type === "duck")
    && result.skipped.length === 0 && readFileSync(out, "utf8").includes("green.mp4"), result);
}
{
  const project = join(tmp, "bake-order");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", track: "main", src: G, duration: 3 },
    ...[{ id: "first", at: 0, duration: 1 }, { id: "middle", at: 0.5, duration: 2 }, { id: "last", at: 1.5, duration: 1 }]
      .map((g) => ({ op: "add_clip", track: "overlay", type: "color", color: "red", ...g })),
  ], { revision: c.revision });
  const otio = join(tmp, "order.otio"), xml = join(tmp, "order.fcpxml");
  await api.exportTimeline(project, { out: otio, bake: true });
  await api.exportTimeline(project, { out: xml, bake: true });
  const lanes = JSON.parse(readFileSync(otio, "utf8")).tracks.children;
  const index = (name: string) => lanes.findIndex((l: any) => l.children.some((p: any) => p.name === name));
  const fcpxml = readFileSync(xml, "utf8"), lane = (name: string) => Number(new RegExp('<asset-clip[^>]* lane="(\\d+)"[^>]* name="' + name + '"').exec(fcpxml)?.[1]);
  check("baked layers keep draw order even after a lower lane becomes free", index("first") > 0 && index("middle") > index("first")
    && index("last") > index("middle") && lane("first") > 0 && lane("middle") > lane("first") && lane("last") > lane("middle"),
    { otio: ["first", "middle", "last"].map(index), fcpxml: ["first", "middle", "last"].map(lane) });
}
{
  const project = join(tmp, "bake-fractional");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", track: "main", src: G, duration: 1 },
    { op: "add_clip", id: "fractional", track: "overlay", type: "color", color: "red", at: 0.01, duration: 0.095 },
    { op: "add_clip", id: "short", track: "overlay", type: "color", color: "blue", at: 0.028, duration: 0.008 },
  ], { revision: c.revision });
  const result = await api.exportTimeline(project, { out: join(tmp, "fractional.otio"), bake: true });
  check("baked windows contain exactly the sampled frames, including a one-frame layer with rounded-equal endpoints",
    JSON.stringify(result.baked?.map(({ id, start_frame, end_frame }) => [id, start_frame, end_frame])) ===
    JSON.stringify([["fractional", 1, 4], ["short", 1, 2]]), result);
}
{
  const project = join(tmp, "bake-off-frame-cuts");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", id: "baked1", track: "main", type: "color", color: "red", duration: 0.51 },
    { op: "add_clip", id: "native1", track: "main", src: G, duration: 0.51 },
    { op: "add_clip", id: "baked2", track: "main", type: "color", color: "blue", duration: 0.51 },
    { op: "add_clip", id: "native2", track: "main", src: G, duration: 0.51 },
  ], { revision: c.revision });
  const out = join(tmp, "off-frame-cuts.otio");
  const result = await api.exportTimeline(project, { out, bake: true });
  const story = JSON.parse(readFileSync(out, "utf8")).tracks.children[0].children;
  const clips = story.map((c: any) => [c.OTIO_SCHEMA, c.name, c.source_range?.duration?.value]);
  check("off-frame hard cuts abut in both directions between baked and native footage",
    JSON.stringify(clips) === JSON.stringify([["Clip.2", "baked1", 16], ["Clip.2", "native1", 15], ["Clip.2", "baked2", 15], ["Clip.2", "native2", 15]])
    && result.baked?.length === 2, { clips, result });
}
{
  const project = join(tmp, "bake-nested-duck");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", id: "picture", track: "main", type: "color", color: "red", duration: 3 },
    { op: "add_clip", id: "bed", track: "music", src: MU, at: 0, duration: 3 },
    { op: "make_compound", id: "section", ids: ["picture", "bed"] },
    { op: "add_clip", id: "narration", track: "voice", src: MU, at: 1, duration: 1 },
  ], { revision: c.revision });
  const result = await api.exportTimeline(project, { out: join(tmp, "nested-duck.otio"), bake: true });
  const file = result.baked?.find((x) => x.id === "section")?.file;
  const level = (at: number) => Number(file && /mean_volume: ([-.\d]+) dB/.exec(spawnSync("ffmpeg", [
    "-hide_banner", "-ss", String(at), "-i", file, "-t", "0.2", "-vn", "-af", "volumedetect", "-f", "null", "-",
  ], { encoding: "utf8" }).stderr)?.[1]);
  const before = level(0.2), underVoice = level(1.2);
  check("a baked compound's music ducks under voice outside the compound", Number.isFinite(before) && before - underVoice > 18, { before, underVoice, result });
}
{
  // the compound's own track is a voice track (no duck finding, no bus) holding duck -20; its nested music has no duck and inherits that one, as the render does (flatClips)
  const project = join(tmp, "bake-inherited-duck");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_track", id: "host", kind: "video", role: "voice", duck: -20 },
    { op: "add_track", id: "bgm", kind: "audio", role: "music" },
    { op: "add_clip", id: "picture", track: "host", type: "color", color: "red", at: 0, duration: 3 },
    { op: "add_clip", id: "bed", track: "bgm", src: MU, at: 0, duration: 3 },
    { op: "make_compound", id: "section", ids: ["picture", "bed"] },
    { op: "add_clip", id: "narration", track: "voice", src: MU, at: 1, duration: 1 },
  ], { revision: c.revision, author: "zed" });
  const result = await api.exportTimeline(project, { out: join(tmp, "inherited-duck.otio"), bake: true });
  const file = result.baked?.find((x) => x.id === "section")?.file;
  const level = (at: number) => Number(file && /mean_volume: ([-.\d]+) dB/.exec(spawnSync("ffmpeg", [
    "-hide_banner", "-ss", String(at), "-i", file, "-t", "0.2", "-vn", "-af", "volumedetect", "-f", "null", "-",
  ], { encoding: "utf8" }).stderr)?.[1]);
  const before = level(0.2), underVoice = level(1.2), after = level(2.6);
  // zed: the same range as the render mixes it: the compound's track alone (the narration's own sound left out), ducked against the whole timeline's voice
  const { buildAudio, voiceSpans } = await import("../src/audio.ts");
  const p = new Project(project), tl = p.absolutized(p.load()), voice = voiceSpans(tl);
  tl.settings.loudness = null;
  tl.tracks = tl.tracks.filter((tr) => tr.id === "host");
  const reference = await buildAudio(tl, join(tmp, "inherited-duck-render.wav"), 0, 3, undefined, voice);
  const rendered = (at: number) => Number(/mean_volume: ([-.\d]+) dB/.exec(spawnSync("ffmpeg", [
    "-hide_banner", "-ss", String(at), "-i", reference, "-t", "0.2", "-af", "volumedetect", "-f", "null", "-",
  ], { encoding: "utf8" }).stderr)?.[1]);
  const render = [rendered(0.2), rendered(1.2), rendered(2.6)];
  check("a baked compound on a voice track keeps the duck its nested music inherits from that track, at the levels the render mixes",
    !result.baked?.some((x) => x.id === "host") && !!file?.endsWith(".mov") && Number.isFinite(before) && before - underVoice > 18 && Math.abs(after - before) < 1 &&
    [before, underVoice, after].every((v, k) => Number.isFinite(render[k]) && Math.abs(v - render[k]) < 1),
    { bake: [before, underVoice, after], render, result });
}
{
  const project = join(tmp, "bake-cutoff-dissolve");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "set_settings", duration: 1.7 },
    { op: "add_clip", id: "first", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "second", track: "main", src: G, in: 0.5, duration: 1.5, transition: "crossfade" },
    { op: "add_clip", id: "graphic", track: "overlay", type: "color", color: "blue", at: 0.5, duration: 0.2 },
    { op: "add_clip", id: "cue", track: "voice", src: MU, at: 0.01, duration: 0.013 },
  ], { revision: c.revision });
  const otio = join(tmp, "cutoff.otio"), xml = join(tmp, "cutoff.fcpxml");
  const result = await api.exportTimeline(project, { out: otio, bake: true });
  await api.exportTimeline(project, { out: xml, bake: true });
  const exported = JSON.parse(readFileSync(otio, "utf8")).tracks.children;
  const story = exported[0].children;
  check("a dissolve cut short by project duration is baked at its original timing instead of accelerated",
    story.length === 1 && story[0].source_range.duration.value === 51 &&
    result.baked?.some((b) => b.id === "second" && b.end_frame === 51 && b.reasons.some((f) => f.reason.includes("project ends"))), { story, result });
  const cue = exported.find((tr: any) => tr.name === "voice")?.children;
  check("native audio retains a sample-accurate subframe offset and duration alongside baked picture in both formats",
    cue?.length === 2 && cue[0].source_range.duration.value === 0.3 && cue[1].name === "cue" &&
    Math.abs(cue[1].source_range.duration.value - 0.39) < 1e-9 &&
    /<asset-clip[^>]* offset="1\/100s" name="cue" start="0s" duration="13\/1000s"/.test(readFileSync(xml, "utf8")), cue);
}
{
  const project = join(tmp, "bake-audio-cutoff");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "set_settings", duration: 1.7 },
    { op: "add_clip", id: "graphic", track: "main", type: "color", color: "blue", duration: 2 },
    { op: "add_clip", id: "bed", track: "music", src: MU, at: 0.01, duration: 3 },
    { op: "add_clip", id: "outside", track: "music", src: MU, at: 5, duration: 1 },
  ], { revision: c.revision });
  const otio = join(tmp, "audio-cutoff.otio"), xml = join(tmp, "audio-cutoff.fcpxml");
  const result = await api.exportTimeline(project, { out: otio, bake: true });
  await api.exportTimeline(project, { out: xml, bake: true });
  const audio = JSON.parse(readFileSync(otio, "utf8")).tracks.children.filter((tr: any) => tr.kind === "Audio");
  const bed = audio[0]?.children;
  const fcp = readFileSync(xml, "utf8");
  check("native audio stops at the picture cutoff in baked FCPXML and OTIO",
    result.baked?.[0]?.end_frame === 51 && audio.length === 1 && bed?.length === 2 && bed[1].name === "bed" &&
    Math.abs(bed[0].source_range.duration.value + bed[1].source_range.duration.value - 51) < 1e-9 &&
    /<asset-clip[^>]* name="bed" start="0s" duration="169\/100s"/.test(fcp) && !fcp.includes('name="outside"'), audio);
}
{
  const project = join(tmp, "bake-cutoff-no-sidecar");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "set_settings", duration: 1.7 },
    { op: "add_clip", id: "picture", track: "main", src: G, duration: 1.7 },
    { op: "add_clip", id: "bed", track: "music", src: MU, duration: 14 },
  ], { revision: c.revision });
  const native = join(tmp, "uncut-bed.otio"), baked = join(tmp, "cut-bed.otio");
  const noBake = await api.exportTimeline(project, { out: native });
  const withBake = await api.exportTimeline(project, { out: baked, bake: true });
  const bedFrames = (file: string) => JSON.parse(readFileSync(file, "utf8")).tracks.children
    .find((tr: any) => tr.name === "music").children[0].source_range.duration.value;
  check("a baked handoff honors the cutoff even when it hides the only source overrun and no sidecar is needed",
    noBake.approximated.some((f) => f.id === "bed" && f.type === "source_length") && bedFrames(native) === 420 &&
    withBake.baked?.length === 0 && withBake.approximated.length === 0 && bedFrames(baked) === 51, withBake);
}
{
  const project = join(tmp, "bake-cutoff-fade");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "set_settings", duration: 1.7, loudness: null },
    { op: "add_clip", id: "graphic", track: "main", type: "color", color: "blue", duration: 2 },
    { op: "add_clip", id: "partial", track: "voice", src: MU, at: 0, duration: 3, fade_out: 2 },
    { op: "add_clip", id: "notYet", track: "voice", src: MU, at: 0, duration: 3, fade_out: 1 },
  ], { revision: c.revision });
  const out = join(tmp, "cutoff-fade.fcpxml"), result = await api.exportTimeline(project, { out, bake: true });
  const wav = result.baked?.find((b) => b.id === "partial");
  const { buildAudio } = await import("../src/audio.ts");
  const p = new Project(project), tl = p.absolutized(p.load());
  const voice = tl.tracks.find((tr) => tr.id === "voice")!;
  voice.clips = voice.clips.filter((clip) => clip.id === "partial");
  const reference = await buildAudio(tl, join(tmp, "cutoff-fade-reference.wav"), 0, 1.7);
  const pcm = (file: string) => spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "s16le", "-acodec", "pcm_s16le", "-"]).stdout;
  const expected = pcm(reference);
  const xml = readFileSync(out, "utf8");
  check("a cutoff preserves the original fade clock and keeps audio native when the fade has not started",
    !!wav && wav.end_frame === 51 && wav.file.endsWith(".wav") && expected.length === 81600 * 4 && pcm(wav.file).equals(expected) &&
    /<asset-clip[^>]* name="notYet" start="0s" duration="17\/10s"[^>]*\/>/.test(xml) && !xml.includes("<fadeOut"), result);
}
{
  const project = join(tmp, "bake-boosted-cutoff-fade");
  const tone = join(m, "boost.wav");
  ff("-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*1000*t):s=48000:d=3", tone);
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "set_settings", duration: 1.7, loudness: null },
    { op: "add_clip", id: "picture", track: "main", src: G, duration: 1.7 },
    { op: "add_clip", id: "boosted", track: "voice", src: tone, duration: 3, volume: 4, fade_out: 2 },
  ], { revision: c.revision });
  const out = join(tmp, "boosted-cutoff-fade.fcpxml");
  const bin = join(tmp, "rf64-bin"), trace = join(tmp, "rf64-args.jsonl"), realPath = process.env.PATH!;
  fakeBin(bin, "ffmpeg", `${ARGS}
if (after("-c:a") === "pcm_f32le" && args.at(-1)?.endsWith(".wav"))
  fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args.slice(-3)) + "\\n");
${passThrough(realBin("ffmpeg"))}`);
  const result = await (async () => {
    process.env.PATH = bin + delimiter + realPath;
    try { return await api.exportTimeline(project, { out, bake: true }); }
    finally { process.env.PATH = realPath; }
  })();
  const wav = result.baked?.find((b) => b.id === "boosted");
  const pcm = wav && spawnSync("ffmpeg", ["-v", "error", "-i", wav.file, "-f", "f32le", "-acodec", "pcm_f32le", "-"]).stdout;
  const peak = (start: number, end: number) => {
    let max = 0;
    if (pcm) for (let i = start * 8; i < Math.min(end * 8, pcm.length); i += 4)
      max = Math.max(max, Math.abs(pcm.readFloatLE(i)));
    return max;
  };
  const before = peak(0, 4800), nearEnd = peak(76800, 79200);
  check("baking a boosted partial fade preserves peaks above full scale without clipping",
    !!wav && wav.end_frame === 51 && before > 1.1 && nearEnd > 0.7 && nearEnd < 0.9, { before, nearEnd, result });
  const muxArgs: string[][] = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  check("both float WAV writes enable automatic RF64 and a small float WAV stays RIFF",
    !!wav && readFileSync(wav.file).toString("ascii", 0, 4) === "RIFF" && muxArgs.length === 2 &&
    muxArgs.every(([flag, mode]) => flag === "-rf64" && mode === "auto") &&
    muxArgs[0][2].endsWith(".raw.wav") && muxArgs[1][2].endsWith(".wav") && !muxArgs[1][2].endsWith(".raw.wav"), muxArgs);
}
{
  const project = join(tmp, "bake-ntsc-audio-split");
  const c = api.create(project, { width: 160, height: 90, fps: 29.97 });
  const split = await api.apply(project, [
    { op: "add_clip", id: "graphic", track: "main", type: "color", color: "blue", duration: 2 },
    { op: "add_clip", id: "cue", track: "voice", src: MU, at: 0.1, duration: 1 },
    { op: "split_clip", id: "cue", at: 0.366979 },
    { op: "add_clip", id: "overlap", track: "voice", src: MU, at: 0.366958, duration: 0.05 },
  ], { revision: c.revision });
  const out = join(tmp, "ntsc-audio-split.otio");
  const result = await api.exportTimeline(project, { out, bake: true });
  const audio = JSON.parse(readFileSync(out, "utf8")).tracks.children.filter((tr: any) => tr.kind === "Audio");
  const clips = audio.map((tr: any) => tr.children.map((node: any) => node.name || node.OTIO_SCHEMA));
  check("adjacent 29.97 fps audio halves stay on one lane without a gap; a one-sample overlap stays separate",
    result.baked?.length === 1 && clips.length === 2 &&
    clips.some((lane: string[]) => lane.join(",") === `Gap.1,cue,${split.results[2].right}`) &&
    clips.some((lane: string[]) => lane.includes("overlap")), clips);
}
{
  const project = join(tmp, "bake-subframe-sound");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "audible", track: "overlay", src: A, at: 0.01, duration: 1, opacity: 0.5 },
  ], { revision: c.revision });
  const { buildAudio } = await import("../src/audio.ts");
  const p = new Project(project), tl = p.absolutized(p.load());
  tl.settings.loudness = null;
  const full = await buildAudio(tl, join(tmp, "subframe-reference.wav"), 0, 1 / 30);
  const out = join(tmp, "subframe-sound.otio"), result = await api.exportTimeline(project, { out, bake: true });
  const wave = result.baked?.find((b) => b.file.endsWith(".wav")), picture = result.baked?.find((b) => b.file.endsWith(".mov"));
  const pcm = (file: string) => spawnSync("ffmpeg", ["-v", "error", "-i", file, "-af", "atrim=end_sample=1600",
    "-f", "s16le", "-acodec", "pcm_s16le", "-"], { encoding: "buffer" }).stdout;
  const expected = pcm(full), actual = wave && pcm(wave.file);
  const videoAudio = picture && spawnSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
    "-of", "csv=p=0", picture.file], { encoding: "utf8" }).stdout;
  check("sound before the first baked picture frame is retained at the original sample position without a duplicate stream",
    picture?.start_frame === 1 && wave?.start_frame === 0 && videoAudio === "" && expected.length === 1600 * 4
    && expected.subarray(480 * 4).some((n) => n !== 0) && !!actual && actual.equals(expected) && readFileSync(out, "utf8").includes("bake-2.wav"),
    { expected: expected.length, actual: actual?.length, videoAudio, result });
}
{
  const project = join(tmp, "bake-primary-audio");
  const c = api.create(project, { width: 160, height: 90, fps: 30 });
  await api.apply(project, [
    { op: "add_clip", id: "primary-sound", track: "main", src: MU, duration: 1 },
    { op: "add_clip", id: "native-picture", track: "main", src: G, duration: 1 },
  ], { revision: c.revision });
  const out = join(tmp, "primary-audio.otio"), result = await api.exportTimeline(project, { out, bake: true });
  const bus = result.baked?.find((x) => x.id === "primary-sound");
  const otio = readFileSync(out, "utf8");
  check("bakes the primary storyline's audio into its own lane without moving the next native clip", bus?.start_frame === 0 &&
    bus.end_frame === 30 && !result.approximated.length && otio.includes("bake-1.wav") && otio.includes("green.mp4"), result);
}

{ // bake grouping, isolation and what a handoff keeps native: one project per scenario, each pinned to the guard it needs
  let n = 0;
  const bakeOf = async (ops: object[], o: { format?: "otio" | "fcpxml"; duration?: number } = {}) => {
    const project = join(tmp, "bake-case-" + ++n), c = api.create(project, { width: 160, height: 90, fps: 30 });
    await api.apply(project, ops, { revision: c.revision });
    const out = join(tmp, `case-${n}.${o.format ?? "otio"}`), result = await api.exportTimeline(project, { out, bake: true });
    return { result, text: readFileSync(out, "utf8"), out };
  };
  const lanes = (text: string) => JSON.parse(text).tracks.children.map((l: any) => [l.name, l.children.map((c: any) => c.name || c.OTIO_SCHEMA)]);
  const pixel = (file: string | undefined, frame: number) => file ? [...spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-"]).stdout.subarray(4 * (45 * 160 + 80), 4 * (45 * 160 + 80) + 4)] : [];
  const near = (px: number[], want: number[]) => px.length === 4 && want.every((v, k) => Math.abs(px[k] - v) <= 6);

  const chain = await bakeOf([
    { op: "add_clip", id: "x", track: "main", type: "color", color: "red", duration: 1 },
    { op: "add_clip", id: "y", track: "main", src: G, duration: 1, transition: "crossfade" },
    { op: "add_clip", id: "z", track: "main", src: A, duration: 1, transition: "crossfade" },
    { op: "add_clip", id: "after", track: "main", src: G, duration: 1 },
  ]);
  check("a chain of dissolves out of a baked clip bakes as one layer, each clip with its own reason",
    JSON.stringify(chain.result.baked?.map((b) => [b.id, basename(b.file), b.reasons.map((r) => r.id + ":" + r.type)])) ===
    JSON.stringify([["x", "bake-1.mov", ["x:color"]], ["y", "bake-1.mov", ["y:transition"]], ["z", "bake-1.mov", ["z:transition"]]]), chain.result.baked);
  const off = await bakeOf([
    { op: "add_clip", id: "a", track: "main", type: "color", color: "red", duration: 1 },
    { op: "add_clip", id: "b", track: "main", src: G, duration: 1, transition: "crossfade" },
    { op: "update_clip", id: "b", set: { enabled: false } },
  ]);
  check("a disabled storyline clip that a baked clip dissolves into is baked with it", JSON.stringify(off.result.baked?.map((b) => b.id)) === JSON.stringify(["a", "b"]), off.result.baked);
  const free = await bakeOf([
    { op: "add_clip", track: "main", src: G, duration: 3 },
    { op: "add_clip", id: "under", track: "overlay", type: "color", color: "red", at: 0, duration: 2 },
    { op: "add_clip", id: "over", track: "overlay", src: A, at: 1.5, duration: 1 },
    { op: "add_transition", to: "over", type: "crossfade", duration: 0.5 },
  ]);
  check("a dissolve between two clips of a free track bakes them as one layer on one lane",
    new Set(free.result.baked?.map((b) => b.file)).size === 1 && JSON.stringify(free.result.baked?.map((b) => b.id)) === JSON.stringify(["under", "over"])
    && lanes(free.text).filter(([name]: string[]) => name.startsWith("overlay") && !name.includes("audio")).length === 1, { baked: free.result.baked, lanes: lanes(free.text) });

  const mid = await bakeOf([{ op: "add_clip", track: "main", src: G, duration: 1 }, { op: "add_clip", id: "blue", track: "main", type: "color", color: "blue", duration: 1 }]);
  const midPx = pixel(mid.result.baked?.find((b) => b.id === "blue")?.file, 15);
  check("a storyline clip after native footage is baked at its own place in the slice (not pulled to the slice start)", near(midPx, [0, 0, 255, 255]), midPx);
  const fx = await bakeOf([
    { op: "add_clip", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "red", track: "overlay", type: "color", color: "red", size: [40, 40], at: 0, duration: 1 },
    { op: "add_effect", type: "invert" },
  ]);
  const fxPx = pixel(fx.result.baked?.find((b) => b.id === "red")?.file, 15);
  check("a clip layer is baked without the whole-video effects (those bake once, as their own layer)", near(fxPx, [255, 0, 0, 255]) && fx.result.baked?.some((b) => b.id === "settings"), { fxPx, baked: fx.result.baked });
  const tail = await bakeOf([{ op: "add_clip", track: "main", src: G, duration: 2 }, { op: "add_clip", id: "wm", track: "overlay", type: "color", color: "red", at: 0.5, until_end: true }]);
  const wm = tail.result.baked?.find((b) => b.id === "wm"), tailPx = pixel(wm?.file, wm ? wm.end_frame - wm.start_frame - 1 : 0);
  check("an until_end clip is baked to its full length (its links are cut, not re-resolved inside the slice)", wm?.start_frame === 15 && wm.end_frame === 60 && near(tailPx, [255, 0, 0, 255]), { wm, tailPx });

  const bus = await bakeOf([
    { op: "add_clip", id: "masked", track: "main", src: A, duration: 1, mask: { shape: "circle" } },
    { op: "add_clip", id: "plain", track: "main", src: A, duration: 1 },
    { op: "update_track", id: "main", set: { eq: "voice_clarity" } },
  ]);
  const mov = bus.result.baked?.find((b) => b.file.endsWith(".mov"))?.file;
  const movAudio = mov && spawnSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", mov], { encoding: "utf8" }).stdout;
  check("a track whose sound is baked to a bus leaves no sound in its baked picture, and its native clips are not reported skipped",
    bus.result.baked?.some((b) => b.id === "main" && b.file.endsWith(".wav")) && movAudio === "" && bus.result.skipped.length === 0, { movAudio, result: bus.result });
  const duck = await bakeOf([
    { op: "add_clip", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "vo", track: "voice", src: MU, at: 0.5, duration: 0.5 },
    { op: "add_clip", id: "score", track: "music", src: MU, at: 0, duration: 2 },
  ]);
  check("a ducked music track is replaced by its baked bus, not kept beside it", JSON.stringify(lanes(duck.text)) === JSON.stringify([["main", ["vid1"]], ["voice", ["Gap.1", "vo"]], ["_handoff_bus", ["music"]]]), lanes(duck.text));
  const vol = await bakeOf([
    { op: "add_clip", id: "masked", track: "main", src: A, duration: 1, mask: { shape: "circle" } },
    { op: "add_clip", id: "plain", track: "main", src: A, duration: 1 },
    { op: "update_track", id: "main", set: { volume: 0.5 } },
  ], { format: "fcpxml" });
  const maskedXml = vol.text.match(/<asset-clip[^>]*name="masked"[\s\S]*?<\/asset-clip>/)?.[0] ?? "";
  const plainXml = vol.text.match(/<asset-clip[^>]*name="plain"[\s\S]*?<\/asset-clip>/)?.[0] ?? "";
  check("a baked layer carries its track volume once (rendered in), so the handoff does not turn it down again", vol.result.baked?.[0]?.id === "masked" && maskedXml !== "" && !maskedXml.includes("adjust-volume"), maskedXml);
  check("a native clip beside it takes the track volume onto the clip, since the track's own volume is reset for the baked layer", plainXml.includes('adjust-volume amount="-6.02dB"'), plainXml);

  const hidden = await bakeOf([
    { op: "add_clip", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "pic", track: "overlay", src: G, at: 0, duration: 1 },
    { op: "add_clip", id: "snd", track: "music", src: MU, at: 0, duration: 1 },
    { op: "make_compound", id: "cmp", ids: ["pic", "snd"] },
    { op: "update_track", id: "overlay", set: { hidden: true } },
  ]);
  check("a compound on a hidden track is skipped like the track, not baked", hidden.result.baked?.length === 0 && hidden.result.skipped.some((s) => s.id === "cmp"), hidden.result);
  for (const fxOn of [false, true]) {
    const pend = await bakeOf([
      { op: "add_clip", track: "main", src: A, duration: 2 },
      { op: "add_clip", id: "ov", track: "overlay", src: A, at: 0, duration: 1, size: [40, 80], fit: "cover" },
      { op: "auto_reframe", id: "ov" },
      ...(fxOn ? [{ op: "add_effect", type: "vignette", start: 0.5, duration: 0.5 }] : []),
    ]).catch((e) => ({ error: e.code as string }));
    check(`a clip waiting for prepare is skipped, not baked${fxOn ? ", and so is a whole-video effect over it" : ""} (the export still succeeds)`, "result" in pend && pend.result.baked?.length === 0
      && pend.result.skipped.some((s) => s.id === "ov" && s.type === "pending") && (!fxOn || pend.result.skipped.some((s) => s.id === "settings")), "result" in pend ? pend.result : pend);
  }
  const past = await bakeOf([
    { op: "set_settings", duration: 1 },
    { op: "add_clip", id: "a", track: "main", src: G, duration: 2 },
    { op: "add_clip", id: "b", track: "main", src: G, duration: 1, transition: "crossfade" },
  ]);
  check("a storyline clip that starts after the project ends is not baked", past.result.baked?.length === 0 && past.result.skipped.length === 0, past.result);
  const sub = await bakeOf([
    { op: "add_clip", track: "main", type: "color", color: "red", duration: 1 },
    { op: "add_clip", id: "c1", track: "voice", src: MU, at: 0.003, duration: 0.011 },
    { op: "add_clip", id: "c2", track: "voice", src: MU, at: 0.014, duration: 0.5 },
  ]);
  check("abutting sample-accurate OTIO clips stay abutting (no rounding gap between them)",
    JSON.stringify(lanes(sub.text).find(([name]: string[]) => name === "voice")?.[1]) === JSON.stringify(["Gap.1", "c1", "c2"]), lanes(sub.text));
  const blend = await bakeOf([{ op: "add_clip", track: "main", src: A, duration: 2 }, { op: "add_clip", id: "mul", track: "overlay", src: G, at: 0.5, duration: 0.5, blend: "multiply" }]);
  check("a blend mode bakes once as a composite of everything under it, and the blend is not also reported skipped",
    JSON.stringify(blend.result.baked?.map((b) => [b.id, b.start_frame, b.end_frame, b.reasons.map((r) => r.type).join()])) === JSON.stringify([["mul", 15, 30, "blend"]])
    && blend.result.skipped.length === 0 && lanes(blend.text).some(([name]: string[]) => name === "_handoff_composite"), { result: blend.result, lanes: lanes(blend.text) });
  const flash = await bakeOf([{ op: "add_clip", track: "main", src: A, duration: 2 }, { op: "add_effect", type: "flash", at: 0.5 }]);
  check("a whole-video flash bakes only its own window", JSON.stringify(flash.result.baked?.map((b) => [b.id, b.start_frame, b.end_frame])) === JSON.stringify([["settings", 15, 23]]), flash.result.baked);
  const merged = await bakeOf([
    { op: "add_clip", track: "main", src: A, duration: 2 },
    { op: "add_effect", type: "vignette", start: 0.2, duration: 0.5 },
    { op: "add_clip", id: "mul", track: "overlay", src: G, at: 0.5, duration: 0.5, blend: "multiply" },
  ]);
  const composite = merged.result.baked?.[0]?.file, compositeAudio = composite && spawnSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", composite], { encoding: "utf8" }).stdout;
  check("overlapping composites merge into one silent file covering both windows",
    JSON.stringify(merged.result.baked?.map((b) => [b.id, b.start_frame, b.end_frame])) === JSON.stringify([["settings", 6, 30], ["mul", 6, 30]])
    && new Set(merged.result.baked?.map((b) => b.file)).size === 1 && compositeAudio === "", { baked: merged.result.baked, compositeAudio });
  const clear = await bakeOf([{ op: "set_settings", background: "#00000000" }, { op: "add_clip", track: "main", src: G, duration: 2 }, { op: "add_effect", type: "vignette", start: 0.5, duration: 0.5 }]);
  check("a whole-video effect over a transparent background is skipped, not baked into an opaque composite",
    clear.result.baked?.length === 0 && clear.result.skipped.some((s) => s.id === "settings" && s.type === "effects"), clear.result);
  const late = await bakeOf([
    { op: "set_settings", duration: 1 },
    { op: "add_clip", track: "main", src: G, duration: 1 },
    { op: "add_clip", track: "voice", src: MU, at: 0, duration: 1 },
    { op: "add_clip", track: "music", src: MU, at: 2, duration: 1 },
  ]);
  check("a ducked bus that starts after the project ends bakes nothing (skipped, no empty file)", late.result.baked?.length === 0 && late.result.skipped.some((s) => s.id === "music"), late.result);
  const tiny = await bakeOf([
    { op: "add_clip", id: "one", track: "main", src: G, duration: 0.005 },
    { op: "add_clip", id: "two", track: "main", type: "color", color: "red", duration: 0.015 },
    { op: "add_clip", id: "three", track: "main", src: G, duration: 1 },
  ]).catch((e) => ({ error: e.code as string }));
  check("clips shorter than one frame are skipped, not baked into an empty range", "result" in tiny && tiny.result.baked?.length === 0 && tiny.result.skipped.map((s) => s.id).join() === "one,two",
    "result" in tiny ? tiny.result : tiny);
  const silentHidden = await bakeOf([
    { op: "add_clip", track: "main", src: G, duration: 1 },
    { op: "add_clip", track: "overlay", src: G, at: 0, duration: 1, mask: { shape: "circle" } },
    { op: "update_track", id: "overlay", set: { hidden: true } },
  ]);
  check("a hidden clip with no sound is skipped, not baked to a silent audio file", silentHidden.result.baked?.length === 0 && silentHidden.result.skipped.length === 1, silentHidden.result);
  const straddle = await bakeOf([
    { op: "set_settings", duration: 1 },
    { op: "add_clip", id: "a", track: "main", type: "color", color: "red", duration: 1.9 },
    { op: "add_clip", id: "b", track: "main", src: G, duration: 2 },
    { op: "add_transition", to: "b", type: "crossfade", duration: 1.0 },
  ]);
  check("a clip whose cut lies past the project end is baked for its dissolve only, not also reported as cut short",
    JSON.stringify(straddle.result.baked?.map((b) => [b.id, b.reasons.map((r) => r.type).join("+")])) === JSON.stringify([["a", "color"], ["b", "transition"]]), straddle.result.baked);
  const ntscBed = await (async () => {
    const project = join(tmp, "bake-case-" + ++n), c = api.create(project, { width: 160, height: 90, fps: 29.97 });
    await api.apply(project, [{ op: "set_settings", duration: 1.7 }, { op: "add_clip", track: "main", type: "color", color: "red", duration: 2 },
      { op: "add_clip", id: "bed", track: "music", src: MU, at: 0, duration: 3 }], { revision: c.revision });
    const out = join(tmp, `case-${n}.fcpxml`);
    await api.exportTimeline(project, { out, bake: true });
    return readFileSync(out, "utf8").match(/<asset-clip[^>]*name="bed"[^>]*>/)?.[0] ?? "";
  })();
  check("native audio-only clips stop at the project end's sample, not at the next picture frame", ntscBed.includes('duration="27227/16000s"'), ntscBed);
  for (const [fps, speed, startAttr, timept] of [[30, 2, 'start="21/4000s"', 'value="2021/2000s"'], [29.97, 1.5, 'start="7/1000s"', 'value="1521/2000s"']] as const) {
    const project = join(tmp, "bake-case-" + ++n), c = api.create(project, { width: 160, height: 90, fps });
    await api.apply(project, [{ op: "add_clip", track: "main", type: "color", color: "red", duration: 1 },
      { op: "add_clip", id: "cue", track: "voice", src: MU, in: 0.0105, at: 0.2, duration: 0.5, speed }], { revision: c.revision });
    const out = join(tmp, `case-${n}.fcpxml`);
    await api.exportTimeline(project, { out, bake: true });
    const cue = readFileSync(out, "utf8").match(/<asset-clip[^>]*name="cue"[\s\S]*?<\/asset-clip>/)?.[0] ?? "";
    check(`a retimed audio clip beside baked picture keeps its sub-frame source start and time map in samples (${fps} fps, speed ${speed})`, cue.includes(startAttr) && cue.includes(timept), cue);
  }
  const below = await (async () => {
    const project = join(tmp, "bake-case-" + ++n), c = api.create(project, { width: 160, height: 90, fps: 30 });
    await api.apply(project, [{ op: "add_track", id: "under", kind: "video", index: 0 }, { op: "add_clip", track: "main", src: G, duration: 3 },
      ...[{ id: "first", at: 0, duration: 1 }, { id: "middle", at: 0.5, duration: 2 }, { id: "last", at: 1.5, duration: 1 }].map((g) => ({ op: "add_clip", track: "under", type: "color", color: "red", ...g }))],
      { revision: c.revision });
    const out = join(tmp, `case-${n}.fcpxml`);
    await api.exportTimeline(project, { out, bake: true });
    return [...readFileSync(out, "utf8").matchAll(/<asset-clip[^>]*name="(first|middle|last)"[^>]*lane="(-?\d+)"|<asset-clip[^>]*lane="(-?\d+)"[^>]*name="(first|middle|last)"/g)]
      .map((x) => (x[1] ?? x[4]) + "@" + (x[2] ?? x[3])).sort();
  })();
  check("baked layers of a track below the storyline stack downward in draw order (the top one nearest the storyline)",
    JSON.stringify(below) === JSON.stringify(["first@-3", "last@-1", "middle@-2"]), below);
  { // the output check runs before the media folder beside the output is staged: a refused output leaves nothing in the project's history folder
    const project = join(tmp, "bake-case-" + ++n), c = api.create(project, { width: 160, height: 90, fps: 30 });
    await api.apply(project, [{ op: "add_clip", track: "main", src: G, duration: 1 }, { op: "add_clip", track: "overlay", type: "color", color: "red", at: 0, duration: 1 }], { revision: c.revision });
    const hist = join(project, ".agentcut"), before = readdirSync(hist).sort().join();
    const err = await api.exportTimeline(project, { out: join(hist, "handoff", "x.otio"), bake: true }).then(() => null, (e) => e);
    check("a bake into the history folder is refused before anything is written there", err?.code === "output_is_source" && readdirSync(hist).sort().join() === before,
      { err: err?.code, before, after: readdirSync(hist) });
  }
  const plain = await bakeOf([{ op: "add_clip", track: "main", src: G, duration: 1 }]);
  check("a bake that bakes nothing leaves no media folder", plain.result.baked?.length === 0 && !readdirSync(tmp).some((f) => f.startsWith(`case-${n}.otio.media`)), plain.result);
  const cut = await bakeOf([{ op: "set_settings", duration: 1.7 }, { op: "add_clip", track: "main", src: G, duration: 1.7 }, { op: "add_clip", id: "bed", track: "music", src: MU, duration: 14 }]);
  const bed = JSON.parse(cut.text).tracks.children.find((t: any) => t.name === "music")?.children.find((c: any) => c.name === "bed");
  check("a bake that bakes nothing still stops native audio at the project end", cut.result.baked?.length === 0 && bed?.source_range.duration.value === 51, bed?.source_range);
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all export checks passed"}  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
