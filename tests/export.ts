// Interchange export test: builds a small edit through the API, exports FCPXML + OTIO and checks the structure.
// Run: bun tests/export.ts [--keep]          (needs ffmpeg on PATH)
// Optional real roundtrip: AGENTCUT_OTIO_PY=/path/to/python (with `pip install opentimelineio otio-fcpx-xml-adapter`)
// reads both files back with OpenTimelineIO and compares track counts, clip ranges and durations.
// Optional DTD check: AGENTCUT_FCPXML_DTD=/path/to/FCPXMLv1_10.dtd (uses xmllint).
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, failures, ff, removeTmp } from "./harness.ts";

const tmp = mkdtempSync(join(tmpdir(), "agentcut-export-"));
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
const { EditError, resolve } = await import("../src/model.ts");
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

console.log("local publish kit and chapters");
{
  const pub = join(tmp, "short-publish");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "set_settings", duration: 1.03 },
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 },
    { op: "add_captions", max_words: 1, words: [{ text: "Crossing", start: 0.5, end: 1.2 }, { text: "Beyond", start: 1.4, end: 1.8 }] },
  ], { revision: c.revision });
  for (const subtitles of ["srt", "vtt"] as const) {
    const kit = await api.publishKit(pub, { revision: edit.revision, copy: { title: "Reviewed", description: "", tags: [] }, subtitles });
    const sidecar = readFileSync(join(kit.output, `subtitles.${subtitles}`), "utf8"), sep = subtitles === "srt" ? "," : ".";
    const video = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(kit.output, "video.mp4")], { encoding: "utf8" });
    check(`publish ${subtitles} truncates a crossing cue at the encoded frame boundary and drops a later cue`, video.status === 0 && Number(video.stdout) === 1
      && sidecar.includes(`00:00:00${sep}500 --> 00:00:01${sep}000\nCrossing`) && !sidecar.includes("Beyond"), sidecar);
  }
}
{
  const pub = join(tmp, "publish");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "add_clip", track: "main", src: A, in: 2, duration: 1, speed: 2 },
    { op: "add_clip", track: "main", src: A, in: 0.5, duration: 1 },
    { op: "add_captions", words: [{ text: "Caption", start: 0.15, end: 0.65 }] },
  ], { revision: c.revision });
  const p = new Project(pub);
  const asset = p.load().tracks[0].clips[0].asset!;
  const outline = { revision: edit.revision, asset, chapters: [
    { title: "Moved later", start: 0.8, end: 1 }, { title: "Cut", start: 1.6, end: 1.8 }, { title: "Now first", start: 2.8, end: 3 },
  ] };
  const out = await api.exportOutline(pub, outline);
  check("outline drops cut words, reorders surviving chapters and maps speed and trim", out.text === "0:00 Now first\n0:01 Moved later\n"
    && out.chapters[0].word_time === 0.4 && out.chapters[1].word_time === 1.3 && out.removed.join() === "1" && !out.youtube_ready, out);
  const req = { revision: edit.revision, output: join(tmp, "deliverable"), copy: { title: "Reviewed title", description: "", tags: ["one"] },
    poster: { time: "250ms", text: "Poster", preset: "subtitle_box" }, subtitles: "vtt" as const, zip: true };
  const stale = await api.publishKit(pub, { ...req, revision: c.revision }).catch((e) => e);
  check("stale kit fails before writing any destination", stale.code === "conflict" && !existsSync(req.output), stale);
  let concurrent: Promise<unknown> | undefined;
  const kit = await api.publishKit(pub, req, undefined, () => {
    concurrent ??= api.apply(pub, [{ op: "add_clip", track: "main", type: "color", color: "black", duration: 2 }], { revision: edit.revision });
  });
  await concurrent;
  const manifest = JSON.parse(readFileSync(join(kit.output, "manifest.json"), "utf8"));
  const video = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(kit.output, "video.mp4")], { encoding: "utf8" });
  check("all kit artifacts use the accepted revision, even as a later edit lands", p.load().revision === edit.revision + 1 && manifest.revision === edit.revision
    && manifest.poster.time === 0.25 && video.status === 0 && Number(video.stdout) === 2 && readFileSync(join(kit.output, "subtitles.vtt"), "utf8").includes("Caption"), manifest);
  check("post copy is verbatim and poster is a PNG", JSON.stringify(JSON.parse(readFileSync(join(kit.output, "post-copy.json"), "utf8"))) === JSON.stringify(req.copy)
    && readFileSync(join(kit.output, "poster.png")).subarray(1, 4).toString() === "PNG");
  const zip = readFileSync(kit.zip!);
  const names: string[] = [];
  for (let d = zip.readUInt32LE(zip.length - 6); zip.readUInt32LE(d) === 0x02014b50;) {
    const n = zip.readUInt16LE(d + 28), name = zip.toString("utf8", d + 46, d + 46 + n), l = zip.readUInt32LE(d + 42);
    const b = l + 30 + zip.readUInt16LE(l + 26), size = zip.readUInt32LE(d + 24);
    check(`ZIP stores ${name} byte-for-byte`, zip.readUInt16LE(d + 10) === 0 && zip.subarray(b, b + size).equals(readFileSync(join(kit.output, name))));
    names.push(name); d += 46 + n;
  }
  check("ZIP contains exactly the manifest files in sorted order", names.join() === Object.values(manifest.files).sort().join(), names);
  const exists = await api.publishKit(pub, { ...req, revision: p.load().revision }).catch((e) => e);
  check("existing kit cannot be replaced or leave a staging directory", exists.code === "output_exists" && !readdirSync(tmp).some((n) => n.startsWith("deliverable.part-")), exists);
}

{
  const pub = join(tmp, "muted-outline");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "set_settings", duration: 36 },
    { op: "add_clip", track: "voice", src: MU, in: 0, duration: 1, at: 0 },
    { op: "add_clip", track: "voice", src: MU, in: 1, duration: 1, at: 12, muted: true },
    { op: "add_clip", track: "music", src: MU, in: 2, duration: 1, at: 24 },
    { op: "update_track", id: "music", muted: true },
  ], { revision: c.revision });
  const asset = new Project(pub).load().tracks.find((t) => t.id === "voice")!.clips[0].asset!;
  const out = await api.exportOutline(pub, { revision: edit.revision, asset, chapters: [
    { title: "Played", start: 0.1, end: 0.2 }, { title: "Muted clip", start: 1.1, end: 1.2 }, { title: "Muted track", start: 2.1, end: 2.2 },
  ] });
  check("muted audio-only clips and tracks cannot contribute outline chapters", out.text === "0:00 Played\n" && out.removed.join() === "1,2" && !out.youtube_ready, out);
}

{
  const pub = join(tmp, "detached-outline");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const detached = await api.apply(pub, [
    { op: "add_clip", track: "main", src: A, id: "speaker", duration: 2 },
    { op: "detach_audio", id: "speaker", track: "voice" },
  ], { revision: c.revision });
  const tracks = new Project(pub).load().tracks;
  const asset = tracks[0].clips[0].asset!, audio = tracks.find((t) => t.id === "voice")!.clips[0].id;
  const shifted = await api.apply(pub, [{ op: "update_clip", id: audio, offset: 1 }], { revision: detached.revision });
  const chapters = [{ title: "Speech", start: 0.8, end: 0.9 }];
  const voice = await api.exportOutline(pub, { revision: shifted.revision, asset, chapters });
  check("outline uses the shifted detached take when only the detached audio plays", voice.chapters.length === 1 && voice.chapters[0].word_time === 1.8, voice);
  const switched = await api.apply(pub, [
    { op: "update_track", id: "voice", muted: true },
    { op: "update_clip", id: "speaker", muted: false },
  ], { revision: shifted.revision });
  const embedded = await api.exportOutline(pub, { revision: switched.revision, asset, chapters });
  check("outline falls back to audible embedded audio even while the muted take remains linked", embedded.chapters.length === 1
    && embedded.chapters[0].word_time === 0.8 && embedded.removed.length === 0, embedded);
}

{
  const pub = join(tmp, "padded-poster");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "set_settings", duration: 3 },
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 },
    { op: "add_clip", track: "overlay", type: "shape", shape: "rect", fill: "red", size: [32, 32], x: 24, y: 24, until_end: true },
  ], { revision: c.revision });
  const kit = await api.publishKit(pub, { revision: edit.revision, copy: { title: "Reviewed", description: "", tags: [] },
    poster: { time: 2, text: "Title", preset: "subtitle_box" } });
  const frame = spawnSync("ffmpeg", ["-v", "error", "-ss", "2", "-i", join(kit.output, "video.mp4"), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  const img = await loadImage(readFileSync(join(kit.output, "poster.png")));
  const ctx = createCanvas(img.width, img.height).getContext("2d");
  ctx.drawImage(img, 0, 0);
  const posterCorner = [...ctx.getImageData(24, 24, 1, 1).data].slice(0, 3);
  const offset = 3 * (24 * img.width + 24), videoCorner = [...frame.stdout.subarray(offset, offset + 3)];
  const rgba = ctx.getImageData(0, 0, img.width, img.height).data;
  const hasTitleBox = rgba.some((v, i) => i % 4 === 0 && v === 255 && rgba[i + 1] === 214 && rgba[i + 2] === 10);
  check("poster title does not extend an until_end layer into padded video", frame.status === 0 && videoCorner.join() === "0,0,0"
    && posterCorner.join() === "0,0,0" && hasTitleBox, { posterCorner, videoCorner, hasTitleBox, ffmpegStatus: frame.status, ffmpegError: frame.stderr.toString() });
}

{ // zed: every field of a publish or outline request is checked before any work, with the field in error.path
  const pub = join(tmp, "publish-requests"), built = (p: string) => readdirSync(join(p, "renders")).length > 0;
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [{ op: "add_clip", track: "music", src: MU, duration: 1 }, { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 }], { revision: c.revision });
  const asset = new Project(pub).load().tracks.find((t) => t.clips.some((x) => x.asset))!.clips[0].asset!;
  const copy = { title: "Reviewed", description: "", tags: [] as string[] }, base = { revision: edit.revision, copy };
  const refused = async (f: () => Promise<unknown>) => { try { await f(); return { code: "ok" }; } catch (e: any) { return { code: e.code, path: e.path }; } };
  const kits: [string, Record<string, unknown>, string, string?][] = [
    ["an unknown request field", { ...base, views: 1 }, "unknown_field", "publish_kit.views"],
    ["an unknown copy field", { ...base, copy: { ...copy, views: 1 } }, "unknown_field", "copy.views"],
    ["copy that is not an object", { ...base, copy: "Reviewed" }, "bad_value", "copy"],
    ["a blank title", { ...base, copy: { ...copy, title: "  " } }, "bad_value", "copy.title"],
    ["a missing description", { ...base, copy: { title: "Reviewed", tags: [] } }, "bad_value", "copy.description"],
    ["a blank tag", { ...base, copy: { ...copy, tags: ["ok", " "] } }, "bad_value", "copy.tags"],
    ["an unknown poster field", { ...base, poster: { frame: 1 } }, "unknown_field", "poster.frame"],
    ["a poster time that is neither seconds nor a timecode", { ...base, poster: { time: true } }, "bad_value", "poster.time"],
    ["blank poster text", { ...base, poster: { text: " " } }, "bad_value", "poster.text"],
    ["a poster preset with no poster text", { ...base, poster: { preset: "subtitle_box" } }, "bad_value", "poster.preset"],
    ["an unknown poster preset", { ...base, poster: { text: "Title", preset: "no_such_preset" } }, "bad_value", "poster.preset"],
    ["subtitles that are neither srt nor vtt", { ...base, subtitles: "ass" }, "bad_value", "subtitles"],
    ["a zip that is not a boolean", { ...base, zip: "yes" }, "bad_value", "zip"],
    ["no revision", { copy }, "missing_revision"],
    ["an empty output", { ...base, output: "" }, "bad_value", "output"],
    ["a poster time at the end of the timeline", { ...base, poster: { time: 1 } }, "bad_value"],
    ["a negative poster time", { ...base, poster: { time: -0.5 } }, "bad_value"],
    ["subtitles with no captions", { ...base, subtitles: "srt" }, "empty"],
  ];
  for (const [what, req, code, path] of kits) {
    const r = await refused(() => api.publishKit(pub, req as any));
    check(`publish_kit refuses ${what}: ${code}${path ? ` at ${path}` : ""}`, r.code === code && (!path || r.path === path), r);
  }
  const chapter = { title: "One", start: 0.1, end: 0.2 }, ol = { revision: edit.revision, asset, chapters: [chapter] };
  const outlines: [string, Record<string, unknown>, string, string?][] = [
    ["an unknown request field", { ...ol, format: "youtube" }, "unknown_field", "export_outline.format"],
    ["no asset", { ...ol, asset: "" }, "bad_value", "asset"],
    ["no chapters", { ...ol, chapters: [] }, "bad_value", "chapters"],
    ["an unknown chapter field", { ...ol, chapters: [{ ...chapter, time: 0 }] }, "unknown_field", "chapters[0].time"],
    ["a blank chapter title", { ...ol, chapters: [{ ...chapter, title: " " }] }, "bad_value", "chapters[0].title"],
    ["a chapter that ends at its start", { ...ol, chapters: [{ ...chapter, end: 0.1 }] }, "bad_value", "chapters[0]"],
    ["an asset the project does not have", { ...ol, asset: "a99" }, "not_found"],
    ["no revision", { asset, chapters: [chapter] }, "missing_revision"],
  ];
  for (const [what, req, code, path] of outlines) {
    const r = await refused(() => api.exportOutline(pub, req as any));
    check(`export_outline refuses ${what}: ${code}${path ? ` at ${path}` : ""}`, r.code === code && (!path || r.path === path), r);
  }
  const blank = join(tmp, "publish-blank"), bc = api.create(blank, { width: 320, height: 180, fps: 12 });
  const empty = await refused(() => api.publishKit(blank, { revision: bc.revision, copy }));
  check("publish_kit of an empty timeline is code empty and writes nothing", empty.code === "empty" && !built(blank), empty);
  const pj = join(pub, "project.json"), saved = readFileSync(pj, "utf8"), broken = JSON.parse(saved);
  broken.tracks[0].clips[0].volume = 9;
  writeFileSync(pj, JSON.stringify(broken));
  const invalid = [await refused(() => api.publishKit(pub, base)), await refused(() => api.exportOutline(pub, ol))];
  writeFileSync(pj, saved);
  check("publish_kit and export_outline of an invalid project.json are invalid_timeline", invalid.every((r) => r.code === "invalid_timeline"), invalid);
  const own = join(pub, "project.json");
  const onSource = [await refused(() => api.publishKit(pub, { ...base, output: own })), await refused(() => api.exportOutline(pub, { ...ol, output: own }))];
  check("publish_kit and export_outline over project.json are output_is_source, the file unchanged", onSource.every((r) => r.code === "output_is_source") && readFileSync(pj, "utf8") === saved, onSource);
  const pending = await api.apply(pub, [{ op: "add_clip", track: "overlay", src: A, id: "framed", duration: 1, size: [90, 160] }, { op: "auto_reframe", id: "framed" }], { revision: edit.revision });
  const unprepared = await refused(() => api.publishKit(pub, { revision: pending.revision, copy }));
  check("publish_kit of a timeline with a pending vision request is not_prepared and writes nothing", unprepared.code === "not_prepared" && !built(pub), unprepared);
  const stopped = new AbortController(), aside = join(tmp, "publish-stopped", "kit");
  stopped.abort(new EditError("stopped by zed", "aborted"));
  const early = await refused(() => api.publishKit(pub, { ...base, revision: pending.revision, output: aside }, stopped.signal));
  check("publish_kit stopped before it starts is aborted and makes no folder", early.code === "aborted" && !existsSync(join(tmp, "publish-stopped")), early);
}
{ // zed: the default poster is the middle frame, and the poster title has no enter or exit animation
  const pub = join(tmp, "publish-middle");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 1 },
    { op: "add_clip", track: "main", type: "color", color: "white", duration: 1 },
  ], { revision: c.revision });
  let most = 0;
  const kit = await api.publishKit(pub, { revision: edit.revision, copy: { title: "Reviewed", description: "", tags: [] }, poster: { text: "Middle", preset: "subtitle_box" }, zip: true },
    undefined, (d, n) => { most = Math.max(most, d / n); });
  check("a kit's progress stops short of done while the files after the video (copy, manifest, ZIP) remain", most > 0.9 && most <= 0.95, most);
  const img = await loadImage(readFileSync(join(kit.output, "poster.png")));
  const ctx = createCanvas(img.width, img.height).getContext("2d");
  ctx.drawImage(img, 0, 0);
  const corner = [...ctx.getImageData(2, 2, 1, 1).data].slice(0, 3), rgba = ctx.getImageData(0, 0, img.width, img.height).data;
  const box = rgba.some((v, i) => i % 4 === 0 && v === 255 && rgba[i + 1] === 214 && rgba[i + 2] === 10);
  const manifest = JSON.parse(readFileSync(join(kit.output, "manifest.json"), "utf8"));
  check("a poster with no time is the middle frame, its title fully shown, and the manifest names time, text and preset", kit.poster.time === 1 && corner.join() === "255,255,255" && box
    && JSON.stringify(manifest.poster) === JSON.stringify({ time: 1, text: "Middle", preset: "subtitle_box" }), { poster: kit.poster, corner, box, manifest: manifest.poster });
  check("  and the kit passes on the render's warnings (a timeline with no sound)", Array.isArray(kit.warnings) && (kit.warnings as string[]).some((w) => /no audible clips/.test(w)), kit.warnings);
  const first = await api.publishKit(pub, { revision: edit.revision, copy: { title: "Reviewed", description: "", tags: [] }, poster: { time: 0, text: "First", preset: "subtitle_box" } });
  const img0 = await loadImage(readFileSync(join(first.output, "poster.png"))), ctx0 = createCanvas(img0.width, img0.height).getContext("2d");
  ctx0.drawImage(img0, 0, 0);
  const rgba0 = ctx0.getImageData(0, 0, img0.width, img0.height).data;
  check("a poster at 0 s shows its title whole: the preset's enter animation is not drawn", rgba0.some((v, i) => i % 4 === 0 && v === 255 && rgba0[i + 1] === 214 && rgba0[i + 2] === 10));
}
{ // zed: a kit draws text in a font from the project's fonts/ folder, as a render does
  const pub = join(tmp, "publish-font");
  mkdirSync(join(pub, "fonts"), { recursive: true });
  copyFileSync(join(import.meta.dir, "../node_modules/@astryxdesign/theme-neutral/fonts/figtree-latin-700-normal.woff2"), join(pub, "fonts", "Brand.woff2"));
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [ // long enough for more than one render worker: each worker process must find the project's fonts too
    { op: "add_clip", track: "main", type: "color", color: "black", duration: 7 },
    { op: "add_clip", track: "text", text: "Brand", font: "Figtree Light", at: 0, duration: 7 },
  ], { revision: c.revision });
  let kit: any;
  try { kit = await api.publishKit(pub, { revision: edit.revision, copy: { title: "Reviewed", description: "", tags: [] } }); } catch (e: any) { kit = { code: e.code, message: e.message }; }
  check("publish_kit renders a font the project's fonts/ folder holds, in every render worker", !!kit.output && existsSync(join(kit.output, "video.mp4")), kit);
}
{ // zed: a kit's ZIP is a plain store-only ZIP32: CRC-32 per entry, a fixed date, the four-GiB limit, and a stop that reads as aborted
  const { storeZip, tableCrc32 } = await import("../src/publish-zip.ts");
  const zlib = await import("node:zlib");
  const z = join(tmp, "zip-parts");
  mkdirSync(z);
  const body = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31 + (i >> 9)) & 255));
  writeFileSync(join(z, "b.bin"), body); writeFileSync(join(z, "a.txt"), "first\n");
  await storeZip(z, ["b.bin", "a.txt"], join(z, "out.zip"));
  const zip = readFileSync(join(z, "out.zip")), entries: { name: string; crc: number; date: number; flags: number; ok: boolean }[] = [];
  for (let d = zip.readUInt32LE(zip.length - 6); zip.readUInt32LE(d) === 0x02014b50;) {
    const n = zip.readUInt16LE(d + 28), name = zip.toString("utf8", d + 46, d + 46 + n), l = zip.readUInt32LE(d + 42), b = l + 30 + zip.readUInt16LE(l + 26);
    const data = zip.subarray(b, b + zip.readUInt32LE(d + 24));
    entries.push({ name, crc: zip.readUInt32LE(d + 16), date: zip.readUInt16LE(d + 14), flags: zip.readUInt16LE(d + 8),
      ok: data.equals(readFileSync(join(z, name))) && zip.readUInt32LE(d + 16) === (zlib.crc32 ?? tableCrc32)(data) && zip.readUInt16LE(l + 12) === 33 });
    d += 46 + n;
  }
  const unzip = spawnSync("unzip", ["-t", join(z, "out.zip")], { encoding: "utf8" });
  check("storeZip entries carry the CRC-32 of their bytes, the 1980-01-01 date and only the data-descriptor flag, and unzip tests the archive clean", entries.length === 2 && entries.every((e) => e.ok && e.date === 33 && e.flags === 8)
    && (unzip.error !== undefined || (unzip.status === 0 && /No errors/.test(unzip.stdout))), { entries, unzip: unzip.error ? "no unzip" : unzip.stdout.slice(-200) });
  check("the table CRC-32 (Node 22.0/22.1, no zlib.crc32) matches zlib's, also continued across chunks", tableCrc32(Buffer.alloc(0)) === 0
    && tableCrc32(body.subarray(70_000), tableCrc32(body.subarray(0, 70_000))) === (zlib.crc32 ? zlib.crc32(body) : tableCrc32(body)) && tableCrc32(Buffer.from("123456789")) === 0xcbf43926);
  const big = join(z, "huge.bin"), fd = openSync(big, "w");
  try { ftruncateSync(fd, 2 ** 32); } finally { closeSync(fd); }
  let large: any;
  try { await storeZip(z, ["huge.bin"], join(z, "huge.zip")); } catch (e) { large = e; }
  rmSync(big);
  check("a kit past the ZIP32 limit is too_large before any byte is written", large?.code === "too_large" && !existsSync(join(z, "huge.zip")), large);
  writeFileSync(join(z, "c.bin"), Buffer.alloc(64 << 20, 1));
  const stop = new AbortController();
  const zipping = storeZip(z, ["c.bin", "a.txt"], join(z, "stopped.zip"), stop.signal);
  setImmediate(() => stop.abort(new EditError("stopped by zed", "aborted")));
  let stopped: any;
  try { await zipping; } catch (e) { stopped = e; }
  check("a ZIP stopped mid-file rejects with the stop's own reason (code aborted), so a cancelled job reads as cancelled", stopped?.code === "aborted" && stopped.message === "stopped by zed", { code: stopped?.code, name: stopped?.name, message: stopped?.message });
  let exists: any;
  try { await storeZip(z, ["a.txt"], join(z, "out.zip")); } catch (e) { exists = e; }
  check("storeZip never writes over a file at its output name", exists?.code === "EEXIST" && readFileSync(join(z, "out.zip")).equals(zip), exists?.code);
}
{ // zed: chapter titles, the hour clock, the 10-second rule, chapters past the end, same-second words and an outline file
  const pub = join(tmp, "outline-rules");
  const c = api.create(pub, { width: 320, height: 180, fps: 12 });
  const edit = await api.apply(pub, [
    { op: "set_settings", duration: 36 },
    { op: "add_clip", track: "voice", src: MU, in: 0, duration: 1, at: 2 },
    { op: "add_clip", track: "voice", src: MU, in: 1, duration: 1, at: 12 },
    { op: "add_clip", track: "voice", src: MU, in: 2, duration: 1, at: 24 },
    { op: "add_clip", track: "music", src: MU, id: "back", in: 3, duration: 1, at: 30, reverse: true },
  ], { revision: c.revision });
  const asset = new Project(pub).load().tracks.find((t) => t.id === "voice")!.clips[0].asset!;
  const chapters = [{ title: "  Opening   words ", start: 0.2, end: 0.3 }, { title: "Twelve", start: 1.2, end: 1.3 }, { title: "Same second", start: 1.5, end: 1.6 }, { title: "Twenty four", start: 2.2, end: 2.3 }];
  const file = join(tmp, "chapters.txt");
  const ready = await api.exportOutline(pub, { revision: edit.revision, asset, chapters, output: file });
  check("three chapters ten seconds apart are YouTube-ready: the first at 0:00, titles single-spaced, a same-second word dropped with a warning, a reversed clip unmapped, the text written to the file",
    ready.youtube_ready && ready.text === "0:00 Opening words\n0:12 Twelve\n0:24 Twenty four\n" && readFileSync(file, "utf8") === ready.text && ready.output === file
    && ready.removed.length === 0 && ready.unmapped.join() === "back" && ready.warnings.length === 1 && /1 additional chapter occurrence/.test(ready.warnings[0]), ready);
  const short = await api.apply(pub, [{ op: "set_settings", duration: 30 }], { revision: edit.revision });
  const tight = await api.exportOutline(pub, { revision: short.revision, asset, chapters: [chapters[0], chapters[1], chapters[3]] });
  check("a last chapter shorter than ten seconds is not YouTube-ready", !tight.youtube_ready && tight.chapters.length === 3 && /YouTube requires/.test(tight.warnings[0]), tight);
  const cutShort = await api.apply(pub, [{ op: "set_settings", duration: 13 }], { revision: short.revision });
  const past = await api.exportOutline(pub, { revision: cutShort.revision, asset, chapters: [chapters[0], chapters[1], chapters[3]] });
  check("a chapter word after the end of the timeline is removed", past.text === "0:00 Opening words\n0:12 Twelve\n" && past.removed.join() === "2", past);
  const hour = await api.apply(pub, [{ op: "set_settings", duration: 3700 }, { op: "add_clip", track: "voice", src: MU, in: 5, duration: 1, at: 3600 }], { revision: cutShort.revision });
  const late = await api.exportOutline(pub, { revision: hour.revision, asset, chapters: [chapters[0], { title: "Hour mark", start: 5.2, end: 5.3 }] });
  check("a chapter past an hour is stamped h:mm:ss", late.text === "0:00 Opening words\n1:00:00 Hour mark\n", late.text);
  const gone = await api.exportOutline(pub, { revision: hour.revision, asset, chapters: [{ title: "Never played", start: 9.2, end: 9.3 }] }).catch((e) => e);
  check("an outline whose words all fell out of the edit is code empty", gone.code === "empty", gone);
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all export checks passed"}  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
