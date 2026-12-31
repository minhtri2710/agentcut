// Pro trimming/audio ops: detach_audio, j_cut, l_cut, slip_clip, roll_edit, slide_clip (numbers, errors, audio render).
// Run: bun tests/edit-ops.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { VIDEO_FACTS as VF } from "./video-facts.ts";
import { applyLatest, check, clipOf, failures, ff, makeTmp, probeValue, removeTmp } from "./harness.ts";

const tmp = makeTmp("editops");
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store - set before importing the api
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const api = await import("./author-api.ts");
// most rows here are about ops, not concurrency: a write reads the project's revision (info) and applies at it. The rows about revisions, conflicts and the history
// (authors, undo, redo, the replace_timeline block, the empty batch) pass theirs by hand.
const { applyOps } = await import("../src/ops.ts");
const { PAIR } = await import("../src/model.ts");
const { playsFrom } = await import("../src/pair.ts");
const { MAX_HISTORY } = await import("../src/project.ts");
const { newTimeline, validate, resolve, canLoop, parseColor, totalDuration } = await import("../src/model.ts");

const t0 = performance.now();
const near = (a: unknown, b: number, eps = 1e-3) => typeof a === "number" && Math.abs(a - b) < eps;

const m = join(tmp, "media");
mkdirSync(m);
console.log("media ->", tmp);
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-shortest", "-pix_fmt", "yuv420p", join(m, "a.mp4"));
ff("-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=660:duration=6", "-shortest", "-pix_fmt", "yuv420p", join(m, "b.mp4"));
ff("-f", "lavfi", "-i", "color=c=blue:size=640x360:rate=30:duration=3", "-pix_fmt", "yuv420p", join(m, "silent.mp4"));
ff("-f", "lavfi", "-i", "gradients=size=400x400:n=3", "-frames:v", "1", join(m, "p.png"));

console.log("async probing");
{
  let responsive = false;
  const tick = setImmediate(() => { responsive = true; });
  const info = await api.probe(join(m, "a.mp4"));
  clearImmediate(tick);
  check("probing yields to the event loop and keeps the media record", responsive && info.kind === "video" && near(info.duration, 6) && info.has_audio, info);
  const cached = await api.probe(join(m, "a.mp4"));
  check("an async probe cache hit returns a separate record", cached !== info && JSON.stringify(cached) === JSON.stringify(info));
  const empty = join(m, "empty.mp4");
  writeFileSync(empty, "");
  for (const [path, code] of [[empty, "bad_media"], [join(m, "missing.mp4"), "not_found"]]) {
    try { await api.probe(path); check(`probe rejects ${code}`, false); }
    catch (e: any) { check(`probe rejects ${code}`, e.code === code, { code: e.code, message: e.message }); }
  }
  const original = newTimeline(640, 360, 30), [unchanged, results] = await applyOps(null as any, original, []);
  check("an empty async batch returns an unchanged copy and no results", unchanged !== original && JSON.stringify(unchanged) === JSON.stringify(original) && results.length === 0);
}

const P = join(tmp, "proj");
api.create(P, { preset: "720p" });
const apply = async (ops: any[], dryRun = false) => (await applyLatest(P, ops, { dryRun })).results;
const one = async (o: any, dryRun = false) => (await apply([o], dryRun))[0];
async function fails(o: any, code: string, name: string) {
  try { await one(o); check(name, false, "no error"); }
  catch (e: any) { check(name, e.code === code && !!e.hint, { code: e.code, message: e.message, hint: e.hint }); }
}
const tl = async () => (await api.info(P, "json")).timeline;
const clip = (id: string) => clipOf(P, id);

await apply([
  { op: "add_clip", track: "main", src: join(m, "a.mp4"), in: 1, duration: 3 },   // vid1 0..3
  { op: "add_clip", track: "main", src: join(m, "b.mp4"), in: 1.5, duration: 3 }, // vid2 3..6
  { op: "add_clip", track: "main", src: join(m, "a.mp4"), in: 0, duration: 2 },   // vid3 6..8
  { op: "add_clip", track: "overlay", src: join(m, "silent.mp4"), at: 0, duration: 1, size: ["20%", "20%"] }, // vid4
  { op: "add_clip", track: "overlay", src: join(m, "p.png"), at: 1, duration: 1, size: ["20%", "20%"] },     // img1
]);

console.log("detach_audio");
const d = await one({ op: "detach_audio", id: "vid1" });
check("detach returns ids", d.id === "vid1" && d.audio === "aud1" && d.track === "dialogue", d);
const a1 = (await clip("aud1")), dlg = (await tl()).tracks.find((t: any) => t.id === "dialogue");
check("dialogue track created as an audio track with no role (it ducks nothing)", dlg?.kind === "audio" && dlg.role === undefined, dlg);
check("audio clip mirrors video", a1.attach_to === "vid1" && a1.offset === 0 && a1.in === 1 && a1.duration === 3 && a1.start === 0 && a1.asset === (await clip("vid1")).asset, a1);
check("video muted", (await clip("vid1")).muted === true);
await fails({ op: "detach_audio", id: "vid1" }, "already_detached", "detach twice -> already_detached");
await fails({ op: "detach_audio", id: "vid4" }, "no_audio", "silent video -> no_audio");
await one({ op: "set_keyframes", id: "vid3", prop: "speed", keyframes: [[0, 1], [1, 2]] });
await fails({ op: "detach_audio", id: "vid3" }, "unsupported", "speed-ramped video -> unsupported (its sound follows the ramp on the clip)");
await one({ op: "set_keyframes", id: "vid3", prop: "speed", keyframes: null });
try { await one({ op: "set_keyframes", id: "vid1", prop: "speed", keyframes: [[0, 1], [1, 2]] }); check("set_keyframes speed on a video with detached audio is refused", false, "no error"); }
catch (e: any) { const is = JSON.stringify(e.details?.issues); check("set_keyframes speed on a video with detached audio is refused, naming both ids and a way out", e.code === "validation_failed" && /vid1/.test(is) && /aud1/.test(is) && /attach_audio id=vid1/.test(is + e.hint), { code: e.code, issues: is }); }
await fails({ op: "detach_audio", id: "img1" }, "bad_type", "image -> bad_type");
await fails({ op: "detach_audio", id: "aud1" }, "bad_type", "audio clip -> bad_type");
await fails({ op: "detach_audio", id: "vid1", track: "main" }, "already_detached", "already detached wins over bad track");
await fails({ op: "detach_audio", id: "vid3", track: "main" }, "bad_track", "non-audio track -> bad_track");
await fails({ op: "detach_audio" }, "missing_arg", "missing id -> missing_arg");

console.log("j_cut");
const j = await one({ op: "j_cut", id: "main#1", seconds: 0.5, crossfade: 0.2 });
const a2 = (await clip("aud2"));
check("auto-detached", j.detached === true && j.audio === "aud2" && (await clip("vid2")).muted === true, j);
check("audio leads by 0.5", near(a2.in, 1.0) && near(a2.offset, -0.5) && near(a2.duration, 3.5) && near(a2.start, 2.5) && a2.fade_in === 0.2, a2);
check("picture unchanged", near((await clip("vid2")).start, 3) && near((await clip("vid2")).duration, 3) && near((await clip("vid2")).in, 1.5));
check("reports previous audio underneath", j.under?.includes("aud1"), j);
const jc = await one({ op: "j_cut", id: "vid2", seconds: 5 }, true);
check("lead clamped to source in-point", jc.clamped?.applied === 1 && near(jc.audio_in, 0) && near(jc.audio_start, 1.5) && jc.clamped.reason === "source media", jc);
await fails({ op: "j_cut", id: "main#0", seconds: 0.5 }, "out_of_range", "j_cut on clip at 0 -> out_of_range");
await fails({ op: "j_cut", id: "vid2", seconds: -1 }, "bad_amount", "negative seconds -> bad_amount");
await fails({ op: "j_cut", id: "vid2" }, "missing_arg", "missing seconds -> missing_arg");

console.log("l_cut");
const l = await one({ op: "l_cut", id: "vid1", seconds: 1 });
check("audio tail +1", near((await clip("aud1")).duration, 4) && near((await clip("aud1")).in, 1) && near((await clip("aud1")).start, 0) && near((await clip("vid1")).duration, 3), (await clip("aud1")));
check("l_cut reports overlap", l.under?.includes("aud2"), l);
const lc = await one({ op: "l_cut", id: "aud1", seconds: 10 }, true);
check("tail clamped to source end (accepts audio id)", lc.clamped?.applied === 1 && near(lc.audio_duration, 5), lc);

console.log("slip_clip");
const s = await one({ op: "slip_clip", id: "vid2", by: 0.5 });
check("video slipped", near(s.in, 2) && near((await clip("vid2")).start, 3) && near((await clip("vid2")).duration, 3), s);
check("detached audio slipped too", near((await clip("aud2")).in, 1.5) && near((await clip("aud2")).start, 2.5), (await clip("aud2")));
await fails({ op: "slip_clip", id: "vid2", by: -3 }, "out_of_range", "slip before source start -> out_of_range");
await fails({ op: "slip_clip", id: "vid2", by: 1.6 }, "out_of_range", "slip past source end -> out_of_range");
await fails({ op: "slip_clip", id: "img1", by: 0.5 }, "bad_type", "slip image -> bad_type");

console.log("roll_edit (magnetic)");
const r = await one({ op: "roll_edit", id: "main#1", by: 0.5 });
check("cut moved later", near((await clip("vid2")).duration, 3.5) && near((await clip("vid3")).in, 0.5) && near((await clip("vid3")).duration, 1.5) && near((await clip("vid3")).start, 6.5), r);
check("outgoing detached audio rolled", near((await clip("aud2")).duration, 4) && near((await clip("aud2")).in, 1.5), (await clip("aud2")));
check("total length unchanged", near((await api.info(P)).duration, 8));
await fails({ op: "roll_edit", id: "main#-1", by: 0.5 }, "no_next", "roll last clip -> no_next");
await fails({ op: "roll_edit", id: "vid2", by: -4 }, "out_of_range", "roll too far -> out_of_range");
await fails({ op: "roll_edit", id: "vid2", by: 1.2 }, "out_of_range", "roll past source -> out_of_range");

console.log("slide_clip (magnetic)");
const sl = await one({ op: "slide_clip", id: "vid2", by: -0.5 });
check("prev shortened, next extended", near((await clip("vid1")).duration, 2.5) && near((await clip("vid3")).in, 0) && near((await clip("vid3")).duration, 2) && near((await clip("vid2")).start, 2.5), sl);
check("prev detached audio follows, slid clip audio follows", near((await clip("aud1")).duration, 3.5) && near((await clip("aud2")).start, 2), [(await clip("aud1")), (await clip("aud2"))]);
check("content of slid clip unchanged", near((await clip("vid2")).in, 2) && near((await clip("vid2")).duration, 3.5));
check("total length still 8", near((await api.info(P)).duration, 8));
await fails({ op: "slide_clip", id: "main#0", by: 0.5 }, "no_neighbour", "slide first magnetic clip -> no_neighbour");
await fails({ op: "slide_clip", id: "vid2", by: -2.5 }, "out_of_range", "slide past prev -> out_of_range");

console.log("non-magnetic track");
await apply([
  { op: "add_track", id: "b", kind: "video" },
  { op: "add_clip", track: "b", src: join(m, "a.mp4"), in: 1, at: 0, duration: 2, id: "n1" },
  { op: "add_clip", track: "b", src: join(m, "a.mp4"), in: 2, at: 2, duration: 2, id: "n2" },
  { op: "add_clip", track: "b", src: join(m, "p.png"), at: 6, duration: 1, id: "n3" },
]);
await one({ op: "roll_edit", id: "n1", by: 0.5 });
check("roll: n1 longer, n2 starts later with later in", near((await clip("n1")).duration, 2.5) && near((await clip("n2")).start, 2.5) && near((await clip("n2")).in, 2.5) && near((await clip("n2")).duration, 1.5), [(await clip("n1")), (await clip("n2"))]);
await fails({ op: "roll_edit", id: "n2", by: 0.5 }, "not_adjacent", "roll with a gap -> not_adjacent");
const ns = await one({ op: "slide_clip", id: "n2", by: 0.5 });
check("slide: touching prev grows, n2 moves", near((await clip("n1")).duration, 3) && near((await clip("n2")).start, 3) && near((await clip("n2")).in, 2.5) && !ns.next && !ns.overlaps, ns);
const ov = await one({ op: "slide_clip", id: "n2", by: 2 }, true);
check("slide into a non-touching neighbour reports overlap", ov.overlaps?.includes("n3") && near(ov.start, 5), ov);
await fails({ op: "slide_clip", id: "n1", by: -1 }, "out_of_range", "slide before 0 -> out_of_range");
const n3 = await one({ op: "slide_clip", id: "n3", by: -1 });
check("slide with no touching neighbours just shifts", near(n3.start, 5) && !n3.prev && !n3.next, n3);

console.log("reverse / pure timeline");
{
  const t = newTimeline(640, 360, 30);
  t.assets.v = { path: "/none.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
  t.tracks[0].clips = [{ id: "x1", type: "video", asset: "v", in: 0, duration: 2 }, { id: "x2", type: "video", asset: "v", in: 4, duration: 2, reverse: true, keyframes: { volume: [[0, 1], [1, 0.5]] } }];
  const [out, res] = (await applyOps(null as any, t, [{ op: "j_cut", id: "x2", seconds: 1 }, { op: "l_cut", id: "x2", seconds: 1 }]));
  const au = out.tracks.flatMap((tr) => tr.clips).find((c) => c.id === res[0].audio)!;
  check("reverse j_cut keeps in, l_cut lowers in", au.reverse && near(au.in as number, 3) && near(au.duration as number, 4) && near(au.start as number, 1), au);
  check("volume keyframes shift with the head", near(au.keyframes.volume[0][0], 1) && near(au.keyframes.volume[1][0], 2), au.keyframes);
}

console.log("explicit length edits, trim_start by clip type, edits at timeline 0, source-time types");
{
  const mk = () => {
    const t = newTimeline(640, 360, 30);
    t.assets.v = { path: "/none.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
    t.assets.s = { path: "/none.wav", kind: "audio", duration: 20 };
    t.assets.i = { path: "/none.png", kind: "image" };
    t.assets.l = { path: "/none.json", kind: "lottie" };
    return t;
  };
  const run = async (t: any, ops: any[]) => (await applyOps(null as any, t, ops));
  const at = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  const errs = (t: any) => validate(t).filter((i: any) => i.level === "error");
  const refuses = async (name: string, t: any, ops: any[], code: string) => {
    try { (await run(t, ops)); check(name, false, "no error"); }
    catch (e: any) { check(name, e.code === code && !!e.hint, { code: e.code, message: e.message, hint: e.hint }); }
  };
  // until_end clips: an explicit length edit replaces the stretch
  const bed = async () => (await run(mk(), [
    { op: "add_clip", track: "main", asset: "v", id: "mv", duration: 10 },
    { op: "add_clip", track: "music", asset: "s", type: "audio", id: "bed", at: 0, until_end: true },
  ]))[0];
  check("until_end setup: the bed stretches to the end of the rest", near(at((await bed()), "bed").duration, 10), at((await bed()), "bed"));
  const [us, [sr]] = (await run((await bed()), [{ op: "split_clip", id: "bed", at: 4 }]));
  check("split_clip of an until_end clip: neither half stretches", near(at(us, "bed").duration, 4) && near(at(us, sr.right).duration, 6) && near(at(us, sr.right).start, 4) && !at(us, "bed").until_end && !at(us, sr.right).until_end, [at(us, "bed"), at(us, sr.right)]);
  const [ut] = (await run((await bed()), [{ op: "trim_clip", id: "bed", trim_end: 3 }]));
  check("trim_clip on an until_end clip keeps the trimmed length", near(at(ut, "bed").duration, 7) && !at(ut, "bed").until_end, at(ut, "bed"));
  const [uu] = (await run((await bed()), [{ op: "update_clip", id: "bed", duration: 5 }]));
  check("update_clip duration on an until_end clip keeps the length", near(at(uu, "bed").duration, 5) && !at(uu, "bed").until_end, at(uu, "bed"));
  const [ur] = (await run((await bed()), [{ op: "update_clip", id: "bed", name: "x" }]));
  check("an until_end clip not edited in length keeps stretching", at(ur, "bed").until_end === true && near(at(ur, "bed").duration, 10), at(ur, "bed"));
  const [u2] = (await run((await bed()), [{ op: "add_clip", track: "music", asset: "s", type: "audio", id: "bed2", until_end: true }]));
  check("a second until_end clip with no start spans with the first and the timeline keeps its length", near(at(u2, "bed2").start, 0) && near(at(u2, "bed2").duration, 10) && near(totalDuration(u2), 10), at(u2, "bed2"));
  { // the detached sound of an until_end shot stretches with it, so it never holds out the end the shot stretches to
    const [d0] = (await run(mk(), [{ op: "add_clip", track: "main", asset: "v", id: "e1", duration: 0.6 }, { op: "add_clip", track: "main", asset: "v", id: "e2", in: 2, until_end: true },
      { op: "add_clip", track: "music", asset: "s", type: "audio", id: "eb", at: 0, duration: 3 }, { op: "detach_audio", id: "e2" }]));
    const [d1] = (await run(d0, [{ op: "update_clip", id: "e1", duration: 1 }]));
    const snd = d1.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.attach_to === "e2"), again = resolve(structuredClone(d1));
    check("until_end shot with detached sound: a longer shot before it shrinks both, and the timeline keeps the bed's 3 s", near(totalDuration(d1), 3) && near(at(d1, "e2").duration, 2) && near(snd?.duration, 2) && near(snd?.start, 1)
      && JSON.stringify(again) === JSON.stringify(d1), { total: totalDuration(d1), e2: at(d1, "e2"), snd });
    // that sound's length is computed like its picture's, so a locked sound track does not refuse an edit elsewhere that stretches both
    const [lk] = (await run(d0, [{ op: "update_track", id: "dialogue", set: { locked: true } }]));
    const sid = lk.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.attach_to === "e2").id;
    const passes = async (ops: any[]) => { try { await run(structuredClone(lk), ops); return true; } catch (e: any) { return e.code; } };
    const moved = [await passes([{ op: "update_clip", id: "e1", duration: 1 }]), await passes([{ op: "update_clip", id: "eb", duration: 2.5 }]), await passes([{ op: "add_clip", track: "main", asset: "v", id: "e0", duration: 0.5, index: 0 }]),
      await passes([{ op: "update_clip", id: "e2", duration: 1.5 }])];
    check("  a locked sound track: a longer shot before it, a shorter bed, a new shot before it and a length given to the picture all apply", moved.every((x) => x === true), moved);
    (await refuses("  and an edit of the locked sound itself is still refused", structuredClone(lk), [{ op: "update_clip", id: sid, duration: 1 }], "locked"));
  }
  (await refuses("trim_start past the clip's length is refused with a hint", (await bed()), [{ op: "trim_clip", id: "mv", trim_start: 12 }], "bad_trim"));
  // trim_start by clip type
  const kinds = (await run(mk(), [
    { op: "add_clip", track: "overlay", asset: "i", id: "im", at: 0, duration: 4, keyframes: { opacity: [[1, 0], [2, 1]] } },
    { op: "add_clip", track: "overlay", type: "text", text: "hi", id: "tx", at: 0, duration: 4 },
    { op: "add_clip", track: "overlay", type: "shape", shape: "rect", id: "sh", at: 0, duration: 4 },
    { op: "add_clip", track: "main", asset: "v", id: "vd", in: 2, duration: 4, keyframes: { volume: [[1, 0.5], [3, 1]] } },
    { op: "add_clip", track: "main", asset: "v", id: "rv", in: 2, duration: 4, reverse: true },
    { op: "add_clip", track: "main", asset: "v", id: "fz", in: 2, duration: 4, freeze: true },
  ]))[0];
  const [tk] = (await run(kinds, ["im", "tx", "sh", "vd", "rv", "fz"].map((id) => ({ op: "trim_clip", id, trim_start: 1 }))));
  check("trim_start on an image, text and shape clip leaves no in-point and the batch validates", ["im", "tx", "sh"].every((id) => at(tk, id).in === undefined && near(at(tk, id).duration, 3)) && errs(tk).length === 0, errs(tk));
  check("trim_start shifts the keyframes of the trimmed clip by the trimmed amount", near(at(tk, "im").keyframes.opacity[0][0], 0) && near(at(tk, "im").keyframes.opacity[1][0], 1) && near(at(tk, "vd").keyframes.volume[0][0], 0) && near(at(tk, "vd").in, 3), [at(tk, "im").keyframes, at(tk, "vd")]);
  check("trim_start on a reversed clip trims the end of the content: in stays", near(at(tk, "rv").in, 2) && near(at(tk, "rv").duration, 3), at(tk, "rv"));
  check("trim_start on a freeze clip keeps the frozen frame", near(at(tk, "fz").in, 2) && near(at(tk, "fz").duration, 3), at(tk, "fz"));
  const cw = (await run(mk(), [{ op: "add_clip", track: "text", id: "cap", at: 0, words: [{ text: "a", start: 0, end: 0.5 }, { text: "b", start: 1.2, end: 1.6 }, { text: "c", start: 2, end: 2.5 }] }]))[0];
  const [tw] = (await run(cw, [{ op: "trim_clip", id: "cap", trim_start: 1 }]));
  const cws = (await run(mk(), [{ op: "add_clip", track: "text", id: "caps", at: 0, words: [{ text: "a", start: "0s", end: "0.5s" }, { text: "b", start: "1.2s", end: "1.6s" }] }]))[0];
  const [tws] = (await run(cws, [{ op: "trim_clip", id: "caps", trim_start: 1 }]));
  check("trim_start keeps caption words whose times are strings", JSON.stringify(at(tws, "caps").words.map((w: any) => [w.text, w.start, w.end])) === '[["b",0.2,0.6]]', at(tws, "caps").words);
  check("trim_start on a captions clip shifts its words and drops the ones cut off", JSON.stringify(at(tw, "cap").words.map((w: any) => [w.text, w.start, w.end])) === '[["b",0.2,0.6],["c",1,1.5]]' && near(at(tw, "cap").start, 1) && errs(tw).length === 0, at(tw, "cap"));
  const cs = (await run(mk(), [{ op: "add_clip", track: "text", id: "cs", at: 0, duration: 4, srt: "1\n00:00:00,500 --> 00:00:01,500\nhello there\n" }]))[0];
  (await refuses("trim_start on srt captions (times it cannot move) is refused", cs, [{ op: "trim_clip", id: "cs", trim_start: 1 }], "bad_type"));
  const dv = (await run(mk(), [{ op: "add_clip", track: "main", asset: "v", id: "dv", in: 2, duration: 4, keyframes: { volume: [[1, 0.5], [3, 1]] } }, { op: "detach_audio", id: "dv" }]))[0];
  const [td] = (await run(dv, [{ op: "trim_clip", id: "dv", trim_start: 1 }]));
  const dau = td.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio" && c.attach_to === "dv");
  check("trim_start shifts the detached audio's volume keyframes with its picture", near(dau.keyframes.volume[0][0], 0) && near(dau.keyframes.volume[1][0], 2) && near(dau.in, 3), dau);
  // attach_audio: detach_audio's inverse
  const canon = (x: any): any => (Array.isArray(x) ? x.map(canon) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
  const fxv = (await run(mk(), [{ op: "add_clip", track: "main", asset: "v", id: "fx", in: 1, duration: 3, volume: 0.8, fade_in: 0.2, fade_out: 0.1, denoise: 0.5, eq: "voice_clarity", compressor: "voice", pan: 0.3, pitch: 2, normalize: -16, keyframes: { volume: [[0, 0.5], [2, 1]] } }]))[0];
  const [fxd] = (await run(fxv, [{ op: "detach_audio", id: "fx" }]));
  const fxa = at(fxd, "aud1");
  check("detach_audio setup: the processing moved to the audio clip", fxa.denoise === 0.5 && fxa.pitch === 2 && at(fxd, "fx").denoise === undefined && at(fxd, "fx").muted === true, [fxa, at(fxd, "fx")]);
  const [fxr, [fxres]] = (await run(fxd, [{ op: "attach_audio", id: "fx" }]));
  check("attach_audio after detach_audio restores the video's fields exactly (JSON, keys sorted) and removes the audio clip", JSON.stringify(canon(at(fxr, "fx"))) === JSON.stringify(canon(at(fxv, "fx"))) && !at(fxr, "aud1") && fxres.removed === "aud1", { before: at(fxv, "fx"), after: at(fxr, "fx") });
  check("attach_audio accepts the audio clip's id too", !at((await run(fxd, [{ op: "attach_audio", id: "aud1" }]))[0], "aud1"));
  const [jc2] = (await run(mk(), [{ op: "add_clip", track: "main", asset: "v", id: "x1", in: 0, duration: 2 }, { op: "add_clip", track: "main", asset: "v", id: "x2", in: 4, duration: 2 }, { op: "j_cut", id: "x2", seconds: 0.5 }]));
  try { (await run(jc2, [{ op: "attach_audio", id: "x2" }])); check("attach_audio refuses a J-cut's audio", false, "no error"); }
  catch (e: any) { check("attach_audio refuses a J-cut's audio as out_of_sync, naming offset", e.code === "out_of_sync" && /offset/.test(e.message) && e.details?.field === "offset" && !!e.hint, { code: e.code, message: e.message, details: e.details }); }
  (await refuses("attach_audio on a video with no detached audio is refused as not_detached", fxv, [{ op: "attach_audio", id: "fx" }], "not_detached"));
  check("after attach_audio a speed ramp is accepted (detached, it was refused)", errs((await run(fxr, [{ op: "set_keyframes", id: "fx", prop: "speed", keyframes: [[0, 1], [1, 2]] }]))[0]).length === 0);
  { // state of the audio clip that keeps the sound silent (or unplayable) must not turn audible
    const mute = structuredClone(fxd); at(mute, "aud1").muted = true;
    check("attach_audio keeps a muted detached audio silent (the video ends muted)", at((await run(mute, [{ op: "attach_audio", id: "fx" }]))[0], "fx").muted === true);
    for (const side of ["aud1", "fx"]) for (const state of [{ muted: true }, { volume: 0 }]) { // the audio's track, and the video's
      const quiet = structuredClone(fxd); Object.assign(quiet.tracks.find((t: any) => t.clips.some((c: any) => c.id === side))!, state);
      (await refuses(`attach_audio refuses ${side === "fx" ? "a video" : "audio"} on a track with ${JSON.stringify(state)} as audio_state`, quiet, [{ op: "attach_audio", id: "fx" }], "audio_state"));
    }
    const frozen = structuredClone(fxd); at(frozen, "fx").freeze = true;
    (await refuses("attach_audio refuses a frozen video as audio_state", frozen, [{ op: "attach_audio", id: "fx" }], "audio_state"));
    const tail = structuredClone(fxd); at(tail, "aud1").until_end = true;
    (await refuses("attach_audio refuses audio with its own length rule (until_end) as audio_state", tail, [{ op: "attach_audio", id: "fx" }], "audio_state"));
    const [linked] = (await run(fxd, [{ op: "add_clip", track: "text", type: "text", text: "n", id: "nx", at: 3, duration: 1 }, { op: "update_clip", id: "aud1", end_at: "nx" }]));
    (await refuses("  and with end_at (still lined up with the picture)", linked, [{ op: "attach_audio", id: "fx" }], "audio_state"));
  }
  { // clips attached to the audio clip move to the video, in place
    const [pinned] = (await run(fxd, [{ op: "add_clip", track: "text", type: "text", text: "t", id: "tag", attach_to: "aud1", offset: 0.5, duration: 1 }, { op: "add_clip", track: "text", type: "text", text: "u", id: "fol", at: 0, match_duration: "aud1" }]));
    const [moved] = (await run(pinned, [{ op: "attach_audio", id: "fx" }]));
    check("attach_audio re-points clips attached to the audio (attach_to, match_duration) to the video and keeps their start and length",
      at(moved, "tag").attach_to === "fx" && at(moved, "fol").match_duration === "fx" && near(at(moved, "tag").start, at(pinned, "tag").start) && near(at(moved, "fol").duration, at(pinned, "fol").duration) && errs(moved).length === 0, [at(moved, "tag"), at(moved, "fol"), errs(moved)]);
  }
  { // splitting the detached audio itself leaves two audio clips attached to one video: a valid layout, so no op may pick one of them
    const [pieces] = (await run(fxd, [{ op: "split_clip", id: "aud1", at: 1 }, { op: "add_clip", track: "main", asset: "v", id: "p1", duration: 2 }, { op: "add_clip", track: "main", asset: "v", id: "p2", duration: 2 }]));
    const attached = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).filter((c: any) => c.type === "audio" && c.attach_to === id);
    check("two audio pieces on one video validate clean", attached(pieces, "fx").length === 2 && errs(pieces).length === 0, errs(pieces));
    for (const o of [{ op: "attach_audio", id: "fx" }, { op: "trim_clip", id: "fx", trim_start: 0.5 }, { op: "j_cut", id: "fx", seconds: 0.2 }, { op: "l_cut", id: "fx", seconds: 0.2 }, { op: "remove_silence", id: "fx" }, { op: "roll_edit", id: "fx", by: 0.2 }, { op: "slide_clip", id: "p1", by: 0.2 }])
      (await refuses(`${o.op} on a video with two audio pieces is refused as audio_pieces`, pieces, [o], "audio_pieces"));
    const rev = structuredClone(pieces); at(rev, "fx").reverse = true;
    const soft = (name: string, f: () => void) => { try { f(); } catch (e: any) { check(name, false, { code: e.code, message: e.message }); } }; // a refusal fails its own row, not the suite
    soft("trim_clip on a reversed video with two audio pieces is not refused", async () => { const [tr2] = (await run(rev, [{ op: "trim_clip", id: "fx", trim_start: 0.5 }]));
    check("trim_clip on a reversed video with two audio pieces trims the picture and leaves both pieces alone", near(at(tr2, "fx").duration, 2.5) && attached(tr2, "fx").every((x: any, i: number) => near(x.duration, attached(rev, "fx")[i].duration) && near(x.in, attached(rev, "fx")[i].in)), [at(tr2, "fx"), attached(tr2, "fx")]); });
    soft("slip_clip on a video with two audio pieces is not refused", async () => { const [sl, [slr]] = (await run(pieces, [{ op: "slip_clip", id: "fx", by: 0.2 }]));
    check("slip_clip slips the picture and every audio piece by the same amount, and lists them", near(at(sl, "fx").in, 1.2) && near(at(sl, "aud1").in, 1.2) && near(at(sl, "aud2").in, 2.2) && slr.audio.length === 2, [slr, attached(sl, "fx")]); });
    const tight = structuredClone(pieces); at(tight, "aud2").in = 0.3; // only this piece cannot slip earlier by 0.5
    (await refuses("slip_clip is bounded by every audio piece, not only the picture", tight, [{ op: "slip_clip", id: "fx", by: -0.5 }], "out_of_range"));
    soft("enhance_voice on a video with two audio pieces is not refused", async () => { const [ev, [evr]] = (await run(pieces, [{ op: "enhance_voice", id: "fx" }]));
    check("enhance_voice enhances every audio piece and lists them", attached(ev, "fx").length === 2 && attached(ev, "fx").every((x: any) => x.normalize === true && x.compressor === "voice") && at(ev, "fx").normalize === undefined && evr.clips.length === 2, [evr, attached(ev, "fx")]); });
    const [sp] = (await run(pieces, [{ op: "split_clip", id: "fx", at: 2 }]));
    const [left, right] = [attached(sp, "fx"), attached(sp, sp.tracks[0].clips[1].id)];
    check("split_clip on a video splits the piece it crosses, and every piece stays with its picture", left.length === 2 && right.length === 1 && near(right[0].start, 2) && near(right[0].duration, 1) && errs(sp).length === 0, [left, right]);
    const [dp, [dr]] = (await run(pieces, [{ op: "duplicate_clip", id: "fx" }]));
    check("duplicate_clip copies every audio piece", Array.isArray(dr.audio) && dr.audio.length === 2 && attached(dp, dr.id).length === 2 && errs(dp).length === 0, [dr, attached(dp, dr.id)]);
    const ramp = errs((await run(pieces, [{ op: "set_keyframes", id: "fx", prop: "speed", keyframes: [[0, 1], [1, 2]] }]))[0]).filter((i: any) => /detached audio/.test(i.message));
    check("validate: a speed ramp on a video with two audio pieces is an error naming both", ramp.length === 1 && /aud1/.test(ramp[0].message) && /aud2/.test(ramp[0].message), ramp);
    check("validate: the hint for two audio pieces names a removal of each and offers no attach_audio", /remove_clip id=aud1/.test(ramp[0]?.hint ?? "") && /remove_clip id=aud2/.test(ramp[0]?.hint ?? "") && !/attach_audio/.test(ramp[0]?.hint ?? ""), ramp[0]?.hint);
  }
  const [te] = (await run(kinds, [{ op: "trim_clip", id: "rv", trim_end: 1 }]));
  check("trim_end on a reversed clip trims the start of the content: in moves", near(at(te, "rv").in, 3) && near(at(te, "rv").duration, 3), at(te, "rv"));
  // an edit that timeline 0 would cut short is refused (no silent desync of a J-cut's audio)
  const jc = async () => (await run(mk(), [
    { op: "add_clip", track: "main", asset: "v", id: "x1", in: 0, duration: 2 },
    { op: "add_clip", track: "main", asset: "v", id: "x2", in: 4, duration: 2 },
    { op: "add_clip", track: "main", asset: "v", id: "x3", in: 1, duration: 2 }, // spare source before its head
    { op: "j_cut", id: "x2", seconds: 2 },
  ]))[0];
  check("J-cut setup: the lead sits at timeline 0", near(at((await jc()), "aud1").start, 0) && near(at((await jc()), "aud1").in, 2), at((await jc()), "aud1"));
  (await refuses("roll_edit that would push a J-cut lead before 0 is refused", (await jc()), [{ op: "roll_edit", id: "x1", by: -0.5 }], "out_of_range"));
  (await refuses("slide_clip that would push its own J-cut lead before 0 is refused", (await jc()), [{ op: "slide_clip", id: "x2", by: -0.5 }], "out_of_range"));
  const [rl] = (await run((await jc()), [{ op: "roll_edit", id: "x1", by: 0.5 }]));
  check("roll_edit later with the lead at 0 still works and keeps audio and picture in step", near(at(rl, "x2").start, 2.5) && near(at(rl, "aud1").start, 0.5) && near(at(rl, "aud1").in, 2.5) && errs(rl).length === 0, [at(rl, "x2"), at(rl, "aud1")]);
  // roll_edit and slide_clip move the in-point of every type with source time
  const nested = { id: "tr0", kind: "video", clips: [{ id: "n1", type: "shape", shape: "rect", start: 0, duration: 6 }] };
  const src = (await run(mk(), [
    { op: "add_clip", track: "main", asset: "v", id: "p1", in: 0, duration: 2 },
    { op: "add_clip", track: "main", type: "compound", tracks: [nested], id: "cp", in: 1, duration: 3 },
    { op: "add_clip", track: "main", asset: "v", id: "p2", in: 0, duration: 2 },
    { op: "add_clip", track: "main", type: "lottie", asset: "l", id: "lt", in: 1, duration: 3 },
    { op: "add_clip", track: "main", asset: "v", id: "p3", in: 0, duration: 2 },
  ]))[0];
  const [ro] = (await run(src, [{ op: "roll_edit", id: "p1", by: 0.5 }, { op: "roll_edit", id: "p2", by: 0.5 }]));
  check("roll_edit moves the in-point of a compound and a lottie clip whose head is cut", near(at(ro, "cp").in, 1.5) && near(at(ro, "cp").duration, 2.5) && near(at(ro, "lt").in, 1.5) && near(at(ro, "lt").duration, 2.5), [at(ro, "cp"), at(ro, "lt")]);
  const [sl2] = (await run(src, [{ op: "slide_clip", id: "p2", by: 0.5 }]));
  check("slide_clip moves the in-point of a lottie next to it", near(at(sl2, "lt").in, 1.5) && near(at(sl2, "lt").duration, 2.5) && near(at(sl2, "cp").duration, 3.5), [at(sl2, "cp"), at(sl2, "lt")]);
  // the asset kinds a media clip type plays
  const onK = (type: string, asset: string) => {
    const t = mk();
    t.assets.u = { path: "/none.u", kind: "unknown" } as any;
    t.tracks.find((tr: any) => tr.id === "overlay")!.clips.push({ id: "k", type, asset, start: 0, duration: 1 });
    return validate(t).filter((i: any) => i.path.includes("<k>"));
  };
  const assetErr = (type: string, assets: string[]) => assets.every((x) => { const e = onK(type, x).filter((i: any) => i.level === "error"); return e.length === 1 && e[0].path.endsWith("<k>.asset") && !!e[0].hint; });
  check("validate: a video clip over an audio or Lottie asset is an error on its asset", assetErr("video", ["s", "l"]), ["s", "l"].map((x) => onK("video", x)));
  check("validate: an image clip over a video, audio or Lottie asset is an error on its asset, whose hint names freeze for a video", assetErr("image", ["v", "s", "l"]) && /freeze: true/.test(String(onK("image", "v")[0]?.hint)), ["v", "s", "l"].map((x) => onK("image", x)));
  check("validate: an audio clip over an image or Lottie asset is an error on its asset", assetErr("audio", ["i", "l"]), ["i", "l"].map((x) => onK("audio", x)));
  check("validate: a Lottie clip over a video, image or audio asset is an error on its asset", assetErr("lottie", ["v", "i", "s"]), ["v", "i", "s"].map((x) => onK("lottie", x)));
  check("validate: a clip over an asset of unknown kind gets no issue: the asset's own kind error says it", onK("video", "u").length === 0, onK("video", "u"));
  const plays = [["video", "v"], ["image", "i"], ["audio", "s"], ["audio", "v"], ["lottie", "l"]], vi = onK("video", "i");
  check("validate: a clip over an asset it plays has no issue, and a video clip over an image only its warning on the type",
    plays.every(([t, x]) => onK(t, x).length === 0) && vi.length === 1 && vi[0].level === "warning" && vi[0].path.endsWith("<k>.type"), [...plays.map(([t, x]) => onK(t, x)), vi]);
}

console.log("replace_timeline: the call's revision decides, and the saved revision is the project's");
{
  const R = join(tmp, "proj-replace");
  const made = api.create(R, { preset: "720p" });
  const cur = (await api.info(R, "json")).timeline; // read at revision 0
  const rev = async () => (await api.info(R, "json")).revision;
  const replace = (input: any, revision: number, opts: any = {}) => api.apply(R, [{ op: "replace_timeline", timeline: input }], { revision, ...opts }).catch((e: any) => e);
  const moved = await api.apply(R, [{ op: "set_settings", name: "newer edit" }], { revision: made.revision }); // the project moves past the revision `cur` was read at
  const now0 = (await api.info(R, "json"));
  const stale: any = await replace({ ...structuredClone(now0.timeline), name: "stale replace" }, made.revision); // the timeline is current; the call's revision is not
  check("a replace at a revision the project moved past is refused as conflict, naming the edit, with a hint, and nothing changes", stale.code === "conflict" && !!stale.hint && stale.message.includes("set_settings") && (await rev()) === moved.revision && (await api.info(R, "json")).timeline.name === "newer edit", { code: stale.code, message: stale.message, revision: (await rev()) });
  const staleDry: any = await replace({ ...structuredClone(cur), name: "stale replace" }, made.revision, { dryRun: true });
  check("  a dry run refuses it the same way", staleDry.code === "conflict", { code: staleDry.code });
  const t1 = performance.now();
  const fresh: any = await replace({ ...structuredClone(cur), name: "replaced at the current revision" }, moved.revision); // the timeline carries the old revision 0: only the call's counts
  check("a replace at the current revision is applied at once, whatever revision the timeline carries, and the saved revision is the project's next one", fresh.ok === true && fresh.revision === moved.revision + 1 && (await rev()) === fresh.revision && (await api.info(R, "json")).timeline.name === "replaced at the current revision" && performance.now() - t1 < 5000, { code: fresh.code, message: fresh.message, revision: (await rev()) });
}

console.log("required revision: every history-writing call names the state it was planned against, and a conflict names who changed what");
{
  const R = join(tmp, "proj-required"), N = join(tmp, "proj-no-revision");
  const caught = (f: () => unknown): Promise<any> => Promise.resolve().then(f).then(() => ({}), (e: any) => e);
  const made = api.create(N, { preset: "720p" });
  const n1 = await api.apply(N, [{ op: "add_marker", t: 1 }], { revision: 0, author: "alice" });
  check("create returns revision 0, and a first write at revision 0 applies", made.revision === 0 && n1.revision === 1, { made: made.revision, n1: n1.revision });
  const file = () => readFileSync(join(N, "project.json"), "utf8"), hist = () => JSON.stringify(api.history(N));
  for (const [what, call] of [
    ["apply", () => api.apply(N, [{ op: "add_marker", t: 2 }], { revision: undefined })],
    ["an empty batch", () => api.apply(N, [], { revision: undefined })],
    ["undo", () => api.undo(N, 1, undefined)],
    ["redo", () => api.redo(N, 1, undefined)],
  ] as const) {
    const [f, h] = [file(), hist()], e = await caught(call);
    check(`${what} with no revision is missing_revision with a hint, and nothing changes`, e.code === "missing_revision" && !!e.hint && file() === f && hist() === h, { code: e.code, message: e.message });
  }
  const f1 = file(), dry = await api.apply(N, [{ op: "add_marker", t: 2 }], { dryRun: true });
  check("a dry run needs no revision and writes nothing", dry.dry_run === true && file() === f1, dry);

  api.create(R, { preset: "720p" });
  await api.apply(R, [{ op: "add_marker", t: 1 }], { revision: 0, author: "alice" }); // now 1

  await api.apply(R, [{ op: "set_settings", name: "second" }], { revision: 1, author: "bob" }); // now 2
  const stale = await caught(() => api.apply(R, [{ op: "add_marker", t: 3 }], { revision: 0, author: "carol" }));
  check("a stale revision is a conflict that names who changed what since it, in order, and the details list them",
    stale.code === "conflict" && stale.message === 'project changed since revision 0 (now 2): "alice" add_marker, "bob" set_settings; nothing was changed'
    && JSON.stringify(stale.details) === JSON.stringify({ revision: 2, changes: [{ author: "alice", label: "add_marker" }, { author: "bob", label: "set_settings" }] }), { code: stale.code, message: stale.message, details: stale.details });
  {
    const L = join(tmp, "proj-long-label");
    api.create(L, { preset: "720p" });
    const many = [
      { op: "add_clip", track: "main", type: "color", color: "red", duration: 4, id: "c1" }, { op: "add_clip", track: "main", type: "color", color: "blue", duration: 4, id: "c2" },
      { op: "split_clip", id: "c1", at: 2 }, { op: "trim_clip", id: "c2", trim_start: 0.5 }, { op: "move_clip", id: "c2", index: 0 }, { op: "update_clip", id: "c2", opacity: 0.9 },
      { op: "add_marker", t: 1 }, { op: "add_track", id: "x2", kind: "video" }, { op: "update_track", id: "x2", name: "two" }, { op: "add_effect", id: "c2", type: "grain" },
      { op: "set_keyframes", id: "c2", prop: "opacity", keyframes: [[0, 1], [1, 0.5]] }, { op: "clear_markers" }, { op: "duplicate_clip", id: "c2" },
    ];
    await api.apply(L, many, { revision: 0, author: "alice" });
    const label = api.history(L).undo[0].label, names = label.split(", "), long = await caught(() => api.apply(L, [{ op: "add_marker", t: 2 }], { revision: 0, author: "bob" }));
    check("a batch label longer than 120 chars keeps whole op names, and a conflict shows each label whole",
      label.length <= 120 && names.length >= 10 && names.every((n: string) => many.some((o) => o.op === n)) && long.code === "conflict" && long.message.includes(`"alice" ${label}; nothing was changed`), { label, message: long.message });
  }

  await api.undo(R, 1, 2, "carol"); // now 3: bob's edit sits on the redo stack
  const undone = await caught(() => api.apply(R, [{ op: "add_marker", t: 3 }], { revision: 2, author: "dave" }));
  check("an undo since the revision is listed with who undid it", undone.code === "conflict" && undone.details?.changes?.map((c: any) => `${c.author}:${c.label}`).join() === "carol:undo set_settings", { message: undone.message, details: undone.details });
  await api.apply(R, [{ op: "add_marker", t: 4 }], { revision: 3, author: "alice" }); // now 4: the redo stack is cleared
  const gone = await caught(() => api.apply(R, [{ op: "add_marker", t: 3 }], { revision: 2, author: "dave" }));
  check("an undo that an edit followed is not listed", gone.code === "conflict" && gone.details?.changes?.map((c: any) => `${c.author}:${c.label}`).join() === "alice:add_marker" && !gone.message.includes("carol"), { message: gone.message, details: gone.details });
  await api.undo(R, 1, 4, "carol"); // now 5: alice's last edit sits on the redo stack
  await api.redo(R, 1, 5, "erin"); // now 6: erin put it back
  const redone = await caught(() => api.apply(R, [{ op: "add_marker", t: 5 }], { revision: 5, author: "dave" }));
  check("a redo since the revision is listed with who redid it, as 'redo <label>'", redone.code === "conflict" && redone.details?.changes?.map((c: any) => `${c.author}:${c.label}`).join() === "erin:redo add_marker" && redone.message.includes('"erin" redo add_marker'), { message: redone.message, details: redone.details });

  // clip ids are reused (the lowest free number): an edit planned against the old state must not land on the clip that took a deleted one's id
  const W = join(tmp, "proj-reuse");
  api.create(W, { preset: "720p" });
  const color = { op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2 };
  await api.apply(W, [color, color], { revision: 0, author: "alice" }); // revision 1
  const ids = async () => (await api.info(W, "json")).timeline.tracks.flatMap((t: any) => t.clips.map((c: any) => c.id));
  const target = (await ids())[1];
  await api.apply(W, [{ op: "remove_clip", id: target }], { revision: 1, author: "you" });
  await api.apply(W, [{ ...color, color: "#ff0000" }], { revision: 2, author: "you" });
  const reused = (await api.info(W, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === target);
  const before = readFileSync(join(W, "project.json"), "utf8");
  const update = [{ op: "update_clip", id: target, set: { opacity: 0.3 } }];
  const blind = await caught(() => api.apply(W, update, { revision: undefined, author: "agent" }));
  const edit = await caught(() => api.apply(W, update, { revision: 1, author: "agent" }));
  const after = readFileSync(join(W, "project.json"), "utf8");
  check("an edit planned before a clip id was reused is a conflict, and the clip that took the id is untouched", reused?.color === "#ff0000" && edit.code === "conflict" && after === before && edit.details?.changes?.map((c: any) => c.author).join() === "you,you", { reused, code: edit.code, message: edit.message });
  check("  and the same edit with no revision is refused, not applied to the clip that took the id", blind.code === "missing_revision" && after === before, { code: blind.code });
}

console.log("match_duration by clip reference");
{
  const base = async () => {
    const t = newTimeline(640, 360, 30);
    t.assets.i = { path: "/none.png", kind: "image" };
    t.assets.s = { path: "/none.wav", kind: "audio", duration: 20 };
    return (await applyOps(null as any, t, [
      { op: "add_clip", track: "main", asset: "i", id: "img1", duration: 2 },
      { op: "add_clip", track: "main", asset: "i", id: "img2", duration: 2 },
      { op: "add_clip", track: "main", asset: "i", id: "img3", duration: 2 },
      { op: "add_clip", track: "voice", asset: "s", type: "audio", id: "vo1", at: 0, duration: 3 },
    ]))[0];
  };
  const run = async (t: any, ops: any[]) => (await applyOps(null as any, t, ops));
  const at = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  let t = (await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "voice#-1" }]))[0];
  check("a reference sets the duration and keeps the magnetic start", at(t, "img2").duration === 3 && at(t, "img2").start === 2 && at(t, "img3").start === 5 && at(t, "img2").match_duration === "vo1", at(t, "img2"));
  t = (await run(t, [{ op: "update_clip", id: "vo1", duration: 5 }]))[0];
  check("a later change to the target updates the clip length", at(t, "img2").duration === 5 && at(t, "img3").start === 7, [at(t, "img2"), at(t, "img3")]);
  t = (await run(t, [{ op: "update_clip", id: "img2", end_offset: -0.5 }]))[0];
  check("negative end_offset holds longer", near(at(t, "img2").duration, 5.5) && near(at(t, "img3").start, 7.5), at(t, "img2"));
  t = (await run(t, [{ op: "update_clip", id: "img2", end_offset: 1 }]))[0];
  check("end_offset stops before the target ends", near(at(t, "img2").duration, 4) && near(at(t, "img3").start, 6), at(t, "img2"));
  t = (await run(t, [{ op: "update_clip", id: "img2", match_duration: null, end_offset: null }]))[0];
  check("null un-follows and keeps the length", at(t, "img2").match_duration === undefined && near(at(t, "img2").duration, 4), at(t, "img2"));
  t = (await run((await base()), [{ op: "add_clip", track: "main", asset: "i", id: "img4", match_duration: "vo1", end_offset: 1 }]))[0];
  check("add_clip takes a reference", at(t, "img4").duration === 2 && at(t, "img4").start === 6, at(t, "img4"));
  t = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "ovl", attach_to: "img1", offset: 0.5, match_duration: "vo1" }]))[0];
  check("a reference with attach_to: start from the attachment, length from the reference", near(at(t, "ovl").start, 0.5) && at(t, "ovl").duration === 3, at(t, "ovl"));

  // a chain, listed in the opposite order
  t = (await run((await base()), [
    { op: "add_clip", track: "overlay", asset: "i", id: "cA", at: 0, duration: 1 }, { op: "add_clip", track: "overlay", asset: "i", id: "cB", at: 0, duration: 1 },
    { op: "update_clip", id: "cA", match_duration: "cB", end_offset: 0.5 }, { op: "update_clip", id: "cB", match_duration: "vo1", end_offset: 0.5 },
  ]))[0];
  check("a chain resolves", near(at(t, "cB").duration, 2.5) && near(at(t, "cA").duration, 2), [at(t, "cA"), at(t, "cB")]);
  t = (await run(t, [{ op: "update_clip", id: "vo1", duration: 6 }]))[0];
  check("changing the end of the chain updates its start", near(at(t, "cB").duration, 5.5) && near(at(t, "cA").duration, 5), [at(t, "cA"), at(t, "cB")]);

  // bad references: bad_ref, nothing written
  const Q = join(tmp, "proj-ref");
  api.create(Q, { preset: "720p" });
  await applyLatest(Q, [
    { op: "add_clip", track: "main", src: join(m, "p.png"), id: "img1", duration: 2 },
    { op: "add_clip", track: "main", src: join(m, "p.png"), id: "img2", duration: 2 },
    { op: "add_clip", track: "overlay", text: "vo", id: "vo1", at: 0, duration: 3 },
    { op: "add_clip", track: "overlay", text: "x", id: "cA", at: 0, duration: 1 }, { op: "add_clip", track: "overlay", text: "x", id: "cB", at: 0, duration: 1 }, { op: "add_clip", track: "overlay", text: "x", id: "cC", at: 0, duration: 1 },
    { op: "add_clip", track: "overlay", text: "x", id: "ue", at: 0, until_end: true },
    { op: "add_clip", track: "text", text: "x", id: "att", attach_to: "img1", offset: 0.1, match_duration: true },
    { op: "update_clip", id: "cA", match_duration: "cB" }, { op: "update_clip", id: "cB", match_duration: "cC" },
  ]);
  const rev = async () => (await api.info(Q, "json")).timeline.revision;
  const r0 = (await rev());
  for (const [name, ops] of [
    ["unknown id", [{ op: "update_clip", id: "img2", match_duration: "nope" }]],
    ["unknown ref", [{ op: "update_clip", id: "img2", match_duration: "overlay#99" }]],
    ["unknown track", [{ op: "update_clip", id: "img2", match_duration: "nowhere#0" }]],
    ["itself", [{ op: "update_clip", id: "img2", match_duration: "img2" }]],
    ["a 2-cycle", [{ op: "update_clip", id: "cB", match_duration: "cA" }]],
    ["a 3-cycle", [{ op: "update_clip", id: "cC", match_duration: "cA" }]],
    ["a cycle inside one batch", [{ op: "update_clip", id: "img2", match_duration: "vo1" }, { op: "update_clip", id: "vo1", match_duration: "img2" }]],
    ["an until_end target", [{ op: "update_clip", id: "img2", match_duration: "ue" }]],
    ["a cycle through an attached length", [{ op: "add_clip", track: "overlay", text: "x", id: "ay", attach_to: "cA", match_duration: true }, { op: "update_clip", id: "cC", match_duration: "ay" }]],
    ["a chain that reaches an until_end clip", [{ op: "add_clip", track: "overlay", text: "x", id: "uy", attach_to: "ue", match_duration: true }, { op: "update_clip", id: "img2", match_duration: "uy" }]],
    ["add_clip on a chain that reaches an until_end clip", [{ op: "add_clip", track: "overlay", text: "x", id: "uy", attach_to: "ue", match_duration: true }, { op: "add_clip", track: "main", src: join(m, "p.png"), match_duration: "uy" }]],
    ["add_clip, unknown id", [{ op: "add_clip", track: "main", src: join(m, "p.png"), match_duration: "nope" }]],
  ] as [string, any[]][]) {
    try { await applyLatest(Q, ops); check(`${name}: bad_ref`, false, "no error"); }
    catch (e: any) { check(`${name}: bad_ref, a hint, nothing written`, e.code === "bad_ref" && !!e.hint && (await rev()) === r0, { code: e.code, message: e.message, hint: e.hint }); }
  }
  check("the unknown-id hint suggests a name", await applyLatest(Q, [{ op: "update_clip", id: "img1", match_duration: "img22" }]).then(() => "", (e: any) => e.hint) === "did you mean 'img2'?");
  const qi = (await api.info(Q, "json"));
  await applyLatest(Q, [{ op: "update_clip", id: "img2", match_duration: "vo1" }]);
  const qi2 = (await api.info(Q, "json"));
  check("project_info shows the resolved duration", qi.errors === 0 && qi2.errors === 0 && qi2.timeline.tracks[0].clips[1].duration === 3 && near(qi2.duration, 5), qi2.timeline.tracks[0].clips);

  // remove_clip of the target
  t = (await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1", end_offset: 0.5 }]))[0];
  let [t2, [rm]] = (await run(t, [{ op: "remove_clip", id: "vo1" }]));
  check("remove_clip of the target keeps the follower with a plain duration", at(t2, "img2") && near(at(t2, "img2").duration, 2.5) && at(t2, "img2").match_duration === undefined && at(t2, "img2").end_offset === undefined && JSON.stringify(rm.unlinked_durations) === '["img2"]' && !rm.removed_attached.length, { rm, c: at(t2, "img2") });
  t = (await run((await base()), [
    { op: "add_clip", track: "overlay", asset: "i", id: "box", at: 0, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "i", id: "tag", attach_to: "box", offset: 0, duration: 2, at: 0 },
    { op: "add_clip", track: "main", asset: "i", id: "img4", match_duration: "tag" },
  ]))[0];
  [t2, [rm]] = (await run(t, [{ op: "remove_clip", id: "box" }]));
  check("removing an attached target unlinks its followers too", JSON.stringify(rm.removed_attached) === '["tag"]' && JSON.stringify(rm.unlinked_durations) === '["img4"]' && at(t2, "img4").match_duration === undefined && at(t2, "img4").duration === 2, { rm, c: at(t2, "img4") });

  // split / duplicate
  t = (await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1", end_offset: 1 }]))[0]; // img2: 2..4 (2 s)
  let [t3, [sp]] = (await run(t, [{ op: "split_clip", id: "img2", at: 3 }]));
  const [l, r] = [at(t3, sp.left), at(t3, sp.right)];
  check("split of a follower: both halves keep their length and drop the reference", l.duration === 1 && r.duration === 1 && l.match_duration === undefined && r.match_duration === undefined && l.end_offset === undefined && r.end_offset === undefined, { l, r });
  t3 = (await run(t3, [{ op: "update_clip", id: "vo1", duration: 9 }]))[0];
  check("  and a later change of the target leaves them alone", at(t3, sp.left).duration === 1 && at(t3, sp.right).duration === 1);
  [t3, [sp]] = (await run(t, [{ op: "split_clip", id: "vo1", at: 1.5 }]));
  check("split of the target: the follower keeps following the left half", at(t3, "img2").match_duration === "vo1" && near(at(t3, "img2").duration, 0.5), at(t3, "img2"));
  [t3, [sp]] = (await run(t, [{ op: "duplicate_clip", id: "img2" }]));
  check("duplicate keeps the reference", at(t3, sp.id).match_duration === "vo1" && at(t3, sp.id).end_offset === 1 && near(at(t3, sp.id).duration, 2), at(t3, sp.id));

  // hand-edited timelines
  const bad = async (name: string, edit: (x: any) => void) => {
    const x = structuredClone((await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1" }]))[0]);
    edit(x);
    const e = validate(x).filter((i: any) => i.level === "error" && /<img2>\.match_duration$/.test(i.path));
    check(`validate: ${name}`, e.length === 1, validate(x).filter((i: any) => i.level === "error"));
  };
  (await bad("a missing clip", (x) => { at(x, "img2").match_duration = "ghost"; }));
  { const x = structuredClone((await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1" }]))[0]); at(x, "img2").match_duration = "ghost";
    check("validate: the missing-clip hint does not offer true", validate(x).find((i: any) => /<img2>\.match_duration$/.test(i.path))?.hint === "name an existing clip id, or remove match_duration"); }
  (await bad("until_end together with a followed length", (x) => { at(x, "img2").until_end = true; }));
  (await bad("itself", (x) => { at(x, "img2").match_duration = "img2"; }));
  (await bad("a cycle", (x) => { at(x, "vo1").match_duration = "img2"; at(x, "img2").match_duration = "vo1"; }));
  (await bad("an until_end target", (x) => { at(x, "vo1").until_end = true; }));
  (await bad("a cycle through an attached length", (x) => { at(x, "vo1").attach_to = "img2"; at(x, "vo1").match_duration = true; }));
  { // a follower of an attached-length clip: lengths settle in one call, the magnetic clip after it moves with them
    const [x] = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "tag", attach_to: "img1", offset: 0.5, match_duration: true }, { op: "update_clip", id: "img2", match_duration: "tag" }]));
    check("a clip can follow an attached match_duration:true clip", near(at(x, "tag").duration, 1.5) && near(at(x, "img2").duration, 1.5) && !validate(x).some((i: any) => i.level === "error"), [at(x, "tag"), at(x, "img2")]);
    at(x, "img1").duration = 4;
    resolve(x);
    const once = structuredClone(x), twice = structuredClone(resolve(structuredClone(x)));
    check("  and one resolve settles the chain: attached length, follower, the clip after it", near(at(x, "tag").duration, 3.5) && near(at(x, "img2").duration, 3.5) && near(at(x, "img3").start, 7.5) && JSON.stringify(once) === JSON.stringify(twice), [at(x, "tag"), at(x, "img2"), at(x, "img3")]);
  }
  { // ... but not through to an until_end clip: before it on a magnetic track, its start would move with its own length
    const x = (await base());
    x.tracks.find((tr: any) => tr.id === "main")!.clips.push({ id: "ue", type: "image", asset: "i", start: 0, duration: 1, until_end: true });
    x.tracks.find((tr: any) => tr.id === "main")!.clips.unshift({ id: "af", type: "image", asset: "i", start: 0, duration: 1, match_duration: "ay" });
    x.tracks.find((tr: any) => tr.id === "overlay")!.clips.push({ id: "ay", type: "image", asset: "i", start: 0, duration: 1, attach_to: "ue", match_duration: true });
    check("validate: a follower whose length chain reaches an until_end clip is an error", validate(x).some((i: any) => i.level === "error" && i.path.endsWith("<af>.match_duration") && /until_end/.test(i.message)), validate(x));
  }
  { const x = structuredClone((await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1" }]))[0]); at(x, "vo1").match_duration = true;
    check("validate: match_duration:true without attach_to is a plain length, so a good target", !validate(x).some((i: any) => i.level === "error"), validate(x)); }
  (await bad("a number", (x) => { at(x, "img2").match_duration = 5; }));
  { // one resolve() of a hand-edited project: followers settle before the magnetic layout, so the clip after a follower moves with it
    const x = structuredClone((await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1" }]))[0]);
    at(x, "vo1").duration = 5;
    resolve(x);
    check("resolve once: a follower settles before the magnetic layout", at(x, "img2").duration === 5 && at(x, "img3").start === 7, [at(x, "img2"), at(x, "img3")]);
  }
  const ok = structuredClone((await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1" }]))[0]);
  check("validate: a good reference is clean", !validate(ok).some((i: any) => i.level === "error"), validate(ok));

  // saved values that would hang or crash a render are refused at validation
  const errAt = (x: any, re: RegExp) => validate(x).some((i: any) => i.level === "error" && re.test(i.path));
  const bx = (edit: (x: any) => void) => { const x = structuredClone(ok); edit(x); return x; };
  for (const sp of [-1, 0, 9]) check(`validate: speed ${sp} is an error`, errAt(bx((x) => { at(x, "vo1").speed = sp; }), /<vo1>\.speed$/));
  for (const sp of [0.1, 2, 8]) check(`validate: speed ${sp} is clean`, !errAt(bx((x) => { at(x, "vo1").speed = sp; }), /speed/));
  for (const sr of [0, 0.5, 44100.5, 7999, 192001]) check(`validate: settings.sample_rate ${sr} is an error`, errAt(bx((x) => { x.settings.sample_rate = sr; }), /^\$\.settings\.sample_rate$/));
  for (const sr of [8000, 44100, 48000, 192000]) check(`validate: settings.sample_rate ${sr} is clean`, !errAt(bx((x) => { x.settings.sample_rate = sr; }), /sample_rate/));
  const ramp = { speed: [[0, 1], [1, 2]] };
  // a video clip vd9 on the main track, with `extra` fields; its sound (au9) is detached when `detached`
  const vd = (extra: any, detached = false) => bx((x) => {
    x.assets.vv = { path: "/none.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
    const main = x.tracks.find((t: any) => t.id === "main");
    main.clips.push({ id: "vd9", type: "video", asset: "vv", start: 6, duration: 2, ...extra });
    if (detached) main.clips.push({ id: "au9", type: "audio", asset: "vv", start: 6, duration: 2, attach_to: "vd9" });
  });
  const ramped = (kfs: any, extra: any = {}) => vd({ keyframes: { speed: kfs }, ...extra });
  check("validate: a ramp on a video without detached audio is clean", !errAt(ramped(ramp.speed), /vd9/));
  const withAudio = validate(vd({ keyframes: ramp }, true)).filter((i: any) => i.level === "error" && /<vd9>\.keyframes\.speed$/.test(i.path));
  check("validate: a ramp on a video with detached audio is an error naming both ids", withAudio.length === 1 && /vd9/.test(withAudio[0].message) && /au9/.test(withAudio[0].message) && /attach_audio id=vd9/.test(withAudio[0].hint ?? ""), withAudio);
  const both = validate(vd({ speed: 2, keyframes: ramp })).filter((i: any) => i.level === "error" && /<vd9>\.speed$/.test(i.path));
  check("validate: speed != 1 together with a ramp is an error that says the ramp sets the speed", both.length === 1 && /a ramp sets the speed/.test(both[0].hint ?? ""), both);
  check("validate: speed 1 with a ramp is clean, and a constant speed without a ramp is clean", !errAt(vd({ speed: 1, keyframes: ramp }), /vd9/) && !errAt(vd({ speed: 2 }), /vd9/));
  for (const v of [0, 9]) check(`validate: a speed keyframe of ${v} is an error`, errAt(ramped([[0, 1], [1, v]]), /<vd9>\.keyframes\.speed$/));
  check("validate: speed keyframes of 0.1 and 8 are clean", !errAt(ramped([[0, 0.1], [1, 8]]), /vd9/));
  const over = validate(ramped([[0, 8], [1, 0.1, "back_out"]])).filter((i: any) => i.level === "error" && /<vd9>\.keyframes\.speed$/.test(i.path));
  check("validate: an overshooting easing is refused only where the curve leaves 0.1..8, naming the segment and the value", over.length === 1 && /back_out.*t=0 and t=1.*to -\d/.test(over[0].message), over);
  check("validate: elastic_out is refused at its true peak (0.1 -> 5.8662 reaches 8.018)", errAt(ramped([[0, 0.1], [1, 5.8662, "elastic_out"]]), /<vd9>\.keyframes\.speed$/));
  check("validate: back_out inside 0.1..8 is clean, and so is an easing on the first keyframe (it has no effect)", !errAt(ramped([[0, 1], [1, 2, "back_out"]]), /vd9/) && !errAt(ramped([[0, 1, "back_out"], [1, 2]]), /vd9/));
  const withText = (x: any) => { x.tracks.find((t: any) => t.id === "main").clips.push({ id: "tx9", type: "text", text: "hi", start: 6, duration: 1 }); return x; };
  check("validate: keyframes.speed on an image clip is an error", errAt(bx((x) => { at(x, "img2").keyframes = ramp; }), /<img2>\.keyframes\.speed$/));
  check("validate: keyframes.speed on a text clip is an error", errAt(bx((x) => { at(withText(x), "tx9").keyframes = ramp; }), /<tx9>\.keyframes\.speed$/));
  check("validate: keyframes.speed on a video clip is clean", !errAt(bx((x) => { x.assets.vv = { path: "/none.mp4", kind: "video", duration: 10, ...VF }; x.tracks.find((t: any) => t.id === "main").clips.push({ id: "vd9", type: "video", asset: "vv", start: 6, duration: 2, keyframes: ramp }); }), /keyframes\.speed$/));
  check("validate: keyframes.speed on an audio clip is an error", errAt(bx((x) => { at(x, "vo1").keyframes = ramp; }), /<vo1>\.keyframes\.speed$/));
  check("validate: a transition object without a type is an error", errAt(bx((x) => { at(x, "img2").transition = { duration: 0.3 }; }), /<img2>\.transition\.type$/));
  check("validate: a transition object with a type is clean", !errAt(bx((x) => { at(x, "img2").transition = { type: "crossfade", duration: 0.3 }; }), /transition/));
  check("validate: settings.effects as a string is an error, not a throw", errAt(bx((x) => { x.settings.effects = "glitch"; }), /^\$\.settings\.effects$/));
  check("validate: settings.effects null (set_settings effects:null) is clean", !errAt(bx((x) => { x.settings.effects = null; }), /effects/));
  check("validate: a transition object with type null is an error", errAt(bx((x) => { at(x, "img2").transition = { type: null, duration: 0.3 }; }), /<img2>\.transition\.type$/));
  for (const k of ["effects", "filters"]) check(`validate: clip ${k} as a string is an error, not a throw`, errAt(bx((x) => { at(x, "img2")[k] = "grain"; }), new RegExp(`<img2>\\.${k}$`)));

  // match_duration:true with attach_to, as before
  t = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "ovl", attach_to: "img1", offset: 0.3, match_duration: true, end_offset: 0.2 }]))[0];
  check("match_duration:true with attach_to: target - offset - end_offset", near(at(t, "ovl").duration, 1.5) && near(at(t, "ovl").start, 0.3), at(t, "ovl"));
  t = (await run(t, [{ op: "update_clip", id: "img1", duration: 4 }]))[0];
  check("  and it follows the target", near(at(t, "ovl").duration, 3.5), at(t, "ovl"));

  // computed durations are not silently overwritten
  const refuses = async (tt: any, ops: any[], name: string, hint: RegExp) => {
    try { (await run(tt, ops)); check(name, false, "no error"); }
    catch (e: any) { check(name, e.code === "computed_duration" && hint.test(e.hint ?? ""), { code: e.code, message: e.message, hint: e.hint }); }
  };
  const fol = (await run((await base()), [{ op: "add_clip", track: "main", asset: "i", id: "img4", duration: 2 }, { op: "update_clip", id: "img2", match_duration: "vo1" },
    { op: "add_clip", track: "overlay", asset: "i", id: "ovl", attach_to: "img1", offset: 0.3, match_duration: true }]))[0];
  const R1 = /follows 'vo1'.*end_offset.*match_duration=null/;
  (await refuses(fol, [{ op: "update_clip", id: "img2", duration: 1 }], "update_clip duration on a follower is refused", R1));
  (await refuses(fol, [{ op: "update_clip", id: "img2", set: { duration: 1 } }], "  also through set", R1));
  (await refuses(fol, [{ op: "update_clip", id: "ovl", duration: 1 }], "update_clip duration on an attached match_duration:true clip is refused", /attach_to target 'img1'.*match_duration=null/));
  for (const [k, v] of [["duration", 1], ["end", 1], ["trim_start", 0.5], ["trim_end", 0.5]] as const)
    (await refuses(fol, [{ op: "trim_clip", id: "img2", [k]: v }], `trim_clip ${k} on a follower is refused`, R1));
  (await refuses(fol, [{ op: "roll_edit", id: "img1", by: 0.2 }], "roll_edit with a follower on the right is refused", R1));
  (await refuses(fol, [{ op: "roll_edit", id: "img2", by: 0.2 }], "roll_edit with a follower on the left is refused", R1));
  (await refuses(fol, [{ op: "slide_clip", id: "img3", by: 0.2 }], "slide_clip next to a follower is refused", R1));
  {
    const [x, [u]] = (await run(fol, [{ op: "update_clip", id: "img2", duration: 1, match_duration: null, end_offset: null }]));
    check("update_clip may set duration while it drops match_duration", u.duration === 1 && at(x, "img2").match_duration === undefined && at(x, "img3").start === 3, [u, at(x, "img3")]);
    const [, [u2]] = (await run(fol, [{ op: "update_clip", id: "img2", end_offset: 1 }]));
    check("end_offset is the allowed edit, and the result is post-resolve", u2.duration === 2, u2);
    const [y, [sl]] = (await run(fol, [{ op: "slide_clip", id: "img2", by: 0.2 }]));
    check("slide_clip of the follower itself still works", sl.id === "img2" && sl.duration === at(y, "img2").duration, sl);
  }
  {
    const t0 = (await base());
    t0.assets.v = { path: "/none.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
    const [x1] = (await run(t0, [{ op: "add_clip", track: "main", asset: "v", id: "vid1", in: 1, duration: 2 }, { op: "detach_audio", id: "vid1" }]));
    const aud = x1.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio" && c.attach_to === "vid1").id;
    const [x2] = (await run(x1, [{ op: "update_clip", id: aud, match_duration: "vo1" }]));
    (await refuses(x2, [{ op: "j_cut", id: "vid1", seconds: 0.5 }], "j_cut on a computed-length audio clip is refused", R1));
  }
  {
    const [x, [sn]] = (await run(fol, [{ op: "snap_to_beats", track: "main", beats: [0, 1, 2, 3, 4, 5, 6] }]));
    check("snap_to_beats keeps computed clips and lists them", JSON.stringify(sn.kept_computed) === '["img2"]' && x && at(x, "img2").match_duration === "vo1" && at(x, "img2").duration === 3, sn);
    check("  and retimed lists the values that were applied", sn.retimed.length > 0 && sn.retimed.every((r: any) => at(x, r.id).duration === r.duration) && !sn.retimed.some((r: any) => r.id === "img2"), sn);
    // a short list: a clip named in neither list is exactly one the list did not reach, and it is untouched
    const ids = (x: any) => x.tracks.find((tr: any) => tr.id === "main").clips.map((c: any) => c.id);
    const [sx, [ss]] = (await run(fol, [{ op: "snap_to_beats", track: "main", beats: [0, 1, 2] }]));
    const named = [...ss.retimed.map((r: any) => r.id), ...ss.kept_computed], rest = ids(sx).filter((id: string) => !named.includes(id));
    check("snap_to_beats with a short list: the clips named in neither retimed nor kept_computed are the ones it did not reach, and keep their length", ids(sx).length === 4 && named.length === 2 && rest.length === 2 && rest.every((id: string) => at(sx, id).duration === at(fol, id).duration), ss);
  }
  {
    const code = async (beats: number[], t: any = fol) => { try { (await run(t, [{ op: "snap_to_beats", track: "main", beats }])); return "accepted"; } catch (e: any) { return e.code === "bad_beats" ? `bad_beats ${e.hint}` : `${e.code}: ${e.message}`; } };
    check("snap_to_beats refuses a descent past the track, and accepts a close pair past it", /^bad_beats/.test((await code([0, 1, 2, 3, 4, 3.5, 5]))) && (await code([0, 1, 2, 3, 4, 4.01, 5])) === "accepted");
    const rising = (await run(fol, [{ op: "update_clip", id: "img4", transition: { type: "crossfade", duration: 0.5 } }]))[0];
    const refused = [(await code([0, 1, 2, 2.04, 5], rising)), (await code([0, 1, 1, 3, 4])), (await code([-1, 0, 1, 2, 3])), (await code([0, 1, 2, 3, -2]))];
    const kept = (await (async () => { try { const [x, [n]] = (await run(fol, [{ op: "snap_to_beats", track: "main", beats: [0, 1, 1.03, 3] }])); return { x, n }; } catch (e: any) { return { err: e.code }; } })());
    check("snap_to_beats does not judge the beat pair of a clip that keeps its computed length", JSON.stringify(kept.n?.kept_computed) === '["img2"]' && at(kept.x, "img2").duration === at(fol, "img2").duration, kept.err ?? kept.n);
    check("snap_to_beats refuses a reached pair 0.05 s or less apart even with a transition to cover it, a repeat, a negative time, and a negative past the track; the hint names every and not --full",
      refused.every((r) => /^bad_beats/.test(r) && /every/.test(r) && !/--full/.test(r)), refused);
  }

  // match_duration:true without attach_to is a plain length, so a clip can follow it
  t = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "plain", at: 0, duration: 2, match_duration: true }, { op: "update_clip", id: "img2", match_duration: "plain" }]))[0];
  check("a match_duration:true clip without attach_to can be followed", at(t, "img2").duration === 2, at(t, "img2"));

  // until_end and a followed length
  for (const [name, ops] of [
    ["add_clip", [{ op: "add_clip", track: "overlay", asset: "i", id: "u1", until_end: true, match_duration: "vo1" }]],
    ["update_clip until_end on a follower", [{ op: "update_clip", id: "img2", match_duration: "vo1" }, { op: "update_clip", id: "img2", until_end: true }]],
    ["update_clip a reference on an until_end clip", [{ op: "add_clip", track: "overlay", asset: "i", id: "u1", until_end: true }, { op: "update_clip", id: "u1", match_duration: "vo1" }]],
  ] as [string, any[]][]) {
    try { (await run((await base()), ops)); check(`${name}: until_end with a followed length is refused`, false, "no error"); }
    catch (e: any) { check(`${name}: until_end with a followed length is refused`, e.code === "bad_value" && /until_end and match_duration both set the length; keep one/.test(e.message) && !!e.hint, { code: e.code, message: e.message }); }
  }

  // clips that lose their target by remove_track / remove_asset force keep their length
  t = (await run((await base()), [{ op: "update_clip", id: "img2", match_duration: "vo1", end_offset: 0.5 }]))[0];
  let [t4, [rt]] = (await run(t, [{ op: "remove_track", id: "voice" }]));
  check("remove_track: a follower of a removed clip keeps its length", JSON.stringify(rt.unlinked_durations) === '["img2"]' && at(t4, "img2").match_duration === undefined && at(t4, "img2").end_offset === undefined && near(at(t4, "img2").duration, 2.5), { rt, c: at(t4, "img2") });
  check("  and the timeline is valid", !validate(t4).some((i: any) => i.level === "error"), validate(t4));
  [t4, [rt]] = (await run(t, [{ op: "remove_asset", id: "s", force: true }]));
  check("remove_asset force: a follower of a removed clip keeps its length", JSON.stringify(rt.unlinked_durations) === '["img2"]' && at(t4, "img2").match_duration === undefined && near(at(t4, "img2").duration, 2.5), { rt, c: at(t4, "img2") });
  check("  and the timeline is valid", !validate(t4).some((i: any) => i.level === "error"), validate(t4));

  // freeze_frame and remove_silence: what they create from a follower is a plain clip
  {
    const t0 = (await base());
    t0.assets.v = { path: "/none.mp4", kind: "video", duration: 10, has_audio: false, ...VF };
    const [x, rs] = (await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "vid1", at: 0, duration: 1 }, { op: "update_clip", id: "vid1", match_duration: "vo1" },
      { op: "freeze_frame", id: "vid1", at: 0, duration: 1.5 }]));
    const fz = rs[2];
    check("freeze_frame: the freeze clip is plain and keeps its length", at(x, fz.id).match_duration === undefined && at(x, fz.id).end_offset === undefined && at(x, fz.id).duration === 1.5 && at(x, "vid1").match_duration === "vo1", { fz, c: at(x, fz.id) });
    const [x2, rs2] = (await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "vid1", at: 0, duration: 1 }, { op: "update_clip", id: "vid1", match_duration: "vo1" },
      { op: "freeze_frame", id: "vid1", at: 1.5, duration: 1 }]));
    for (const [name, atT] of [["after the clip ends", 50], ["before the clip starts", -2]] as const) {
      const t1 = (await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "vid1", at: 1, duration: 1 }]))[0], before = JSON.stringify(t1);
      let err: any;
      try { (await run(t1, [{ op: "freeze_frame", id: "vid1", at: atT, duration: 1 }])); } catch (e) { err = e; }
      check(`freeze_frame at a time ${name} is refused with its range, and nothing changes`, err?.code === "bad_value" && /1s to 2s/.test(err.message) && !!err.hint && JSON.stringify(t1) === before, { code: err?.code, message: err?.message });
    }
    // split and freeze on a clip whose source time is not in + t * speed: the halves and the freeze show what the renderer showed there
    const { speedIntegral } = await import("../src/anim.ts");
    const ramp = [[0, 2], [2, 2], [4, 1]];
    const [xr] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "rmp", at: 0, duration: 4, in: 1 }, { op: "set_keyframes", id: "rmp", prop: "speed", keyframes: ramp },
      { op: "split_clip", id: "rmp", at: 3 }]);
    const [rl, rr] = xr.tracks.find((tr: any) => tr.id === "overlay")!.clips;
    check("split_clip of a speed ramp: the right half starts at the source second the ramp reached and keeps the whole curve in its own time (keys before its head at negative times)",
      Math.abs(rr.in - (1 + speedIntegral(ramp, 3))) < 1e-3 && JSON.stringify(rr.keyframes.speed) === "[[-3,2],[-1,2],[1,1]]" && JSON.stringify(rl.keyframes.speed) === JSON.stringify(ramp)
      && !validate(xr).some((i: any) => i.level === "error"), { rl, rr });
    const eased = [[0, 1], [4, 2, "ease_in"]];
    const [xq] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "rmp", at: 0, duration: 4, in: 1 }, { op: "set_keyframes", id: "rmp", prop: "speed", keyframes: eased }, { op: "split_clip", id: "rmp", at: 2 }]);
    const [, qr] = xq.tracks.find((tr: any) => tr.id === "overlay")!.clips;
    check("  a cut inside an eased ramp segment keeps its shape: the right half plays the same source seconds the whole clip did, to its end",
      [0.5, 1, 2].every((u) => Math.abs(qr.in + speedIntegral(qr.keyframes.speed, u) - (1 + speedIntegral(eased, 2 + u))) < 1e-3), qr);
    const [xf, rf] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "rv", at: 0, duration: 4, in: 1, reverse: true }, { op: "freeze_frame", id: "rv", at: 1, duration: 1 }]);
    check("freeze_frame of a reversed clip holds the frame it showed: in + (duration - t) * speed", at(xf, rf[1].id).in === 4, at(xf, rf[1].id));
    const [xz] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "fz", at: 0, duration: 4, in: 2, freeze: true }, { op: "split_clip", id: "fz", at: 1 }, { op: "freeze_frame", id: "fz", at: 0.5, duration: 1 }]);
    check("  split and freeze of a freeze clip keep its frame", xz.tracks.find((tr: any) => tr.id === "overlay")!.clips.every((c: any) => c.in === 2), xz.tracks.find((tr: any) => tr.id === "overlay")!.clips);
    const [xe, re] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "rmp", at: 0, duration: 4, in: 1 }, { op: "set_keyframes", id: "rmp", prop: "speed", keyframes: ramp }, { op: "freeze_frame", id: "rmp", at: 4, duration: 1 }]);
    check("  freeze_frame at the end of a ramped clip holds the ramp's last source frame", Math.abs(at(xe, re[2].id).in - (1 + speedIntegral(ramp, 4))) < 1e-3, at(xe, re[2].id));
    const bad = validate({ ...structuredClone(t0), tracks: t0.tracks.map((tr: any) => tr.id === "text" ? { ...tr, clips: [{ id: "tq", type: "text", text: "q", start: 0, duration: 1, x: "%", y: "50%" }] } : tr) });
    check("validate: an x that is not a length is an error naming it; a percent is fine", bad.some((i: any) => i.level === "error" && /\.x$/.test(i.path)) && !bad.some((i: any) => /\.y$/.test(i.path)), bad.filter((i: any) => i.level === "error"));
    {
      // pair.ts on its own: by time on a free track, by list on a magnetic one
      const { blendsFrom } = await import("../src/pair.ts");
      const o = { start: (c: any) => c.s, end: (c: any) => c.s + c.d, drawn: (c: any) => c.on !== false };
      const free = (cl: any[]) => ({ clips: cl.map(([id, s, d, on]) => ({ id, s, d, on })) });
      const pf = (tr: any, i: number) => playsFrom(tr, i, o)?.id ?? null, bf = (tr: any, i: number) => blendsFrom(tr, i, o)?.id ?? null;
      const t1 = free([["A", 0, 5], ["B", 1, 8], ["C", 8, 2]]);
      check("playsFrom on a free track: the clip still playing where it starts that started last (C over B, not A that ended)", pf(t1, 2) === "B" && pf(t1, 1) === "A" && pf(t1, 0) === null);
      const t2 = free([["B", 1, 8], ["A", 0, 5], ["C", 8, 2]]);
      check("  of the clips below it, whatever their order (B is below A here)", pf(t2, 2) === "B" && pf(free([["C", 8, 2], ["A", 0, 5], ["B", 1, 8]]), 0) === null);
      const t3 = free([["A", 0, 2], ["X", 1, 1, false], ["B", 1.5, 2]]);
      check("  a clip that is not drawn plays nothing", pf(t3, 2) === "A");
      const t4 = free([["A", 2, 1], ["B", 2, 1]]);
      check("  same start: the one below plays into the one above, not the other way", pf(t4, 1) === "A" && pf(t4, 0) === null);
      const t5 = free([["A", 0, 2], ["B", 3, 1]]);
      check("blendsFrom: with no overlap, the clip that ended last before it ends (add_transition moves it back over it)", bf(t5, 1) === "A" && pf(t5, 1) === null && bf(t5, 0) === null);
      check("  magnetic: the clip before in the list, a gap that is not drawn too (the storyline overlaps them)", playsFrom({ magnetic: true, clips: [{ s: 0, d: 1, on: false }, { s: 1, d: 1 }] } as any, 1, o) !== null && playsFrom({ magnetic: true, clips: [{ s: 0, d: 1 }] } as any, 0, o) === null);
    }
    // On a free track the list is the draw order (later on top) and a transition plays from the clip pair.ts finds by time: an edit that moves a clip
    // keeps its layer, and every transition keeps its partner.
    const ovl = (x: any) => x.tracks.find((tr: any) => tr.id === "overlay")!;
    const ids = (x: any) => ovl(x).clips.map((c: any) => c.id).join();
    const from = (x: any, id: string) => { const tr = ovl(x), i = tr.clips.findIndex((c: any) => c.id === id); return playsFrom(tr, i, PAIR)?.id ?? null; };
    // add_transition into a clip after a short one: it moves back over it by the transition's length (not before its start) and is drawn over it
    const [xt] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "o1", at: 2, duration: 0.4 }, { op: "add_clip", track: "overlay", asset: "v", id: "o2", at: 3, duration: 1 },
      { op: "add_transition", to: "o2", type: "crossfade", duration: 0.5 }]);
    check("add_transition after a shorter clip: the incoming clip starts at that clip's start, plays from it, and is drawn over it",
      at(xt, "o2").start === 2 && from(xt, "o2") === "o1" && ids(xt) === "o1,o2", ovl(xt).clips);
    const [xt2] = await run(xt, [{ op: "add_transition", to: "o2", type: "dip_black", duration: 0.5 }]);
    check("  add_transition of another type again: same start, same pair, the new type", at(xt2, "o2").start === 2 && from(xt2, "o2") === "o1" && at(xt2, "o2").transition.type === "dip_black", ovl(xt2).clips);
    const [xu] = await run(xt, [{ op: "update_clip", id: "o2", set: { transition: { ease: "linear" } } }, { op: "trim_clip", id: "o1", trim_end: 0.1 }, { op: "update_clip", id: "o2", set: { transition: { type: "wipe_left" } } }]);
    check("  update_clip of the transition's type keeps the clip's start, its pair and the transition's length and easing",
      at(xu, "o2").start === 2 && from(xu, "o2") === "o1" && JSON.stringify(at(xu, "o2").transition) === '{"type":"wipe_left","duration":0.5,"ease":"linear"}', ovl(xu).clips);
    // moving clips keeps their layers: a start edit, a trim_start and a target that carries a connected clip, past other clips
    const [xs] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "r0", at: 0, duration: 5 }, { op: "add_clip", track: "overlay", asset: "v", id: "b1", at: 1, duration: 8 },
      { op: "update_clip", id: "r0", set: { start: 3 } }]);
    check("a start edit that moves a clip past another keeps its layer (b1 stays over r0)", ids(xs) === "r0,b1", ovl(xs).clips.map((c: any) => [c.id, c.start]));
    const [xh] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "h1", at: 0, duration: 3 }, { op: "add_clip", track: "overlay", asset: "v", id: "h2", at: 1, duration: 1 },
      { op: "trim_clip", id: "h1", trim_start: 2 }]);
    check("  so does trim_start", ids(xh) === "h1,h2" && at(xh, "h1").start === 2, ovl(xh).clips.map((c: any) => [c.id, c.start]));
    {
      const tb = structuredClone(t0); tb.assets.p = { path: "/none.png", kind: "image", width: 10, height: 10 };
      // ga follows the last main clip, gc is added after it at 0 s (so above it); moving that clip to the front carries ga past gc, and ga stays below
      const [xg] = await run(tb, [{ op: "add_clip", track: "main", asset: "p", id: "m1", duration: 1 }, { op: "add_clip", track: "overlay", asset: "v", id: "ga", attach_to: "m1", duration: 1 },
        { op: "add_clip", track: "overlay", asset: "v", id: "gc", at: at((await run(tb, [{ op: "add_clip", track: "main", asset: "p", id: "m1", duration: 1 }]))[0], "m1").start, duration: 1 },
        { op: "move_clip", id: "m1", index: 0 }]);
      check("  and a connected clip its target carries past another clip (ga stays below gc, as added)", ids(xg) === "ga,gc" && at(xg, "ga").start === 0 && at(xg, "gc").start > 0, ovl(xg).clips.map((c: any) => [c.id, c.start]));
      // a split under a transition: connected B starts over A's tail; the cut is in that overlap. B still plays from the left half (pair by time), and the right
      // half is drawn just above the left one, below B, as A was
      const [xq] = await run(tb, [{ op: "add_clip", track: "main", asset: "p", id: "pm1", duration: 4.5 }, { op: "add_clip", track: "main", asset: "p", id: "pm2", duration: 3 }]);
      const s2 = at(xq, "pm2").start;
      const [xp, rp] = await run(xq, [{ op: "add_clip", track: "overlay", asset: "v", id: "pA", at: s2 - 4.5, duration: 5 }, { op: "add_clip", track: "overlay", asset: "v", id: "pB", attach_to: "pm2", offset: 0, duration: 2 },
        { op: "update_clip", id: "pB", set: { transition: { type: "crossfade", duration: 0.5 } } }, { op: "split_clip", id: "pA", at: s2 + 0.25 }]);
      check("split_clip inside a transition on a free track: the incoming clip still plays from the left half, and both halves stay below it",
        ids(xp) === `pA,${rp[3].right},pB` && from(xp, "pB") === "pA", ovl(xp).clips.map((c: any) => [c.id, c.start, c.duration]));
      // splitting a lower clip under an overlay that started before the cut: the overlay stays on top, and a transition from it keeps its partner
      const [xl, rl] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "red", at: 0, duration: 5 }, { op: "add_clip", track: "overlay", asset: "v", id: "blue", at: 1, duration: 8 },
        { op: "add_clip", track: "overlay", asset: "v", id: "fin", at: 8, duration: 2, transition: { type: "crossfade", duration: 0.5 } }, { op: "split_clip", id: "red", at: 3 }]);
      check("  splitting a lower clip keeps the overlay above both halves, and a later transition still plays from the overlay",
        ids(xl) === `red,${rl[3].right},blue,fin` && from(xl, "fin") === "blue", ovl(xl).clips.map((c: any) => [c.id, c.start]));
    }
    // add_transition picks A; a later, shorter B plays where C will start. C goes just above A in the draw order, below B, so the renderer pairs it with A
    {
      const [xk] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "kA", at: 0, duration: 5 }, { op: "add_clip", track: "overlay", asset: "v", id: "kB", at: 3, duration: 1 },
        { op: "add_clip", track: "overlay", asset: "v", id: "kC", at: 5, duration: 2 }, { op: "add_transition", to: "kC", type: "crossfade", duration: 1.5 }]);
      check("add_transition over a clip another clip overlaps: the incoming clip goes just above the one it blends from, which the renderer pairs it with",
        at(xk, "kC").start === 3.5 && ids(xk) === "kA,kC,kB" && from(xk, "kC") === "kA", ovl(xk).clips.map((c: any) => [c.id, c.start]));
    }
    // a clip drawn above the incoming one is no partner (the fade-in would happen under it)
    const [xo] = await run(t0, [{ op: "add_clip", track: "overlay", asset: "v", id: "uA", at: 0, duration: 2, transition: { type: "crossfade", duration: 0.5 } },
      { op: "add_clip", track: "overlay", asset: "v", id: "uB", at: 3, duration: 1 }, { op: "update_clip", id: "uA", set: { start: 3.5 } }]);
    check("playsFrom: a clip drawn above the incoming one is not its partner", from(xo, "uA") === null && ids(xo) === "uA,uB", ovl(xo).clips.map((c: any) => [c.id, c.start]));
    // a new connected clip added without at goes where its target puts it, below a later clip it would otherwise cover
    {
      const tb = structuredClone(t0); tb.assets.p = { path: "/none.png", kind: "image", width: 10, height: 10 };
      const [xc] = await run(tb, [{ op: "add_clip", track: "overlay", asset: "v", id: "cA", at: 2, duration: 3 }, { op: "add_clip", track: "overlay", asset: "v", id: "cB", attach_to: "main#0", duration: 4 }]);
      check("add_clip of a connected clip with no at: placed by its resolved start, below a clip that starts later", ids(xc) === "cB,cA" && at(xc, "cB").start === 0, ovl(xc).clips.map((c: any) => [c.id, c.start]));
      // roll and slide find the touching clip by time, whatever the list order
      const [xr2] = await run(tb, [{ op: "add_clip", track: "overlay", asset: "v", id: "rB", at: 0, duration: 2 }, { op: "add_clip", track: "overlay", asset: "v", id: "rA", at: 4, duration: 2 },
        { op: "update_clip", id: "rB", set: { start: 6 } }, { op: "roll_edit", id: "rA", by: 0.5 }]);
      check("roll_edit on a free track finds the clip that starts where it ends, whatever the list order", ids(xr2) === "rB,rA" && at(xr2, "rA").duration === 2.5 && at(xr2, "rB").start === 6.5, ovl(xr2).clips.map((c: any) => [c.id, c.start, c.duration]));
      const [xl2] = await run(tb, [{ op: "add_clip", track: "overlay", asset: "v", id: "sB", at: 0, duration: 2 }, { op: "add_clip", track: "overlay", asset: "v", id: "sA", at: 4, duration: 2 },
        { op: "update_clip", id: "sB", set: { start: 6 } }, { op: "slide_clip", id: "sA", by: 0.5 }]);
      check("  and slide_clip trims that touching clip instead of overlapping it", at(xl2, "sA").start === 4.5 && at(xl2, "sB").start === 6.5 && at(xl2, "sB").duration === 1.5, ovl(xl2).clips.map((c: any) => [c.id, c.start, c.duration]));
    }
    {
      // expand_compound brings free-track clips back in their nested draw order: blue, drawn over red inside the compound, stays over it
      const [xe2] = await run(t0, [{ op: "add_track", id: "fx", kind: "video" }, { op: "add_clip", track: "fx", asset: "v", id: "eR", at: 0, duration: 5 }, { op: "add_clip", track: "fx", asset: "v", id: "eB", at: 1, duration: 2 },
        { op: "update_clip", id: "eR", set: { start: 2 } }, { op: "make_compound", ids: ["eR", "eB"], name: "g" }]);
      const cid = xe2.tracks.find((tr: any) => tr.id === "fx")!.clips.find((c: any) => c.type === "compound")!.id;
      const [xe3] = await run(xe2, [{ op: "expand_compound", id: cid }]);
      const fx = xe3.tracks.find((tr: any) => tr.id === "fx")!.clips.map((c: any) => c.id).join();
      check("expand_compound on a free track keeps the nested draw order (blue over red), not time order", fx === "eR,eB", fx);
    }
    const [xn] = await run(xt, [{ op: "remove_clip", id: "o1" }, { op: "add_transition", to: "o2", type: "none" }]);
    check("  type none clears a transition left on what is now the first clip; another type there is still no_previous", !at(xn, "o2").transition, at(xn, "o2"));
    const fz2 = rs2[2];
    check("freeze_frame inside a follower: both halves and the freeze clip are plain", [at(x2, "vid1"), at(x2, fz2.id)].every((c: any) => c.match_duration === undefined) && !x2.tracks.flatMap((tr: any) => tr.clips).some((c: any) => c.match_duration), x2.tracks.flatMap((tr: any) => tr.clips).map((c: any) => [c.id, c.match_duration, c.duration]));
  }
  {
    await applyLatest(Q, [{ op: "add_clip", track: "overlay", src: join(m, "a.mp4"), id: "vs1", at: 0, duration: 2 }, { op: "update_clip", id: "vs1", match_duration: "vo1", end_offset: 0.5 }]);
    const r = (await applyLatest(Q, [{ op: "remove_silence", id: "vs1" }])).results[0];
    const vs = (await api.info(Q, "json")).timeline.tracks.flatMap((tr: any) => tr.clips).filter((c: any) => r.segments.includes(c.id));
    check("remove_silence: the segments of a follower are plain clips", vs.length > 0 && vs.every((c: any) => c.match_duration === undefined && c.end_offset === undefined && typeof c.duration === "number"), { r, vs });
  }
  {
    const text = async (id: string) => String((await api.info(Q)).summary).split("\n").find((l: string) => l.includes(` ${id} `) || l.includes(` ${id}  `)) ?? "";
    await applyLatest(Q, [{ op: "update_clip", id: "img2", end_offset: 0.5 }]);
    const a1 = (await text("img2"));
    await applyLatest(Q, [{ op: "update_clip", id: "img2", end_offset: -0.3 }]);
    const a2 = (await text("img2"));
    check("the summary shows end_offset with its sign", a1.includes("length→vo1-0.5") && a2.includes("length→vo1+0.3"), [a1, a2]);
  }
}

console.log("attach graph: cycles are invalid, chains settle in one resolve, batch issue identity");
{
  const run = async (t: any, ops: any[]) => (await applyOps(null as any, t, ops));
  const at = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  const attachErrs = (t: any) => validate(t).filter((i: any) => i.level === "error" && /\.attach_to$/.test(i.path));
  const base = async () => {
    const t = newTimeline(640, 360, 30);
    t.assets.i = { path: "/none.png", kind: "image" };
    return (await run(t, [{ op: "add_clip", track: "main", asset: "i", id: "k0", duration: 2 }, { op: "add_clip", track: "overlay", asset: "i", id: "k1", at: 0, duration: 1 }]))[0];
  };
  const self = (await run((await base()), [{ op: "update_clip", id: "k1", attach_to: "k1" }]))[0];
  check("validate: a clip attached to itself is an error with a hint", attachErrs(self).length === 1 && !!attachErrs(self)[0].hint, validate(self));
  const cyc = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "k2", attach_to: "k1", at: 0, duration: 1 }, { op: "update_clip", id: "k1", attach_to: "k2" }]))[0];
  check("validate: an attach cycle is an error on each clip of it, with a hint", attachErrs(cyc).length === 2 && attachErrs(cyc).every((i: any) => !!i.hint), validate(cyc));
  const tail = structuredClone(cyc);
  at(tail, "k0").attach_to = "k1"; // k0 leads into the cycle without being in it
  check("validate: a clip leading into a cycle is not flagged", attachErrs(tail).length === 2 && attachErrs(tail).every((i: any) => !/<k0>/.test(i.path)), validate(tail));
  check("resolve: a saved cycle terminates", (() => { resolve(structuredClone(cyc)); return true; })());

  // a chain of 6 links, listed dependent-first, with stale starts
  const stale = async () => {
    const t = (await base());
    t.tracks.find((x: any) => x.id === "overlay")!.clips = [6, 5, 4, 3, 2, 1].map((n) => ({ id: `ch${n}`, type: "image", asset: "i", start: 0, duration: 1, attach_to: n === 1 ? "k0" : `ch${n - 1}`, offset: 1 }));
    return t;
  };
  const chain = resolve((await stale()));
  check("resolve: a 6-link chain listed dependent-first settles in one call", [1, 2, 3, 4, 5, 6].every((n) => near(at(chain, `ch${n}`).start, n)), [1, 2, 3, 4, 5, 6].map((n) => at(chain, `ch${n}`).start));
  check("  and the chain is valid", validate(chain).every((i: any) => i.level !== "error"), validate(chain));
  const once = (await stale());
  at(once, "ch3").match_duration = true; at(once, "ch3").end_offset = 0.25;
  once.tracks.push({ id: "bed", kind: "audio", clips: [{ id: "bd", type: "audio", asset: "i", start: 0, duration: 1, until_end: true }] });
  const first = structuredClone(resolve(once)), second = structuredClone(resolve(structuredClone(first)));
  check("resolve is a fixed point on a timeline with attach chains", JSON.stringify(first) === JSON.stringify(second), { first, second });

  // a clip whose length follows an until_end clip cannot set where that clip ends (each resolve would grow both)
  const chase = async (x: any) => {
    const t = (await base());
    t.tracks.push({ id: "bed", kind: "audio", clips: [{ id: "u", type: "audio", asset: "i", start: 0, duration: 1, until_end: true }] });
    t.tracks.find((tr: any) => tr.id === "overlay")!.clips.push({ id: "x", type: "image", asset: "i", start: 0, duration: 1, ...x });
    const a = structuredClone(resolve(t)), b = structuredClone(resolve(structuredClone(a)));
    return { stable: JSON.stringify(a) === JSON.stringify(b), len: at(a, "u").duration, a, b };
  };
  for (const [name, x] of [
    ["attached, negative end_offset", { attach_to: "u", match_duration: true, end_offset: -0.5 }],
    ["attached, an offset clamped at 0", { attach_to: "u", match_duration: true, offset: -1 }],
    ["named, negative end_offset", { match_duration: "u", end_offset: -0.5 }],
  ] as const) {
    const r = (await chase(x));
    check(`resolve: an until_end clip with a follower (${name}) is a fixed point and ends with the rest`, r.stable && near(r.len, 2), r);
  }
  const floor = (await chase({ attach_to: "u", match_duration: true, offset: 5 }));
  check("resolve: a follower that starts past the rest still extends the until_end clip by its minimum length", floor.stable && near(floor.len, 5.1), floor);
  { // on a magnetic track the clips after an until_end clip, and clips attached to them, move with it
    const t = (await base());
    t.tracks.find((tr: any) => tr.id === "main")!.clips.unshift({ id: "u", type: "image", asset: "i", start: 0, duration: 1, until_end: true });
    t.tracks.find((tr: any) => tr.id === "overlay")!.clips.push({ id: "c", type: "image", asset: "i", start: 0, duration: 1, attach_to: "k0", offset: 0.5 });
    const a = structuredClone(resolve(t)), b = structuredClone(resolve(structuredClone(a)));
    check("resolve: an until_end clip first on a magnetic track is a fixed point and ends with the clips that do not move with it", JSON.stringify(a) === JSON.stringify(b) && near(at(a, "u").duration, 1), { a, b });
  }

  // every length settles before any layout: one resolve gives the final answer (hand-edited: add_clip refuses attach_to on a magnetic track)
  const lengths = async (edit: (t: any) => void) => {
    const t = (await base());
    edit(t);
    const a = structuredClone(resolve(t)), b = structuredClone(resolve(structuredClone(a)));
    return { stable: JSON.stringify(a) === JSON.stringify(b), a };
  };
  const magnetic = (t: any) => t.tracks.find((tr: any) => tr.id === "main")!.clips;
  { // k1 (overlay, 1 s) is 3 s long: the magnetic clip m1 takes its length from it, and m2 starts after that length
    const r = (await lengths((t) => {
      at(t, "k1").duration = 3;
      magnetic(t).splice(1, 0, { id: "m1", type: "image", asset: "i", start: 2, duration: 1, attach_to: "k1", match_duration: true }, { id: "m2", type: "image", asset: "i", start: 3, duration: 1 });
    }));
    check("resolve: an attached length on a magnetic track settles before the clips after it are laid out", r.stable && near(at(r.a, "m1").duration, 3) && near(at(r.a, "m2").start, 5) && near(at(r.a, "m1").start, 0), r.a);
  }
  { // validate says what resolve does with attach_to on a magnetic track
    const t = (await base());
    magnetic(t).push({ id: "m1", type: "image", asset: "i", start: 2, duration: 1, attach_to: "k1", match_duration: true });
    check("validate: attach_to on a magnetic track is a warning that names the length it still takes", validate(t).some((i: any) => i.level === "warning" && /<m1>\.attach_to$/.test(i.path) && /match_duration/.test(i.message)), validate(t));
  }

  { // until_end clips on a magnetic track settle in one resolve: each one is stretched where its start is final
    const img = (id: string, x: any = {}) => ({ id, type: "image", asset: "i", start: 0, duration: 1, ...x });
    const build = async (clips: any[], rest: any[] = [img("p", { duration: 4 })]) => {
      const t = (await base());
      t.tracks = [{ id: "m", kind: "video", magnetic: true, clips }, { id: "o", kind: "video", clips: rest }];
      return t;
    };
    const runs = (t: any) => { let x = structuredClone(t); return [1, 2, 3, 4].map(() => JSON.stringify(x = resolve(x))); };
    const settled = (name: string, t: any, want: [string, number, number][]) => {
      const r = runs(t), x = JSON.parse(r[0]);
      check(`resolve: ${name} gives the same answer on every call`, r.every((y) => y === r[0]) && want.every(([id, s, d]) => near(at(x, id).start, s) && near(at(x, id).duration, d)), want.map(([id]) => [at(x, id).start, at(x, id).duration]));
      check(`  and the timeline is valid`, !validate(x).some((i: any) => i.level === "error"), validate(x));
    };
    settled("two until_end clips on one magnetic track", (await build([img("u1", { until_end: true }), img("u2", { until_end: true })])), [["u1", 0, 4], ["u2", 4, 0.1]]);
    settled("an until_end clip with a transition on a magnetic track", (await build([img("a"), img("u", { duration: 0.1, until_end: true, transition: { type: "crossfade", duration: 0.3 } })])), [["u", 0.7, 3.3]]);
    settled("an until_end clip whose transition is longer than its length ends with the rest, as long as the overlap", (await build([img("a", { duration: 3 }), img("u", { duration: 0.1, until_end: true, transition: { type: "crossfade", duration: 1 } })], [])), [["u", 2, 1]]);
    settled("an until_end clip after a clip that ends past the rest keeps its transition overlap, so the clip after it keeps its place", (await build([img("u1", { duration: 4, until_end: true }), img("a"), img("u2", { duration: 0.1, until_end: true, transition: { type: "crossfade", duration: 1 } }), img("b")])), [["u2", 4, 1], ["b", 5, 1]]);
    { // a clip attached to an until_end clip is counted in the end at the start it keeps (the clip before is disabled and ends past everything else)
      const t = (await build([img("a", { duration: 3, enabled: false }), img("u", { duration: 0.1, until_end: true, transition: { type: "crossfade", duration: 1 } })], [img("x", { duration: 0.5, attach_to: "u" }), img("bed", { until_end: true })]));
      const r = runs(t), x = JSON.parse(r[0]), xEnd = at(x, "x").start + at(x, "x").duration;
      check("resolve: a clip attached to an until_end clip ends with the until_end clips, which stay valid and stable", r.every((y) => y === r[0]) && xEnd <= at(x, "bed").start + at(x, "bed").duration + 1e-6 && !validate(x).some((i: any) => i.level === "error"), [at(x, "x"), at(x, "bed"), at(x, "u")]);
    }
    // attach_to on a magnetic track is a hand-edit (add_clip, update_clip, move_clip, duplicate_clip, track_to and update_track refuse it with attached_magnetic); what would not settle is refused
    const errAt = (t: any, id: string, field: string) => validate(t).some((i: any) => i.level === "error" && i.path.endsWith(`<${id}>.${field}`));
    const before = (await build([img("y", { attach_to: "u", match_duration: true }), img("u", { until_end: true })]));
    check("validate: a magnetic clip whose attached length reaches an until_end clip is an error", errAt(before, "y", "match_duration"), validate(before));
    const placed = (await build([img("a"), img("u", { until_end: true, attach_to: "a", offset: 0.5 })]));
    check("validate: an until_end clip on a magnetic track cannot be attached", errAt(placed, "u", "attach_to"), validate(placed));
    const off = (await build([], [img("p", { duration: 4 }), img("u", { until_end: true }), img("y", { attach_to: "u", match_duration: true })]));
    check("validate: the same attached length on a track that is not magnetic is accepted", !validate(off).some((i: any) => i.level === "error"), validate(off));
  }

  // the batch's "new issues" compare by clip identity
  const G = join(tmp, "proj-graph");
  api.create(G, { preset: "720p" });
  const png = join(m, "p.png");
  await applyLatest(G, [
    { op: "add_clip", track: "main", src: png, id: "g1", duration: 1 }, { op: "add_clip", track: "main", src: png, id: "g2", duration: 1 },
    { op: "add_clip", track: "overlay", src: png, id: "o1", at: 0, duration: 1 },
  ]);
  const code = async (ops: any[], o: any = {}) => { try { await applyLatest(G, ops, o); return "ok"; } catch (e: any) { return e.code; } };
  await applyLatest(G, [{ op: "update_clip", id: "g1", filters: ["nope"] }], { allowInvalid: true }); // a pre-existing error on main[0]
  check("an insert before a clip with an existing error is accepted", await code([{ op: "add_clip", track: "main", src: png, id: "g0", index: 0, duration: 1 }]) === "ok");
  const withTrack = async (f: (t: any) => void) => { const t = structuredClone((await api.info(G, "json")).timeline); f(t); return t; };
  await applyLatest(G, [{ op: "replace_timeline", timeline: (await withTrack((t) => t.tracks.push({ id: "bed", kind: "audio", clips: [], volume: "loud" }))) }], { allowInvalid: true });
  check("a new video track that moves a track with an existing error is accepted", await code([{ op: "add_clip", track: "overlay2", src: png, id: "o9", at: 0, duration: 1 }]) === "ok");
  await applyLatest(G, [{ op: "replace_timeline", timeline: (await withTrack((t) => t.tracks.find((x: any) => x.id === "overlay").clips.push({ type: "image", asset: t.tracks[0].clips[0].asset, start: 5, duration: 1 }))) }], { allowInvalid: true });
  check("a second clip without an id is a new error, not the old one", await code([{ op: "replace_timeline", timeline: (await withTrack((t) => t.tracks.find((x: any) => x.id === "overlay").clips.push({ type: "image", asset: t.tracks[0].clips[0].asset, start: 7, duration: 1 }))) }]) === "validation_failed");
  const copyOfG2 = (t: any, start: number) => t.tracks.find((x: any) => x.id === "overlay").clips.push({ ...t.tracks[0].clips.find((c: any) => c.id === "g2"), start });
  await applyLatest(G, [{ op: "replace_timeline", timeline: (await withTrack((t) => copyOfG2(t, 9))) }], { allowInvalid: true }); // id g2 now twice
  check("another copy of an already duplicated clip id is a new error, not the old one", await code([{ op: "replace_timeline", timeline: (await withTrack((t) => copyOfG2(t, 11))) }]) === "validation_failed");
  const bothG2 = async (f: (c: any) => void) => (await withTrack((t) => { for (const tr of t.tracks) for (const c of tr.clips) if (c.id === "g2") f(c); }));
  await applyLatest(G, [{ op: "replace_timeline", timeline: (await bothG2((c) => { c.filters = ["nope"]; })) }], { allowInvalid: true });
  check("a clip that shifts the index of a duplicated id's copy is accepted", await code([{ op: "add_clip", track: "overlay", src: png, id: "o0", at: 7, duration: 1 }]) === "ok");
  check("removing one copy of a duplicated id keeps the survivor's old errors old", await code([{ op: "replace_timeline", timeline: (await withTrack((t) => { const o = t.tracks.find((x: any) => x.id === "overlay"); o.clips = o.clips.filter((c: any) => c.id !== "g2"); })) }]) === "ok");
  // a ripple follows an attach chain of any depth (17 links here)
  const blank = newTimeline(640, 360, 30); blank.assets.i = { path: "/none.png", kind: "image" };
  const [deep] = (await run(blank, [
    { op: "add_clip", track: "free", asset: "i", id: "R", at: 0, duration: 1 }, { op: "add_clip", track: "free", asset: "i", id: "B", at: 3, duration: 1 },
    ...Array.from({ length: 17 }, (_, k) => ({ op: "add_clip", track: "links", asset: "i", id: `k${k}`, attach_to: k ? `k${k - 1}` : "B", offset: 0.1, duration: 0.1 })),
    { op: "add_clip", track: "free", asset: "i", id: "A", attach_to: "k16", offset: 2, duration: 1 },
    { op: "remove_clip", id: "R", ripple: true }]));
  check("a ripple moves a clip at the end of a 17-link attach chain once, with its chain", near(at(deep, "B").start, 2) && near(at(deep, "A").start, 2 + 1.7 + 2), [at(deep, "B").start, at(deep, "k16").start, at(deep, "A").start]);
  const N = join(tmp, "proj-nested");
  api.create(N, { preset: "720p" });
  await applyLatest(N, [{ op: "add_clip", track: "main", src: png, id: "n1", duration: 1 }, { op: "add_clip", track: "main", src: png, id: "n2", duration: 1 }, { op: "make_compound", ids: ["n1", "n2"], name: "grp" }]);
  const withFilter = async (ids: string[]) => { const t = structuredClone((await api.info(N, "json")).timeline); for (const c of t.tracks.find((x: any) => x.id === "main").clips[0].tracks[0].clips) if (ids.includes(c.id)) c.filters = ["nope"]; return t; };
  await applyLatest(N, [{ op: "replace_timeline", timeline: (await withFilter(["n1"])) }], { allowInvalid: true }); // one nested error already there
  const rejected = await applyLatest(N, [{ op: "replace_timeline", timeline: (await withFilter(["n1", "n2"])) }]).catch((e: any) => e);
  check("a second nested error with the same message is new, not collapsed onto the compound", rejected.code === "validation_failed" && (await api.info(N)).errors === 1, rejected.code);
}

console.log("pieces of an attached clip keep their place and length");
{
  const run = async (t: any, ops: any[]) => (await applyOps(null as any, t, ops));
  const at = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  const valid = (name: string, t: any) => check(`${name}: validation is clean`, !validate(t).some((i: any) => i.level === "error"), validate(t));
  const base = async () => {
    const t = newTimeline(640, 360, 30);
    t.assets.i = { path: "/none.png", kind: "image" };
    t.assets.v = { path: "/none.mp4", kind: "video", duration: 10, has_audio: false, ...VF };
    t.assets.av = { path: "/none2.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
    return (await applyOps(null as any, t, [
      { op: "add_clip", track: "main", asset: "i", id: "img1", duration: 4 },
      { op: "add_clip", track: "main", asset: "i", id: "img2", duration: 2 },
      { op: "add_clip", track: "overlay", asset: "v", id: "ovl", attach_to: "img1", offset: 0.5, in: 1, duration: 2 },
    ]))[0];
  };
  // plain duration
  let [t, [sp]] = (await run((await base()), [{ op: "split_clip", id: "ovl", at: 1.5 }]));
  let [l, r] = [at(t, sp.left), at(t, sp.right)];
  check("split of an attached clip: the left keeps its place, the right starts at the split time", near(l.start, 0.5) && near(r.start, 1.5) && near(l.offset, 0.5) && near(r.offset, 1.5), { l, r });
  check("  both stay attached to the same target and the lengths sum to the original", l.attach_to === "img1" && r.attach_to === "img1" && near(l.duration + r.duration, 2) && near(r.in, 2), { l, r });
  valid("split of an attached clip", t);
  // retime the target
  const [t3] = (await run(t, [{ op: "move_clip", id: "img1", index: 1 }]));
  check("moving the target moves both halves and keeps their gap", near(at(t3, "img1").start, 2) && near(at(t3, sp.left).start, 2.5) && near(at(t3, sp.right).start, 3.5), [at(t3, sp.left), at(t3, sp.right)]);
  valid("retimed target", t3);
  // computed length
  const [tm, [, spm]] = (await run((await base()), [{ op: "update_clip", id: "ovl", match_duration: true, end_offset: 0.5 }, { op: "split_clip", id: "ovl", at: 2 }]));
  [l, r] = [at(tm, "ovl"), at(tm, spm.right)];
  check("split with a computed length: plain durations that sum to the original, no match_duration/end_offset", near(l.duration, 1.5) && near(r.duration, 1.5) && near(l.start, 0.5) && near(r.start, 2) && [l, r].every((c: any) => c.match_duration === undefined && c.end_offset === undefined), { l, r });
  valid("split with a computed length", tm);
  const [tm3] = (await run(tm, [{ op: "update_clip", id: "img1", duration: 6 }]));
  check("  a later change of the target leaves the lengths alone", near(at(tm3, "ovl").duration, 1.5) && near(at(tm3, spm.right).duration, 1.5), [at(tm3, "ovl"), at(tm3, spm.right)]);
  // freeze_frame (a later clip attached to a main clip, and a clip attached to that one, shift too)
  const fbase = (await run((await base()), [
    { op: "add_clip", track: "overlay", asset: "i", id: "tail", attach_to: "img2", offset: 0, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "i", id: "sub", attach_to: "tail", offset: 0.25, duration: 0.5 },
  ]))[0];
  check("freeze setup: the later clips sit where expected", near(at(fbase, "tail").start, 4) && near(at(fbase, "sub").start, 4.25), [at(fbase, "tail"), at(fbase, "sub")]);
  const [tf, rf] = (await run(fbase, [{ op: "freeze_frame", id: "ovl", at: 1.5, duration: 1 }]));
  const fz = at(tf, rf[0].id), fl = at(tf, "ovl"), fr = tf.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "video" && c.id !== "ovl" && !c.freeze);
  check("freeze_frame on an attached clip: the freeze clip is attached and placed at the freeze time", fz.attach_to === "img1" && near(fz.start, 1.5) && near(fz.duration, 1) && near(fl.start, 0.5) && near(fl.duration, 1), { fz, fl });
  check("  the right part sits after the freeze", fr && near(fr.start, 2.5) && near(fr.duration, 1) && fr.attach_to === "img1", fr);
  check("  later attached clips move by their offset, and a clip attached to one of them follows once", near(at(tf, "tail").start, 5) && near(at(tf, "sub").start, 5.25), [at(tf, "tail"), at(tf, "sub")]);
  valid("freeze_frame on an attached clip", tf);
  // ripple removal and duplicate: a start written on an attached clip is overwritten by resolve
  const [tr0] = (await run((await base()), [
    { op: "add_clip", track: "overlay", asset: "i", id: "gap", at: 2.5, duration: 0.5 },
    { op: "add_clip", track: "overlay", asset: "i", id: "tail", attach_to: "img2", offset: 0, duration: 1 },
  ]));
  const [tr1] = (await run(tr0, [{ op: "remove_clip", id: "gap", ripple: true }]));
  check("remove_clip ripple moves a later attached clip by its offset", near(at(tr0, "tail").start, 4) && near(at(tr1, "tail").start, 3.5), [at(tr0, "tail"), at(tr1, "tail")]);
  valid("remove_clip ripple", tr1);
  const [td, [dp]] = (await run((await base()), [{ op: "duplicate_clip", id: "ovl" }]));
  check("duplicate_clip of an attached clip lands after the original, attached to the same target, and reports no audio", dp.audio === undefined && at(td, dp.id).attach_to === "img1" && near(at(td, dp.id).start, 2.5) && near(at(td, dp.id).offset, 2.5), at(td, dp.id));
  valid("duplicate_clip of an attached clip", td);
  const [tdm, [, dpm]] = (await run((await base()), [{ op: "update_clip", id: "ovl", match_duration: true }, { op: "duplicate_clip", id: "ovl" }]));
  check("duplicate_clip of an attached clip with a computed length: the copy lands after it with the same length, as a plain duration", near(at(tdm, "ovl").duration, 3.5) && near(at(tdm, dpm.id).start, 4) && near(at(tdm, dpm.id).duration, 3.5) && at(tdm, dpm.id).match_duration === undefined && at(tdm, dpm.id).end_offset === undefined && at(tdm, "ovl").match_duration === true, [at(tdm, "ovl"), at(tdm, dpm.id)]);
  valid("duplicate_clip with a computed length", tdm);
  // chain: C and A on one track, B (on another track) attached to C, A attached to B: A follows C once
  const cbase = (await run((await base()), [
    { op: "add_track", id: "ty", kind: "video" },
    { op: "add_clip", track: "overlay", asset: "i", id: "gap", at: 1, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "i", id: "cc", at: 2, duration: 1 },
    { op: "add_clip", track: "ty", asset: "i", id: "bb", attach_to: "cc", offset: 0.5, duration: 2 },
    { op: "add_clip", track: "overlay", asset: "i", id: "aa", attach_to: "bb", offset: 3, duration: 1 },
  ]))[0];
  const [tc] = (await run(cbase, [{ op: "remove_clip", id: "gap", ripple: true }]));
  check("remove_clip ripple: a clip attached through a clip of another track follows once", near(at(cbase, "aa").start, 5.5) && near(at(tc, "cc").start, 1) && near(at(tc, "bb").start, 1.5) && near(at(tc, "aa").start, 4.5), ["cc", "bb", "aa"].map((i) => at(tc, i)));
  valid("remove_clip ripple through a chain", tc);
  // the shifted offset is clamped at 0, so a later move of the target does not leave the clip behind
  const kbase = (await run((await base()), [
    { op: "add_track", id: "ty", kind: "video" },
    { op: "add_clip", track: "ty", asset: "i", id: "mm", at: 0, duration: 6 },
    { op: "add_clip", track: "overlay", asset: "i", id: "gap", at: 0, duration: 3 },
    { op: "add_clip", track: "overlay", asset: "i", id: "att", attach_to: "mm", offset: 1, duration: 1 },
  ]))[0];
  const [tk] = (await run(kbase, [{ op: "remove_clip", id: "gap", ripple: true }]));
  check("remove_clip ripple: the shifted offset stops at the target's start", near(at(tk, "att").start, 0) && near(at(tk, "att").offset, 0), at(tk, "att"));
  const [tk2] = (await run(tk, [{ op: "move_clip", id: "mm", at: 3 }]));
  check("  and after the target moves the clip is at the target's new start", near(at(tk2, "att").start, 3), at(tk2, "att"));
  // freeze_frame when the target is on the same track, after the freeze time
  const sbase = (await run((await base()), [
    { op: "add_clip", track: "overlay", asset: "i", id: "tt", at: 5, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "v", id: "c0", attach_to: "tt", offset: -4, duration: 3 },
  ]))[0];
  check("freeze setup: c0 sits before its target", near(at(sbase, "c0").start, 1) && near(at(sbase, "tt").start, 5), [at(sbase, "c0"), at(sbase, "tt")]);
  const [ts, rsf] = (await run(sbase, [{ op: "freeze_frame", id: "c0", at: 2, duration: 1 }]));
  const sr = ts.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.attach_to === "tt" && c.id !== "c0" && !c.freeze);
  check("freeze_frame with the target later on the same track: left, freeze and right are contiguous", near(at(ts, "c0").start, 1) && near(at(ts, "c0").duration, 1) && near(at(ts, rsf[0].id).start, 2) && near(at(ts, rsf[0].id).duration, 1) && sr && near(sr.start, 3) && near(sr.duration, 2) && near(at(ts, "tt").start, 6), [at(ts, "c0"), at(ts, rsf[0].id), sr, at(ts, "tt")]);
  valid("freeze_frame with the target on the same track", ts);
  // freeze_frame through a clip that stays: X (attached to a later clip that shifts) is the freeze clip's target
  const pbase = (await run((await base()), [
    { op: "add_track", id: "x", kind: "video" },
    { op: "add_clip", track: "x", asset: "i", id: "tt", at: 5, duration: 1 },
    { op: "add_clip", track: "x", asset: "i", id: "xx", attach_to: "tt", offset: -4, duration: 1 },
    { op: "add_clip", track: "x", asset: "v", id: "c0", attach_to: "xx", offset: 1, duration: 2 },
  ]))[0];
  check("freeze setup: xx at 1, c0 at 2, tt at 5", near(at(pbase, "xx").start, 1) && near(at(pbase, "c0").start, 2) && near(at(pbase, "tt").start, 5), ["xx", "c0", "tt"].map((i) => at(pbase, i)));
  const [tp, [rp]] = (await run(pbase, [{ op: "freeze_frame", id: "c0", at: 3, duration: 2 }]));
  const pr = tp.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "video" && c.attach_to === "xx" && c.id !== "c0" && !c.freeze);
  check("freeze_frame when its target stays and follows a shifting clip: freeze at 3, right part at 5, the target stays at 1", near(at(tp, rp.id).start, 3) && near(rp.start, 3) && pr && near(pr.start, 5) && near(at(tp, "xx").start, 1) && near(at(tp, "tt").start, 7), [at(tp, rp.id), pr, at(tp, "xx"), at(tp, "tt")]);
  valid("freeze_frame through a clip that stays", tp);
  // detached audio
  const abase = (await run((await base()), [{ op: "add_clip", track: "main", asset: "av", id: "vid1", in: 1, duration: 2 }, { op: "detach_audio", id: "vid1" }]))[0];
  const aud = abase.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio").id;
  check("audio setup: attached to the video", at(abase, aud).attach_to === "vid1" && near(at(abase, aud).start, 6) && at(abase, aud).offset === 0, at(abase, aud));
  const [ta, [sa]] = (await run(abase, [{ op: "split_clip", id: aud, at: 7 }]));
  [l, r] = [at(ta, sa.left), at(ta, sa.right)];
  check("splitting the audio clip directly: the right half stays attached to the video at its place", l.attach_to === "vid1" && r.attach_to === "vid1" && near(l.start, 6) && near(r.start, 7) && near(r.offset, 1) && near(l.duration + r.duration, 2) && near(r.in, 2), { l, r });
  valid("split of an attached audio clip", ta);
  const [tv, [sv]] = (await run(abase, [{ op: "split_clip", id: "vid1", at: 7 }]));
  const vr = at(tv, sv.right), al = at(tv, aud), ar = tv.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio" && c.attach_to === sv.right);
  check("splitting the video: its audio splits with it, the right audio follows the right picture", ar && near(al.start, 6) && near(al.duration, 1) && near(ar.start, 7) && near(ar.duration, 1) && near(vr.start, 7) && near(ar.in, 2), { al, ar, vr });
  valid("split of a video with detached audio", tv);
  const [tw, [, sw]] = (await run(abase, [{ op: "update_clip", id: aud, match_duration: true, end_offset: 0.5 }, { op: "split_clip", id: "vid1", at: 7 }]));
  const wl = at(tw, aud), wr = tw.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio" && c.attach_to === sw.right);
  check("splitting the video: audio with a computed length gets plain lengths on both pieces", wr && near(wl.start, 6) && near(wl.duration, 1) && near(wr.start, 7) && near(wr.duration, 0.5) && [wl, wr].every((c: any) => c.match_duration === undefined && c.end_offset === undefined), { wl, wr });
  valid("split of a video whose audio has a computed length", tw);
  const [tj, [, sj]] = (await run(abase, [{ op: "j_cut", id: "vid1", seconds: 0.5 }, { op: "split_clip", id: "vid1", at: 7 }]));
  const aj = tj.tracks.flatMap((tr: any) => tr.clips).filter((c: any) => c.type === "audio").sort((x: any, y: any) => x.start - y.start);
  check("splitting a video with J-cut audio: the audio is split at the same time", aj.length === 2 && near(aj[0].start, 5.5) && near(aj[0].duration, 1.5) && near(aj[1].start, 7) && near(aj[1].duration, 1) && aj[1].attach_to === sj.right, aj);
  valid("split of a J-cut video", tj);
  // ops that place an attached clip set its offset: it lands where asked and stays attached
  console.log("ops that place an attached clip move it by offset");
  const refused = async (name: string, t: any, ops: any[], code: string) => {
    const before = JSON.stringify(t);
    try { (await run(t, ops)); check(name, false, "no error"); }
    catch (e: any) { check(name, e.code === code && !!e.hint && JSON.stringify(t) === before, { code: e.code, message: e.message, hint: e.hint }); }
  };
  // a magnetic track is ordered: after/before name a clip of that track, never one of another track (it used to land first, or before the last clip)
  const stories = (await run((await base()), [{ op: "add_track", id: "m2", kind: "video", magnetic: true }, { op: "add_clip", track: "m2", asset: "i", id: "n1", duration: 1 }, { op: "add_clip", track: "m2", asset: "i", id: "n2", duration: 1 }]))[0];
  (await refused("add_clip after= a clip of another track is refused", stories, [{ op: "add_clip", track: "m2", asset: "i", after: "img1" }], "bad_value"));
  (await refused("add_clip before= a clip of another track is refused", stories, [{ op: "add_clip", track: "m2", asset: "i", before: "img1" }], "bad_value"));
  (await refused("move_clip to a magnetic track after= a clip of another track is refused", stories, [{ op: "move_clip", id: "img2", track: "m2", after: "img1" }], "bad_value"));
  const [m1, [r1]] = (await run((await base()), [{ op: "move_clip", id: "ovl", at: 1 }]));
  check("move_clip at on an attached clip: it lands at the asked time, stays attached, offset updated, result reports the start", near(at(m1, "ovl").start, 1) && at(m1, "ovl").attach_to === "img1" && near(at(m1, "ovl").offset, 1) && near(r1.start, 1), [at(m1, "ovl"), r1]);
  valid("move_clip at on an attached clip", m1);
  const [m2, [r2]] = (await run(m1, [{ op: "move_clip", id: "ovl", shift: 0.5 }]));
  check("move_clip shift on an attached clip: moves by the amount, offset updated", near(at(m2, "ovl").start, 1.5) && near(at(m2, "ovl").offset, 1.5) && near(r2.start, 1.5), [at(m2, "ovl"), r2]);
  const [m3] = (await run(m2, [{ op: "move_clip", id: "img1", index: 1 }]));
  check("  and a later move of the target carries it", near(at(m3, "img1").start, 2) && near(at(m3, "ovl").start, 3.5), [at(m3, "img1"), at(m3, "ovl")]);
  valid("move_clip then target move", m3);
  const [m4] = (await run((await base()), [{ op: "move_clip", id: "ovl", shift: -5 }]));
  check("move_clip shift before 0 stops at 0, still attached", near(at(m4, "ovl").start, 0) && near(at(m4, "ovl").offset, 0) && at(m4, "ovl").attach_to === "img1", at(m4, "ovl"));
  const [m5, [r5]] = (await run((await base()), [{ op: "add_track", id: "ty", kind: "video" }, { op: "move_clip", id: "ovl", track: "ty", at: 2 }]));
  check("move_clip of an attached clip to another non-magnetic track: lands there, stays attached, offset updated", m5.tracks.find((x: any) => x.id === "ty")!.clips.some((c: any) => c.id === "ovl") && near(at(m5, "ovl").start, 2) && near(at(m5, "ovl").offset, 2) && at(m5, "ovl").attach_to === "img1" && r5.track === "ty", [at(m5, "ovl"), r5]);
  const [m6] = (await run(m5, [{ op: "move_clip", id: "img1", index: 1 }]));
  check("  and a later move of the target carries it", near(at(m6, "ovl").start, 4), at(m6, "ovl"));
  valid("move_clip to another track", m6);
  const [m7] = (await run((await base()), [{ op: "add_track", id: "ty", kind: "video" }, { op: "move_clip", id: "ovl", track: "ty" }]));
  check("move_clip to another track without a time keeps the place", near(at(m7, "ovl").start, 0.5) && near(at(m7, "ovl").offset, 0.5), at(m7, "ovl"));
  // magnetic destinations refuse an attached clip
  (await refused("move_clip of an attached clip into a magnetic track is refused, batch atomic", (await base()), [{ op: "update_clip", id: "ovl", name: "x" }, { op: "move_clip", id: "ovl", track: "main", index: 1 }], "attached_magnetic"));
  (await refused("duplicate_clip of an attached clip into a magnetic track is refused, batch atomic", (await base()), [{ op: "update_clip", id: "ovl", name: "x" }, { op: "duplicate_clip", id: "ovl", track: "main" }], "attached_magnetic"));
  const hand = (await base());
  at(hand, "img2").attach_to = "img1";
  (await refused("move_clip within a magnetic track of an attached clip (hand-edited) is refused", hand, [{ op: "move_clip", id: "img2", index: 0 }], "attached_magnetic"));
  (await refused("add_clip with attach_to onto a magnetic track is refused", (await base()), [{ op: "add_clip", track: "main", asset: "i", id: "bad", attach_to: "img1", offset: 1, duration: 1 }], "attached_magnetic"));
  (await refused("update_clip attach_to on a clip of a magnetic track is refused", (await base()), [{ op: "update_clip", id: "img2", attach_to: "img1", offset: 1 }], "attached_magnetic"));
  (await refused("update_track magnetic=true on a track holding an attached clip is refused", (await base()), [{ op: "update_track", id: "overlay", set: { magnetic: true } }], "attached_magnetic"));
  const [m8] = (await run((await base()), [{ op: "update_clip", id: "ovl", attach_to: null }, { op: "move_clip", id: "ovl", track: "main", index: 1 }]));
  check("  after attach_to=null the clip can join the magnetic track", at(m8, "ovl").attach_to === undefined && m8.tracks.find((x: any) => x.id === "main")!.clips.map((c: any) => c.id).join() === "img1,ovl,img2", m8.tracks.find((x: any) => x.id === "main")!.clips.map((c: any) => c.id));
  valid("detached then moved", m8);
  const [m9] = (await run((await base()), [{ op: "move_clip", id: "img2", index: 0 }]));
  check("move_clip within a magnetic track of a plain clip is unchanged", m9.tracks.find((x: any) => x.id === "main")!.clips.map((c: any) => c.id).join() === "img2,img1", m9.tracks.find((x: any) => x.id === "main")!.clips.map((c: any) => c.id));
  // trim_start
  const [n1, [q1]] = (await run((await base()), [{ op: "trim_clip", id: "ovl", trim_start: 0.5 }]));
  check("trim_clip trim_start on an attached clip: start moves by d, in-point by d, the end stays, still attached", near(at(n1, "ovl").start, 1) && near(at(n1, "ovl").in, 1.5) && near(at(n1, "ovl").duration, 1.5) && near(at(n1, "ovl").start + at(n1, "ovl").duration, 2.5) && near(at(n1, "ovl").offset, 1) && at(n1, "ovl").attach_to === "img1" && near(q1.start, 1), [at(n1, "ovl"), q1]);
  valid("trim_start on an attached clip", n1);
  const [n2] = (await run((await base()), [{ op: "update_clip", id: "ovl", speed: 2 }, { op: "trim_clip", id: "ovl", trim_start: 0.5 }]));
  check("  with speed 2 the in-point moves by d*speed", near(at(n2, "ovl").in, 2) && near(at(n2, "ovl").start, 1) && near(at(n2, "ovl").start + at(n2, "ovl").duration, 1.5), at(n2, "ovl"));
  // update_clip start
  const [u1, [s1]] = (await run((await base()), [{ op: "update_clip", id: "ovl", start: 1.5 }]));
  check("update_clip start on an attached clip moves it: offset updated, still attached", near(at(u1, "ovl").start, 1.5) && near(at(u1, "ovl").offset, 1.5) && at(u1, "ovl").attach_to === "img1" && near(s1.start, 1.5), [at(u1, "ovl"), s1]);
  valid("update_clip start on an attached clip", u1);
  (await refused("update_clip start with offset on an attached clip is refused", (await base()), [{ op: "update_clip", id: "ovl", set: { start: 1, offset: 1 } }], "bad_value"));
  const [u2] = (await run((await base()), [{ op: "update_clip", id: "ovl", set: { start: 5, attach_to: "img2" } }]));
  check("update_clip start with a new attach_to computes the offset against the new target", near(at(u2, "ovl").start, 5) && near(at(u2, "ovl").offset, 1) && at(u2, "ovl").attach_to === "img2", at(u2, "ovl"));
  valid("update_clip start with a new attach_to", u2);
  const [u3] = (await run((await base()), [{ op: "update_clip", id: "ovl", set: { start: 3, attach_to: null } }]));
  check("update_clip start with attach_to null places the plain clip", at(u3, "ovl").attach_to === undefined && near(at(u3, "ovl").start, 3), at(u3, "ovl"));
  // add_transition
  const tbase = (await run((await base()), [{ op: "add_clip", track: "overlay", asset: "i", id: "ov0", at: 0, duration: 2 }]))[0];
  const [x1, [y1]] = (await run(tbase, [{ op: "add_transition", to: "ovl", type: "crossfade", duration: 0.5 }]));
  check("add_transition on an attached clip: start = previous end - duration, offset updated, still attached", near(at(x1, "ovl").start, 1.5) && near(at(x1, "ovl").offset, 1.5) && at(x1, "ovl").attach_to === "img1" && near(y1.start, 1.5), [at(x1, "ovl"), y1]);
  valid("add_transition on an attached clip", x1);
  const [x2] = (await run(tbase, [{ op: "update_clip", id: "ovl", match_duration: true }, { op: "add_transition", to: "ovl", type: "crossfade", duration: 0.5 }]));
  check("  a computed length is kept: it still ends at the target's end", near(at(x2, "ovl").start, 1.5) && near(at(x2, "ovl").start + at(x2, "ovl").duration, 4) && at(x2, "ovl").match_duration === true, at(x2, "ovl"));
  // computed length
  const [c1] = (await run((await base()), [{ op: "update_clip", id: "ovl", match_duration: true }, { op: "move_clip", id: "ovl", at: 1 }]));
  check("move_clip of an attached clip with a computed length: it keeps the rule and ends at the target's end", near(at(c1, "ovl").start, 1) && near(at(c1, "ovl").duration, 3) && at(c1, "ovl").match_duration === true && at(c1, "ovl").attach_to === "img1", at(c1, "ovl"));
  valid("move_clip with a computed length", c1);
  const [c2] = (await run((await base()), [{ op: "update_clip", id: "ovl", match_duration: true }, { op: "update_clip", id: "ovl", start: 1 }]));
  check("update_clip start of an attached clip with a computed length: same", near(at(c2, "ovl").start, 1) && near(at(c2, "ovl").duration, 3) && at(c2, "ovl").match_duration === true, at(c2, "ovl"));
  // ripple with a clamped target: an attached clip outside the set keeps its place
  const lbase = (await run((await base()), [
    { op: "add_track", id: "x", kind: "video" },
    { op: "add_clip", track: "x", asset: "i", id: "xc", at: 1, duration: 4 },
    { op: "add_clip", track: "x", asset: "i", id: "xt", at: 2, duration: 1 },
    { op: "add_clip", track: "x", asset: "i", id: "xb", attach_to: "xt", offset: -1.5, duration: 0.5 },
  ]))[0];
  check("ripple setup: xb sits before its target", near(at(lbase, "xb").start, 0.5) && near(at(lbase, "xt").start, 2), [at(lbase, "xb"), at(lbase, "xt")]);
  const [lr] = (await run(lbase, [{ op: "remove_clip", id: "xc", ripple: true }]));
  check("remove_clip ripple when the target's shift stops at 0: the attached clip outside the set keeps its place", near(at(lr, "xt").start, 0) && near(at(lr, "xb").start, 0.5) && at(lr, "xb").attach_to === "xt", [at(lr, "xt"), at(lr, "xb")]);
  valid("remove_clip ripple with a clamped target", lr);
  // remove_silence on an attached clip (real media with a silent stretch)
  const S = join(tmp, "proj-attached");
  api.create(S, { preset: "720p" });
  ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6,volume=enable='between(t,2,3.5)':volume=0", "-shortest", "-pix_fmt", "yuv420p", join(m, "gap.mp4"));
  await applyLatest(S, [
    { op: "add_clip", track: "main", src: join(m, "p.png"), id: "bg", duration: 8 },
    { op: "add_clip", track: "overlay", src: join(m, "gap.mp4"), id: "talk", attach_to: "bg", offset: 1, match_duration: true, end_offset: 1 },
  ]);
  await applyLatest(S, [{ op: "update_clip", id: "talk", set: { fade_in: 0.2, fade_out: 0.3, enter: "fade", exit: "fade", effects: [{ type: "bw" }, { type: "grain", start: 4, duration: 1 }] } }]);
  const rs = (await applyLatest(S, [{ op: "remove_silence", id: "talk" }])).results[0];
  const si = (await api.info(S, "json"));
  const segs = si.timeline.tracks.flatMap((tr: any) => tr.clips).filter((c: any) => rs.segments.includes(c.id));
  check("remove_silence on an attached clip: one segment per speech part", segs.length === 2, { rs, segs });
  check("  the segments stay attached, each at its own place, with plain durations", segs.length === 2 && segs.every((c: any) => c.attach_to === "bg" && c.match_duration === undefined && c.end_offset === undefined) && near(segs[0].start, 1) && near(segs[1].start, 1 + segs[0].duration) && near(segs[1].offset, 1 + segs[0].duration), segs);
  check("  and the project validates", si.errors === 0, si.issues);
  const [g0, g1] = segs;
  check("remove_silence: the fade-in and enter stay on the first segment, the fade-out and exit on the last", g0?.fade_in === 0.2 && g0.enter === "fade" && g0.fade_out === undefined && g0.exit === undefined
    && g1?.fade_out === 0.3 && g1.exit === "fade" && g1.fade_in === undefined && g1.enter === undefined, [g0, g1]);
  const gr = (c: any) => c?.effects?.find((f: any) => f.type === "grain");
  check("remove_silence: a whole-clip effect stays on every segment and a timed effect follows its content", segs.every((c: any) => c.effects?.some((f: any) => f.type === "bw" && f.start === undefined)) && near(gr(g1)?.start, 4 - g1.in) && near(gr(g1)?.duration, 1), segs.map((c: any) => [c.in, c.effects]));

  // remove_silence cuts the detached audio into the same segments
  const S2 = join(tmp, "proj-detached");
  api.create(S2, { preset: "720p" });
  await applyLatest(S2, [{ op: "add_clip", track: "overlay", src: join(m, "gap.mp4"), id: "tk", at: 1, in: 0.5, duration: 5.5 }, { op: "j_cut", id: "tk", seconds: 0.3 }]);
  const rs2 = (await applyLatest(S2, [{ op: "remove_silence", id: "tk" }])).results[0];
  const si2 = (await api.info(S2, "json"));
  const all2 = si2.timeline.tracks.flatMap((tr: any) => tr.clips), segs2 = rs2.segments.map((id: string) => all2.find((c: any) => c.id === id));
  const aud2 = all2.filter((c: any) => c.type === "audio");
  const [ps0, ps1] = segs2.map((sg: any) => aud2.find((a: any) => a.attach_to === sg.id));
  check("remove_silence with detached audio: one audio piece per picture segment, attached to it", segs2.length === 2 && aud2.length === 2 && !!ps0 && !!ps1, { segs2, aud2 });
  check("  a piece starts where its segment's sound starts; the J-cut lead stays on the first", near(ps1?.offset, 0) && near(ps1?.in, segs2[1]?.in) && near(ps1?.duration, segs2[1]?.duration) && near(ps0?.offset, -0.3) && near(ps0?.in, segs2[0]?.in - 0.3) && near(ps0?.duration, segs2[0]?.duration + 0.3), { segs2, aud2 });
  check("  and the project validates", si2.errors === 0, si2.issues);
  // the J/L lead keeps its length when the silence sits at the head or the tail (gap.mp4 is silent from 2 to 3.5 s)
  const S3 = join(tmp, "proj-jl");
  api.create(S3, { preset: "720p" });
  await applyLatest(S3, [{ op: "add_clip", track: "overlay", src: join(m, "gap.mp4"), id: "hj", at: 1, in: 2.2, duration: 3.8 }, { op: "j_cut", id: "hj", seconds: 0.3 },
    { op: "add_clip", track: "main", src: join(m, "gap.mp4"), id: "tl", at: 0, in: 0, duration: 2.3 }, { op: "l_cut", id: "tl", seconds: 0.3 }]);
  const rs3 = (await applyLatest(S3, [{ op: "remove_silence", id: "hj" }, { op: "remove_silence", id: "tl" }])).results;
  const all3 = (await api.info(S3, "json")).timeline.tracks.flatMap((tr: any) => tr.clips);
  const by3 = (id: string) => all3.find((c: any) => c.id === id), on3 = (id: string) => all3.filter((c: any) => c.type === "audio" && c.attach_to === id).sort((x: any, y: any) => x.offset - y.offset);
  const [hs] = rs3[0].segments.map(by3), hp = on3(hs?.id);
  check("remove_silence with head silence and a J-cut: the lead stays 0.3 s of the sound before the picture, and the segment's sound starts with it",
    hp.length === 2 && near(hp[0].offset, -0.3) && near(hp[0].duration, 0.3) && near(hp[0].in, 1.9) && near(hp[1].offset, 0) && near(hp[1].in, hs.in) && near(hp[1].duration, hs.duration)
    && near(hp[0].start, hs.start - 0.3) && near(hp[1].start, hs.start), { hs, hp });
  const ls = rs3[1].segments.map(by3).at(-1), lp = on3(ls?.id);
  check("remove_silence with tail silence and an L-cut: the lead stays 0.3 s of the sound after the picture",
    lp.length === 2 && near(lp[0].offset, 0) && near(lp[0].duration, ls.duration) && near(lp[1].offset, ls.duration) && near(lp[1].duration, 0.3) && near(lp[1].in, 2.3)
    && near(lp[1].start, ls.start + ls.duration), { ls, lp });
  { // the detached audio starts after segment 0 ends: its first piece attaches to a later segment and is named after it
    const S4 = join(tmp, "proj-late-audio");
    api.create(S4, { preset: "720p" });
    await applyLatest(S4, [{ op: "add_clip", track: "overlay", src: join(m, "gap.mp4"), id: "la", at: 0, in: 0, duration: 6 }, { op: "detach_audio", id: "la" }]);
    const au4 = (await api.info(S4, "json")).timeline.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio");
    await applyLatest(S4, [{ op: "update_clip", id: au4.id, set: { offset: 2.6 } }]);
    const r4 = (await applyLatest(S4, [{ op: "remove_silence", id: "la" }])).results[0];
    const all4 = (await api.info(S4, "json")).timeline.tracks.flatMap((tr: any) => tr.clips), pc = all4.filter((c: any) => c.type === "audio");
    check("remove_silence: an audio piece is named after the segment it attaches to, also when the first segment has none", r4.segments.length === 2 && pc.length > 0 && pc.every((c: any) => c.name === `audio of ${c.attach_to}`) && pc.some((c: any) => c.attach_to === r4.segments[1]) && !pc.some((c: any) => c.attach_to === r4.segments[0]), { r4, pc });
  }
  { // a stretch of a file with no audio is silence, never sound: the sound ends before the picture, starts after it, or has a hole in its timestamps
    const AN = await import("../src/analyze.ts");
    /** a picture of `seconds` with a 440 Hz tone over `bursts` (seconds of the sound's own stream), `audio` long, which starts `delay` s into the file */
    const talk = (name: string, seconds: number, audio: number, bursts: [number, number][], o: { delay?: number; af?: string; noise?: number } = {}) => {
      const out = join(m, name), tone = `0.3*sin(2*PI*440*t)*(${bursts.map(([a, z]) => `between(t,${a},${z})`).join("+")})${o.noise ? `+${o.noise}*(2*random(0)-1)` : ""}`;
      ff("-f", "lavfi", "-i", `color=c=blue:size=160x90:rate=30:duration=${seconds}`, "-itsoffset", String(o.delay ?? 0), "-f", "lavfi", "-i", `aevalsrc='${tone}':s=48000:d=${audio}`,
        ...(o.af ? ["-af", o.af] : []), "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
      return out;
    };
    const about = (got: number[][], want: number[][]) => got.length === want.length && got.every((g, i) => near(g[0], want[i][0], 0.03) && near(g[1], want[i][1], 0.03));
    const hears = async (name: string, file: string, silences: number[][], speech: number[][]) => {
      const r = await api.analyze.silence(file);
      check(name, about(r.silences, silences) && about(r.speech, speech), r);
    };
    const short = talk("short-sound.mov", 6, 4, [[0, 1], [2, 4]]);
    await hears("silence: where the sound ends before the picture, the rest of the file is silence", short, [[1, 2], [4, 6]], [[0, 1], [2, 4]]);
    await hears("  a silent end of the sound and the picture without sound after it are one silence", talk("quiet-end.mov", 6, 4, [[0, 1], [2, 3]]), [[1, 2], [3, 6]], [[0, 1], [2, 3]]);
    const late = talk("late-sound.mov", 6, 4, [[0, 1], [2, 4]], { delay: 2 });
    await hears("silence: a sound that starts after the picture leaves silence before it", late, [[0, 2], [3, 4]], [[2, 3], [4, 6]]);
    await hears("silence: a hole in the sound's timestamps is silence", talk("holed-sound.mkv", 6, 4, [[0, 4]], { af: "asetpts=PTS+gte(T\\,2)*2/TB" }), [[2, 4]], [[0, 2], [4, 6]]);
    await hears("silence: a file with sound to its end has none added", talk("full-sound.mov", 6, 6, [[0, 1], [2, 6]]), [[1, 2]], [[0, 1], [2, 6]]);
    const sound = join(m, "sound-only.wav");
    ff("-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,0,1)+between(t,2,3))':s=48000:d=4", sound);
    await hears("silence: an audio-only file is measured as before", sound, [[1, 2], [3, 4]], [[0, 1], [2, 3]]);

    // every other reader of a file's sound places it on the same clock: the waveform, the beats and audio_check of a file
    const holed = join(m, "holed-sound.mkv");
    /** the stretches the drawn waveform shows sound in, seconds */
    const drawn = async (file: string) => { const x = await AN.peaks(file, 50), out: number[][] = []; x.forEach((v, i) => { if (v <= 20) return; const l = out.at(-1); if (l && i / 50 - l[1] < 0.1) l[1] = (i + 1) / 50; else out.push([i / 50, (i + 1) / 50]); }); return out; };
    for (const [name, file, want] of [["a sound that starts late", late, [[2, 3], [4, 6]]], ["a hole", holed, [[0, 2], [4, 6]]], ["a sound that ends early", short, [[0, 1], [2, 4]]]] as const) {
      const got = await drawn(file);
      check(`waveform: ${name} is drawn where it is heard`, about(got, want as unknown as number[][]), got);
    }
    /** a click every 0.5 s of the sound's own stream, 8 s of it, in a 10 s picture */
    const clicks = (name: string, o: { delay?: number; af?: string } = {}) => {
      const out = join(m, name);
      ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:duration=10", "-itsoffset", String(o.delay ?? 0), "-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,0.5),0.04),0.6*sin(2*PI*1000*t),0)':s=48000:d=8",
        ...(o.af ? ["-af", o.af] : []), "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
      return out;
    };
    const lateBeats = (await AN.beats(clicks("late-clicks.mov", { delay: 2 }))).beats, holedBeats = (await AN.beats(clicks("holed-clicks.mkv", { af: "asetpts=PTS+gte(T\\,4)*2/TB" }))).beats;
    check("beats: a sound that starts 2 s late has its beats from 2 s on", near(lateBeats[0], 2, 0.05) && near(lateBeats.at(-1), 9.5, 0.05), lateBeats);
    check("beats: after a hole the beats are where the clicks are heard", near(holedBeats.at(-1), 9.5, 0.05) && [6, 6.5, 7].every((t) => holedBeats.some((b: number) => near(b, t, 0.05))), holedBeats);
    for (const [name, file, want] of [["a sound that starts late", late, [[0, 2], [3, 4]]], ["a hole", holed, [[2, 4]]]] as const) {
      const got = ((await api.audioCheck(undefined, { source: file, out: join(tmp, "clock-check.png"), minSilence: 0.5 })) as any).findings.filter((f: any) => f.type === "silence").map((f: any) => [f.start, f.end]);
      check(`audio_check of a file: ${name} leaves silence where the render has it`, about(got, want as unknown as number[][]), got);
    }

    // MPEG transport and program streams: ffmpeg counts their times from the first stream a command uses, so a read of the sound alone lost a late start
    for (const [name, ext, codecs] of [["a transport stream", "ts", ["-c:v", "libx264", "-c:a", "aac"]], ["a program stream", "mpg", ["-c:v", "mpeg2video", "-c:a", "mp2"]]] as const) {
      const src = join(m, "late-sound." + ext);
      ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:duration=6", "-itsoffset", "2", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*between(t,1,2)':s=48000:d=4", "-pix_fmt", "yuv420p", ...codecs, src);
      const T = join(tmp, "proj-clock-" + ext), out = join(tmp, "clock-" + ext + ".wav");
      api.create(T, { preset: "720p" });
      // a second clip from 1 s into the file: the mix reads it sought, or trimmed
      await applyLatest(T, [{ op: "add_clip", track: "main", src, id: "a" }, { op: "add_clip", track: "main", src, id: "b", in: 1 }]);
      await api.render(T, { out });
      const mixed = (await api.analyze.silence(out)).speech, read = (await api.analyze.silence(src)).speech, shown = await drawn(src);
      const first = (await api.info(T, "json")).timeline.tracks.flatMap((tr: any) => tr.clips)[0].duration; // where the second clip starts: the picture's length
      check(`${name} whose sound starts 2 s late: the render, silence and the waveform have it where a player does`, about(mixed, [[3, 4], [first + 2, first + 3]]) && about(read, [[3, 4]]) && about(shown, [[3, 4]]), { mixed, read, shown });
      const level = await (await import("../src/audio.ts")).noiseFloor(src, 3, 1);
      check(`  and the level measured over a stretch of ${name} is that stretch's`, level !== null && level > -20, level);
    }

    // remove_fillers' level: the missing sound is not the pause that says the deeper level works. Room noise above it leaves the shallower one to find the pauses
    const noisy = await AN.fillerRuns(talk("noisy-short.mov", 6, 4, [[0.5, 1.5], [2.5, 4]], { noise: 0.008 }));
    check("fillerRuns: in room noise, a file whose sound ends early keeps its pauses", about(noisy.speech, [[0.5, 1.5], [2.5, 4]]), noisy);

    const R = join(tmp, "proj-no-sound");
    api.create(R, { preset: "720p" });
    await applyLatest(R, [{ op: "add_clip", track: "main", src: short, id: "s" }, { op: "add_clip", track: "overlay", src: late, id: "l", at: 0 }]);
    const [rs, rl] = (await applyLatest(R, [{ op: "remove_silence", id: "s" }, { op: "remove_silence", id: "l" }])).results;
    const all = (await api.info(R, "json")).timeline.tracks.flatMap((tr: any) => tr.clips), played = (ids: string[]) => ids.map((id) => all.find((c: any) => c.id === id)).map((c: any) => [c.in ?? 0, (c.in ?? 0) + c.duration]);
    check("remove_silence cuts the end with no sound, as a pause at the end", about(played(rs.segments), [[0, 1.1], [1.9, 4.1]]), played(rs.segments));
    check("  and the start with no sound", about(played(rl.segments), [[1.9, 3.1], [3.9, 6]]), played(rl.segments));
    await applyLatest(R, [{ op: "add_clip", track: "overlay", src: short, id: "tail", at: 10, in: 4.5, duration: 1.5 }]);
    const nothing = await applyLatest(R, [{ op: "remove_silence", id: "tail" }]).then(() => "no error", (e: any) => e.code);
    check("  a clip that plays only picture without sound has no speech", nothing === "no_speech", nothing);
  }

  const rv = (await (async () => {
    const t = newTimeline(640, 360, 30);
    t.assets.v = { path: "/none.mp4", kind: "video", duration: 20, has_audio: true, ...VF };
    const [t1] = (await applyOps(null as any, t, [{ op: "add_clip", track: "overlay", asset: "v", id: "pv", at: 0, duration: 3 }, { op: "detach_audio", id: "pv" }]));
    t1.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.type === "audio").reverse = true;
    try { (await applyOps(null as any, t1, [{ op: "remove_silence", id: "pv" }])); return "no error"; } catch (e: any) { return e.code; }
  })());
  check("remove_silence refuses a picture whose detached audio plays reversed", rv === "reversed_audio", rv);

  { // remove_range: a stretch of timeline time out of a clip (the page's text-based cut); the same segment cut as remove_silence
    const rr = () => {
      const t = newTimeline(640, 360, 30);
      t.assets.v = { path: "/none.mp4", kind: "video", duration: 20, has_audio: true, ...VF };
      t.assets.i = { path: "/none.png", kind: "image" };
      return t;
    };
    const clipsOf = (t: any) => t.tracks.flatMap((tr: any) => tr.clips);
    const [m1, r1] = await applyOps(null as any, rr(), [{ op: "add_clip", track: "main", asset: "v", id: "sp", in: 0.5, speed: 2, duration: 2 }, { op: "add_clip", track: "main", asset: "i", id: "nx", duration: 1 },
      { op: "remove_range", id: "sp", start: 0.5, end: 1 }]);
    const [a1, b1] = r1[2].segments.map((id: string) => clipsOf(m1).find((c: any) => c.id === id)), nx = clipsOf(m1).find((c: any) => c.id === "nx");
    check("remove_range at speed 2 on the magnetic track: the source before and after the stretch, back to back, and the next clip moves up",
      a1?.id === "sp" && near(a1.in, 0.5) && near(a1.duration, 0.5) && near(b1?.in, 2.5) && near(b1?.duration, 1) && near(b1?.start, 0.5) && near(nx.start, 1.5) && near(r1[2].removed_seconds, 0.5), { a1, b1, nx });
    const [m2, r2] = await applyOps(null as any, rr(), [{ op: "add_clip", track: "overlay", asset: "v", id: "dv", at: 1, duration: 4 }, { op: "detach_audio", id: "dv" }, { op: "remove_range", id: "dv", start: 2, end: 3 }]);
    const pieces = clipsOf(m2).filter((c: any) => c.type === "audio");
    check("remove_range with detached audio: one audio piece per picture segment, attached to it, with its source",
      r2[2].segments.length === 2 && pieces.length === 2 && r2[2].segments.every((id: string, k: number) => pieces[k].attach_to === id && near(pieces[k].in, clipsOf(m2).find((c: any) => c.id === id).in)), { r2: r2[2], pieces });
    const [m3, r3] = await applyOps(null as any, rr(), [{ op: "add_clip", track: "main", asset: "v", id: "hd", duration: 3 }, { op: "remove_range", id: "hd", start: 0, end: 1 }]);
    check("remove_range at the clip's head leaves one segment that starts later in the source", r3[1].segments.length === 1 && near(clipsOf(m3)[0].in, 1) && near(clipsOf(m3)[0].duration, 2), clipsOf(m3));
    const [m4, r4] = await applyOps(null as any, rr(), [{ op: "add_clip", track: "main", asset: "v", id: "kf", duration: 3, keyframes: { opacity: [[0, 0], [3, 1]], focus_x: [[0, 0.2], [3, 0.8]] } },
      { op: "remove_range", id: "kf", start: 1, end: 2 }]);
    const [k1, k2] = r4[1].segments.map((id: string) => clipsOf(m4).find((c: any) => c.id === id));
    check("remove_range keeps the keyframes on their content: the first piece as it was, the second shifted by the source it skips",
      JSON.stringify(k1?.keyframes) === JSON.stringify({ opacity: [[0, 0], [3, 1]], focus_x: [[0, 0.2], [3, 0.8]] }) && JSON.stringify(k2?.keyframes) === JSON.stringify({ opacity: [[-2, 0], [1, 1]], focus_x: [[-2, 0.2], [1, 0.8]] }), [k1?.keyframes, k2?.keyframes]);
    const rrCode = async (ops: any[]) => { try { await applyOps(null as any, rr(), ops); return "no error"; } catch (e: any) { return e.code; } };
    const base = { op: "add_clip", track: "main", asset: "v", id: "c", duration: 3 };
    const codes = [await rrCode([base, { op: "remove_range", id: "c", start: 0, end: 3 }]), await rrCode([base, { op: "remove_range", id: "c", start: 2, end: 4 }]), await rrCode([base, { op: "remove_range", id: "c", start: 2, end: 1 }]),
      await rrCode([{ ...base, reverse: true }, { op: "remove_range", id: "c", start: 1, end: 2 }]), await rrCode([{ op: "add_clip", track: "main", asset: "i", id: "c", duration: 3 }, { op: "remove_range", id: "c", start: 1, end: 2 }])];
    check("remove_range refuses the whole clip, a stretch outside it or backwards (bad_value), a reversed clip (unsupported), a picture (bad_type)",
      JSON.stringify(codes) === JSON.stringify(["bad_value", "bad_value", "bad_value", "unsupported", "bad_type"]), codes);
  }
}

console.log("restore_range: a cut stretch comes back without undo");
{
  const t = () => {
    const x = newTimeline(640, 360, 30);
    x.assets.v = { path: "/none.mp4", kind: "video", duration: 20, has_audio: true, ...VF };
    return x;
  };
  const clipsOf = (x: any) => x.tracks.flatMap((tr: any) => tr.clips);
  const at = (x: any, id: string) => clipsOf(x).find((c: any) => c.id === id);
  /** equal as timelines: the same fields, numbers to the microsecond rounding of two cuts */
  const same = (a: any, b: any): boolean => typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-5
    : !a || !b || typeof a !== "object" || typeof b !== "object" ? a === b
    : [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => same(a[k], b[k]));
  const run = async (x: any, ops: any[]) => (await applyOps(null as any, x, ops));
  const code = async (x: any, ops: any[]) => { try { await run(x, ops); return "no error"; } catch (e: any) { return e.code; } };
  const back = async (name: string, build: any[], cut: any[], restore: any[]) => {
    const [before] = await run(t(), build);
    const [after] = await run(structuredClone(before), [...cut, ...restore]);
    check(`cut, then restore_range: ${name} is as before the cut`, same(before.tracks, after.tracks), { before: before.tracks, after: after.tracks });
  };
  const main = { op: "add_clip", track: "main", asset: "v", id: "v", in: 1, duration: 6, fade_in: 0.2, fade_out: 0.3, keyframes: { opacity: [[0, 0.5], [6, 1]] } };
  const next = { op: "add_clip", track: "main", asset: "v", id: "nx", in: 12, duration: 1 };
  const cut = { op: "remove_range", id: "v", start: 2, end: 3 }, restore = { op: "restore_range", id: "v" };
  await back("a magnetic clip with fades, keyframes, an effect, detached audio, an attached title and a clip after it",
    [main, { op: "add_effect", id: "v", type: "glitch", start: 3, duration: 0.5 }, { op: "detach_audio", id: "v" }, { op: "add_clip", track: "text", text: "hi", id: "ti", attach_to: "v", offset: 4, duration: 1 }, next], [cut], [restore]);
  await back("a clip at speed 2", [{ ...main, speed: 2, keyframes: undefined, duration: 6 }, next], [cut], [restore]);
  await back("an overlay clip, with the piece after it moved back into place", [{ ...main, track: "overlay", at: 2 }], [{ ...cut, start: 4, end: 5 }], [restore]);
  await back("a clip on an audio track", [{ ...main, track: "voice", at: 0, keyframes: undefined }], [cut], [restore]);
  await back("two cuts restored one at a time, last first", [main, next], [{ ...cut, start: 1, end: 2 }, { op: "remove_range", id: "vid1", start: 2, end: 3 }], [{ ...restore, id: "vid1" }, restore]);
  await back("two cuts restored first one first", [main, next], [{ ...cut, start: 1, end: 2 }, { op: "remove_range", id: "vid1", start: 2, end: 3 }], [restore, restore]);

  const [c1] = await run(t(), [main, next, cut]);
  const [c2, r2] = await run(structuredClone(c1), [{ op: "add_clip", track: "text", text: "late", id: "late", attach_to: "vid1", offset: 0.5, duration: 1 }, restore]);
  check("a title pinned to the later piece after the cut stays over the same content", at(c2, "late").attach_to === "v" && near(at(c2, "late").start, 3.5) && r2[1].merged === true && near(r2[1].restored_seconds, 1), at(c2, "late"));
  const [c3, r3] = await run(structuredClone(c1), [{ op: "update_clip", id: "vid1", set: { volume: 0.5 } }, restore]);
  check("a later edit of the piece after the cut is kept: it stays a clip of its own behind the restored stretch",
    r3[1].merged === false && near(at(c3, "v").duration, 3) && near(at(c3, "vid1").start, 3) && at(c3, "vid1").volume === 0.5 && near(at(c3, "vid1").in, 4) && near(at(c3, "nx").start, 6), [at(c3, "v"), at(c3, "vid1")]);
  const [c4] = await run(structuredClone(c1), [{ op: "update_clip", id: "v", set: { volume: 0.5 } }, { op: "update_clip", id: "vid1", set: { volume: 0.5 } }, restore]);
  check("the same edit on both pieces merges and is kept", clipsOf(c4).length === 2 && at(c4, "v").volume === 0.5 && near(at(c4, "v").duration, 6), clipsOf(c4));

  await back("detached audio, restored through its sound piece", [main, { op: "detach_audio", id: "v" }, next], [cut], [{ ...restore, id: "aud1" }]);
  const [c5, r5] = await run(t(), [main, { op: "detach_audio", id: "v" }, cut, { op: "update_clip", id: "vid1", set: { fit: "contain" } }, restore]);
  const sounds = clipsOf(c5).filter((c: any) => c.type === "audio");
  check("pictures a later edit keeps apart keep a sound each, attached to their own", r5[4].merged === false && sounds.length === 2 && sounds.map((c: any) => c.attach_to).join() === "v,vid1" && near(sounds[0].duration, 3) && near(sounds[1].start, 3), sounds);
  // two layers of detached sound: every one that reaches the cut comes back, or nothing changes
  const layered = async () => {
    const [x] = await run(t(), [main, { op: "detach_audio", id: "v" }, cut]);
    const track = x.tracks.find((tr: any) => tr.id === "dialogue")!;
    x.tracks.push({ ...structuredClone(track), id: "layer", clips: track.clips.map((c: any) => ({ ...c, id: c.id + "b" })) });
    return x;
  };
  const [c6] = await run(await layered(), [restore]);
  const layers = c6.tracks.filter((tr: any) => tr.id === "dialogue" || tr.id === "layer").map((tr: any) => tr.clips.map((c: any) => [c.attach_to, c.duration]));
  check("every layer of detached sound is restored", JSON.stringify(layers) === JSON.stringify([[["v", 6]], [["v", 6]]]), layers);
  const half = await layered();
  half.tracks.find((tr: any) => tr.id === "layer")!.clips.pop();
  check("a layer that reaches the cut from one side only is refused", (await code(half, [restore])) === "audio_misaligned");
  const overlay = { op: "add_clip", track: "overlay", asset: "v", id: "o", at: 0, duration: 4 };
  const codes = [
    await code(t(), [main, restore]),
    await code(t(), [main, { op: "split_clip", id: "v", at: 2 }, restore]),
    await code(structuredClone(c1), [{ op: "add_transition", to: "vid1", type: "crossfade", duration: 0.5 }, restore]),
    await code(t(), [{ ...main, reverse: true, keyframes: undefined }, restore]),
    await code(t(), [overlay, { op: "remove_range", id: "o", start: 1, end: 2 }, { op: "add_clip", track: "overlay", asset: "v", id: "z", at: 3, duration: 1 }, { ...restore, id: "o" }]),
    await code(t(), [{ op: "add_clip", track: "main", asset: "v", id: "v", duration: 6 }, { op: "detach_audio", id: "v" }, cut, { op: "slip_clip", id: "aud2", by: 0.5 }, restore]),
    await code(structuredClone(c1), [{ op: "update_track", id: "main", set: { locked: true } }, restore]),
  ];
  check("refused: no cut after the clip, a plain split, a transition into the next piece, a reversed clip, no room on a free track, detached sound that no longer meets, a locked track",
    JSON.stringify(codes) === JSON.stringify(["not_a_join", "not_a_join", "not_a_join", "not_a_join", "restore_overlap", "audio_misaligned", "locked"]), codes);
}

console.log("a cut on a free track closes up, in any order");
{
  const t = () => {
    const x = newTimeline(640, 360, 30);
    x.assets.v = { path: "/none.mp4", kind: "video", duration: 30, has_audio: true, ...VF };
    x.assets.a = { path: "/none.wav", kind: "audio", duration: 30, has_audio: true };
    return x;
  };
  const run = async (x: any, ops: any[]) => (await applyOps(null as any, x, ops))[0];
  const code = async (x: any, ops: any[]) => { try { await run(x, ops); return "no error"; } catch (e: any) { return e.code; } };
  const all = (x: any) => x.tracks.flatMap((tr: any) => tr.clips);
  const at = (x: any, id: string) => all(x).find((c: any) => c.id === id);
  /** the timeline without the ids, which say in which order the pieces were made */
  const shape = (x: any) => {
    const names = new Map(x.tracks.flatMap((tr: any) => tr.clips.map((c: any, i: number) => [c.id, `${tr.id}#${i}`])));
    return x.tracks.map((tr: any) => [tr.id, tr.clips.map((c: any) => {
      const o: any = {};
      for (const k of Object.keys(c).sort()) if (k !== "id" && k !== "name") o[k] = k === "attach_to" ? names.get(c[k]) : typeof c[k] === "number" ? Math.round(c[k] * 1e4) / 1e4 : c[k];
      return o;
    })]);
  };
  const same = (a: any, b: any) => JSON.stringify(shape(a)) === JSON.stringify(shape(b));
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  /** the stretches to cut, in media seconds of a clip that reads from 1 s */
  const stretches = [[2, 2.5], [4, 5], [6, 6.5]];
  const pieces = (x: any, id: string) => { const tr = x.tracks.find((r: any) => r.clips.some((c: any) => c.id === id)); return tr.clips.filter((c: any) => c.asset === at(x, id).asset && c.type === at(x, id).type); };
  const speedOf = (c: any) => c.speed ?? 1;
  const cutAt = (x: any, id: string, [from, to]: number[]) => {
    const c = pieces(x, id).find((p: any) => p.in < from && from < p.in + p.duration * speedOf(p))!;
    const time = (s: number) => c.start + (s - c.in) / speedOf(c);
    return run(x, [{ op: "remove_range", id: c.id, start: time(from), end: time(to) }]);
  };
  const restoreAt = (x: any, id: string, [from]: number[]) => run(x, [{ op: "restore_range", id: pieces(x, id).find((p: any) => Math.abs(p.in + p.duration * speedOf(p) - from) < 1e-4)!.id }]);

  for (const track of ["overlay", "main"]) for (const kind of ["own sound", "detached audio", "audio clip"]) for (const speed of [1, 2]) {
    const sound = kind === "audio clip";
    if (sound && track === "main") continue;
    const on = sound ? "voice" : track;
    const clip = { op: "add_clip", track: on, asset: sound ? "a" : "v", id: "c", in: 1, duration: 8 / speed, speed, ...(on !== "main" && { at: 2 }) };
    const before = await run(t(), [clip, ...(kind === "detached audio" ? [{ op: "detach_audio", id: "c" }] : [])]);
    const cuts: any[] = [], restores: any[] = [];
    for (const order of orders) { let x = structuredClone(before); for (const i of order) x = await cutAt(x, "c", stretches[i]); cuts.push(x); }
    for (const made of cuts) for (const order of orders) { let x = structuredClone(made); for (const i of order) x = await restoreAt(x, "c", stretches[i]).catch(() => x); restores.push(x); }
    const name = `${kind} on ${on}, speed ${speed}`, left = pieces(cuts[0], "c");
    check(`${name}: the pieces stay back to back and last as long as what is kept`, left.length === 4 && near(left[0].start, on === "main" ? 0 : 2)
      && left.every((p: any, i: number) => !i || near(p.start, left[i - 1].start + left[i - 1].duration, 1e-4)) && near(left.reduce((s: number, p: any) => s + p.duration, 0), 6 / speed), left);
    check(`${name}: any order of the cuts gives the same timeline`, cuts.every((x) => same(x, cuts[0])), cuts.map(shape));
    check(`${name}: cut in any order and restored in any order, the timeline is as before`, restores.every((x) => same(x, before)), { before: shape(before), after: shape(restores.find((x) => !same(x, before)) ?? before) });
  }

  // one run with what is pinned to it, beside clips that are not of it
  const talk = { op: "add_clip", track: "overlay", asset: "v", id: "v", at: 0, duration: 10 };
  const two = [talk, { op: "remove_range", id: "v", start: 3, end: 4 }];
  const built = await run(t(), [...two, { op: "detach_audio", id: "vid1" }, { op: "j_cut", id: "vid1", seconds: 0.5 },
    { op: "add_clip", track: "text", text: "pinned", id: "pin", attach_to: "vid1", offset: 1, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "v", id: "far", in: 20, at: 12, duration: 1 }, { op: "add_clip", track: "music", asset: "a", id: "bed", at: 3, duration: 4 }]);
  const cut = await run(structuredClone(built), [{ op: "remove_range", id: "v", start: 1, end: 2 }]);
  const lead = all(cut).find((c: any) => c.type === "audio" && c.attach_to === "vid1");
  check("the later piece closes up with its J-cut sound and pinned title; other clips and tracks stay",
    near(at(cut, "vid1").start, 2) && near(lead.start, 1.5) && near(lead.offset, -0.5) && near(at(cut, "pin").start, 3) && near(at(cut, "far").start, 12) && near(at(cut, "bed").start, 3), [at(cut, "vid1"), lead, at(cut, "pin")]);
  const undone = await run(structuredClone(cut), [{ op: "restore_range", id: "v" }]);
  check("  and restore_range takes them back to where they were", near(at(undone, "vid1").start, 3) && near(at(undone, "pin").start, 4) && near(at(undone, "far").start, 12), shape(undone));

  const hung = await run(t(), [{ op: "add_clip", track: "main", asset: "v", id: "m", duration: 12 }, { ...talk, at: undefined, attach_to: "m", offset: 1 }, { op: "remove_range", id: "v", start: 4, end: 5 }, { op: "remove_range", id: "v", start: 2, end: 3 }]);
  const held = hung.tracks.find((tr: any) => tr.id === "overlay")!.clips;
  check("pieces of an attached clip keep the attachment, their offsets closed up", held.length === 3 && held.every((c: any) => c.attach_to === "m") && near(held[1].offset, 2) && near(held[2].offset, 3) && near(held[2].start, 3), held);

  const split = await run(t(), [{ op: "add_clip", track: "overlay", asset: "v", id: "v", at: 0, duration: 8 }, { op: "detach_audio", id: "v" }, { op: "split_clip", id: "v", at: 4 }]);
  const soundOnly = await run(structuredClone(split), [{ op: "remove_range", id: "aud1", start: 1, end: 2 }]);
  const sounds = all(soundOnly).filter((c: any) => c.type === "audio");
  check("a cut of one picture's sound alone leaves the next picture's sound with its picture", sounds.length === 3 && near(sounds[1].start, 1) && near(sounds[2].start, 4) && near(at(soundOnly, "vid1").start, 4), sounds);
  const soundBack = await run(structuredClone(soundOnly), [{ op: "restore_range", id: "aud1" }]);
  check("  and restoring it leaves that sound there too", all(soundBack).filter((c: any) => c.type === "audio").map((c: any) => [c.start, c.duration]).join(";") === "0,4;4,4", all(soundBack));

  const early = await run(t(), [...two, { op: "add_clip", track: "text", text: "lead", id: "lead", attach_to: "vid1", offset: -2.5, duration: 1 }]);
  const inTheWay = await run(t(), [...two, { op: "add_clip", track: "overlay", asset: "v", id: "z", in: 20, at: 2, duration: 0.5 }]);
  const titles = await run(t(), [...two, { op: "add_clip", track: "text", text: "a", id: "ta", at: 1.5, duration: 1 }, { op: "add_clip", track: "text", text: "b", id: "tb", attach_to: "vid1", offset: 0, duration: 1 }]);
  const again = [{ op: "remove_range", id: "v", start: 1, end: 2 }];
  const codes = [await code(early, again), await code(inTheWay, again), await code(titles, again)];
  check("refused before anything changes: a pinned title that would start before 0, and pieces or titles that would run into another clip",
    JSON.stringify(codes) === JSON.stringify(["cannot_move", "cut_overlap", "cut_overlap"]), codes);
}

console.log("filler words");
{
  const { DEFAULT_FILLERS, planFillerCuts } = await import("../src/fillers.ts");
  const { ARGS, fakeBin } = await import("./fake-bin.ts");
  const { delimiter } = await import("node:path");
  type W = [string, number, number];
  type S = [number, number];
  const words = (ws: W[]) => ws.map(([text, start, end]) => ({ text, start, end }));
  const plan = (ws: W[], runs: S[], from = 0, to = 10, list?: string[]) => planFillerCuts(words(ws), runs, from, to, list);
  const spans = (l: number[][]) => JSON.stringify(l.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]));
  const at = (l: { index: number }[]) => l.map((w) => w.index).join();
  const hit = (text: string, list?: string[]) => plan([[text, 1, 2]], [[1.2, 1.8]], 0, 10, list).removed.length === 1;
  const yes = ["um", "Um,", "UHM...", "“Erm”", "(uh)", "hmm?", "ờ", "Ờm,", "ừm.", "ỪM".normalize("NFD"), "ờ".normalize("NFD")];
  const no = ["à", "ừ", "thì", "là", "like", "er", "uh-huh", "umbrella", "hum", "mm", "...", ""];
  check("default fillers match whole words whatever the case, punctuation or Unicode form, and leave ambiguous words alone", yes.every((w) => hit(w)) && no.every((w) => !hit(w)), { missed: yes.filter((w) => !hit(w)), wrong: no.filter((w) => hit(w)) });
  check("a given list replaces the default one, matched the same way", hit("Like,", ["like"]) && hit("À".normalize("NFD"), ["à"]) && !hit("um", ["like"]) && DEFAULT_FILLERS.includes("um"));

  const edges = plan([["hi", 0.1, 0.95], ["um", 0.95, 1.55], ["there", 1.55, 2.2]], [[0.2, 0.8], [1.05, 1.35], [1.6, 2.2]]);
  check("a filler between two pauses is cut where its sound begins and ends, not at the word's times", spans(edges.keep) === "[[0,1.05],[1.35,10]]" && at(edges.removed) === "1" && edges.removed[0].start === 1.05 && edges.removed[0].end === 1.35 && edges.left.length === 0, edges);
  const joined = plan([["so", 0.2, 0.6], ["um", 0.6, 0.9], ["the", 0.9, 1.2]], [[0.2, 1.2]]), tail = plan([["um", 0.5, 0.8], ["camera", 0.8, 1.4]], [[0.5, 1.4]]);
  check("a filler run together with the word before or after it is left in and reported", spans(joined.keep) === "[[0,10]]" && joined.removed.length === 0 && at(joined.left) === "1" && tail.removed.length === 0 && at(tail.left) === "0", { joined, tail });
  const blip = plan([["uh", 2.5, 2.85], ["start", 2.85, 3.2]], [[2.7, 2.79], [2.9, 3.2]]), end = plan([["stop", 1, 1.62], ["um", 1.62, 2]], [[1.0, 1.4], [1.5, 1.66]]);
  check("a word's own fragment is not cut: a blip too short to be a filler, or a sound another word's time mostly covers", blip.removed.length === 0 && spans(blip.keep) === "[[0,10]]" && end.removed.length === 0, { blip, end });
  const unheard = plan([["um", 1, 1.4]], [[1.05, 1.9]]), early = plan([["um", 1.4, 1.8]], [[0.95, 1.7]]), long = plan([["um", 1, 3]], [[1.2, 2.6]]), two = plan([["um", 1, 2]], [[1.0, 1.3], [1.6, 1.9]]);
  check("sound reaching well past the word, longer than a filler lasts, or two sounds in one word's time: left in, not guessed", [unheard, early, long, two].every((p) => p.removed.length === 0 && p.left.length === 1), [unheard, early, long, two]);
  const noise = plan([["hi", 0, 1], ["um", 1.2, 1.6], ["there", 2, 3]], [[0, 10]]), alone = plan([["um", 1.2, 1.6]], [[0, 10]]);
  check("sound without a pause (steady noise, music) cuts nothing", [noise, alone].every((p) => p.removed.length === 0 && spans(p.keep) === "[[0,10]]" && p.left.length === 1), [noise, alone]);
  const one = plan([["um", 1, 1.3], ["uh", 1.3, 1.6]], [[1.02, 1.58]]);
  check("two fillers in one stretch of sound are cut together", spans(one.keep) === "[[0,1.02],[1.58,10]]" && at(one.removed) === "0,1" && one.left.length === 0, one);
  const near1 = plan([["um", 1, 1.5], ["uh", 1.6, 2]], [[1, 1.5], [1.62, 2]]), far = plan([["um", 1, 1.5], ["uh", 1.8, 2.2]], [[1, 1.5], [1.8, 2.2]]);
  const said = plan([["um", 1, 1.5], ["uh", 1.7, 2]], [[1, 1.5], [1.54, 1.64], [1.7, 2]]), ends = plan([["um", 0.1, 0.5], ["uh", 9.5, 9.9]], [[0.1, 0.5], [9.5, 9.9]]);
  check("a silent stretch under 0.2 s goes with the cut beside it; a longer pause stays, and so does sound the engine wrote no word for",
    spans(near1.keep) === "[[0,1],[2,10]]" && spans(far.keep) === "[[0,1],[1.5,1.8],[2.2,10]]" && spans(said.keep) === "[[0,1],[1.5,1.7],[2,10]]" && spans(ends.keep) === "[[0.5,9.5]]", [near1.keep, far.keep, said.keep, ends.keep]);
  const win = plan([["um", 0.6, 0.9], ["uh", 1.8, 2.3], ["erm", 3.8, 4.3], ["um", 5, 5.4]], [[0.6, 0.9], [1.85, 2.3], [3.8, 4.3], [5, 5.4]], 2, 4);
  check("a filler sound a clip edge runs through is cut up to the edge; fillers outside the window are ignored", spans(win.keep) === "[[2.3,3.8]]" && at(win.removed) === "1,2" && win.removed[0].start === 2 && win.removed[1].end === 4 && win.left.length === 0, win);
  const none = plan([["um", 7, 7.4], ["hello", 2.01, 3]], [[2, 3], [7, 7.4]], 2, 4);
  check("no filler in the window: the whole window is kept", spans(none.keep) === "[[2,4]]" && none.removed.length === 0 && none.left.length === 0, none);

  // the op, over real sound (tone bursts between pauses) and a stand-in whisper.cpp whose word times are off the sound, as an engine's are
  const bin = join(tmp, "asr-bin"), heard = join(tmp, "asr.json"), calls = join(tmp, "asr.calls"), model = join(tmp, "asr.model"), talkSrc = join(m, "talk.mov"), humSrc = join(m, "hum.mov");
  mkdirSync(bin);
  writeFileSync(model, "");
  fakeBin(bin, "whisper-cli", `${ARGS}fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
fs.copyFileSync(${JSON.stringify(heard)}, after("-of") + ".json");`);
  const bursts: S[] = [[0.2, 0.6], [0.85, 1.15], [1.4, 1.6], [1.85, 2.05], [2.2, 2.45], [2.7, 3], [3.25, 4], [4.25, 4.85], [5.1, 5.4]];
  const movie = (out: string, gate: string) => ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=6", "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*440*t)*(${gate})':s=48000:d=6`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
  movie(talkSrc, bursts.map(([a, b]) => `between(t,${a},${b})`).join("+"));
  movie(humSrc, "1");
  const say = (ws: W[]) => writeFileSync(heard, JSON.stringify({ result: { language: "vi" }, transcription: ws.map(([t, a, b]) => ({ text: " " + t, offsets: { from: a * 1000, to: b * 1000 } })) }));
  const talk: W[] = [["Hello", 0.2, 0.75], ["Um,", 0.75, 1.25], ["à", 1.35, 1.65], ["uh", 1.8, 2.15], ["erm.", 2.15, 2.5], ["nhé", 2.65, 3.1], ["hmm", 3.25, 3.55], ["ok", 3.55, 4], ["Ờ".normalize("NFD"), 4.2, 4.55], ["ỪM", 4.55, 4.9], ["like", 5.05, 5.45]];
  const asrRuns = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);
  const was = { path: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = `${bin}${delimiter}${was.path}`;
  process.env.AGENTCUT_WHISPER_MODEL = model;
  try {
    say(talk);
    const project = async (name: string, ops: any[]) => { const F = join(tmp, name); api.create(F, { preset: "720p" }); await applyLatest(F, ops); return F; };
    const run = async (F: string, o: any) => (await applyLatest(F, [{ op: "remove_fillers", ...o }])).results[0] as any;
    const timeline = async (F: string) => (await api.info(F, "json")).timeline;
    const all = async (F: string) => (await timeline(F)).tracks.flatMap((t: any) => t.clips);
    const source = (cs: any[]) => cs.map((c: any) => [c.in ?? 0, (c.in ?? 0) + c.duration * (c.speed ?? 1)]);
    const close = (a: number[][], b: number[][]) => a.length === b.length && a.every((s, i) => near(s[0], b[i][0], 0.005) && near(s[1], b[i][1], 0.005));
    const listed = (l: any[]) => JSON.stringify(l.map((w: any) => [w.text.normalize("NFC"), +w.start.toFixed(2), +w.end.toFixed(2)]));
    const add = { op: "add_clip", track: "main", src: talkSrc, id: "talk" };

    const A = await project("fill", [add]), before = JSON.stringify((await timeline(A)).tracks), undo0 = api.history(A).undo.length;
    const r = await run(A, { id: "talk" }), cut = await all(A);
    check("remove_fillers: each filler between pauses is cut where its sound begins and ends, the runs back to back, the first keeping its id",
      r.segments.length === 4 && cut.map((c: any) => c.id).join() === r.segments.join() && r.segments[0] === "talk" && close(source(cut), [[0, 0.85], [1.15, 1.85], [2.45, 4.25], [4.85, 6]]) && near(cut[3].start + cut[3].duration, 4.5, 0.01), { r, cut: source(cut) });
    check("  the result lists what was removed, with timeline times before the cut, and the seconds removed",
      listed(r.removed) === JSON.stringify([["Um,", 0.85, 1.15], ["uh", 1.85, 2.05], ["erm.", 2.2, 2.45], ["Ờ", 4.25, 4.85], ["ỪM", 4.25, 4.85]]) && near(r.removed_seconds, 1.5, 0.01), r);
    const [k] = r.left_in, held = cut.find((c: any) => c.id === k?.id);
    check("  a filler with no pause after it is left in and reported with the piece that holds it and roughly where to listen, never a stretch to cut",
      r.left_in.length === 1 && k.text === "hmm" && k.id === r.segments[2] && near(k.near, held.start + 3.4 - 2.45, 0.051) && Object.keys(k).sort().join() === "id,near,text", r.left_in);
    check("  the whole cut is one undo step", api.history(A).undo.length === undo0 + 1);
    await api.undo(A, 1, (await api.info(A)).revision);
    check("  and undo puts the clip back", JSON.stringify((await timeline(A)).tracks) === before);

    const given = await run(A, { id: "talk", words: ["like", "à".normalize("NFD")] });
    check("remove_fillers words replaces the default list", given.removed.map((w: any) => w.text).join() === "à,like" && given.segments.length === 3, given);

    const B = await project("fill-speed", [{ op: "add_clip", track: "overlay", src: talkSrc, id: "fast", at: 1, in: 0.9, speed: 2, duration: 2.1 }]);
    const rb = await run(B, { id: "fast" }), fast = await all(B);
    check("remove_fillers on a clip trimmed into a filler at speed 2: source runs, timeline times and seconds follow in and speed",
      close(source(fast), [[1.15, 1.85], [2.45, 4.25], [4.85, 5.1]]) && fast[0].start === 1 && near(rb.removed[0].start, 1) && near(rb.removed[0].end, 1.125, 0.005) && near(rb.removed_seconds, 0.725, 0.01) && fast.every((c: any) => c.speed === 2), { rb, cut: source(fast) });

    const C = await project("fill-detached", [{ op: "add_clip", track: "overlay", src: talkSrc, id: "dv", at: 1 }, { op: "detach_audio", id: "dv" }]);
    const rc = await run(C, { id: "dv" }), pics = (await all(C)).filter((c: any) => c.type === "video"), sounds = (await all(C)).filter((c: any) => c.type === "audio");
    check("remove_fillers cuts detached audio into the same runs, each attached to its picture",
      rc.segments.length === 4 && sounds.length === 4 && rc.segments.every((id: string, i: number) => sounds[i].attach_to === id && near(sounds[i].in ?? 0, pics[i].in ?? 0) && near(sounds[i].duration, pics[i].duration)), { pics: source(pics), sounds: source(sounds) });

    const N = await project("fill-hum", [{ ...add, src: humSrc }]), steady = JSON.stringify((await timeline(N)).tracks);
    const rn = await run(N, { id: "talk" });
    check("remove_fillers cuts nothing from sound without a pause, and says the fillers cannot be separated",
      JSON.stringify((await timeline(N)).tracks) === steady && rn.removed.length === 0 && rn.removed_seconds === 0 && rn.left_in.length === 6 && rn.left_in.every((w: any) => w.id === "talk") && /no pause/.test(rn.note) && /approximate/.test(rn.note) && !/remove_range/.test(rn.note), rn);

    const quietSrc = join(m, "quiet.mov");
    ff("-i", talkSrc, "-c:v", "copy", "-af", "volume=-30dB", "-c:a", "pcm_s16le", quietSrc);
    const Q = await project("fill-quiet", [{ ...add, src: quietSrc }]);
    const rq = await run(Q, { id: "talk" });
    check("remove_fillers measures pauses against the file's own loudness: a quiet recording is cut at the same places", close(source(await all(Q)), [[0, 0.85], [1.15, 1.85], [2.45, 4.25], [4.85, 6]]) && rq.left_in.length === 1, { rq, cut: source(await all(Q)) });
    await api.undo(Q, 1, (await api.info(Q)).revision);
    // a level above the real pauses makes sound that only dips look like pauses, and a run a fragment of it: the level is not the caller's to set
    const forced = await run(Q, { id: "talk", noise_db: -35 }).catch((e) => e);
    check("remove_fillers takes no pause level: noise_db is refused", /noise_db/.test(forced.message ?? "") && (await all(Q)).length === 1, forced.removed ? forced : { code: forced.code, message: forced.message });

    const noisySrc = join(m, "noisy.mov");
    ff("-i", talkSrc, "-f", "lavfi", "-i", "aevalsrc='0.008*(2*random(0)-1)':s=48000:d=6", "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first:normalize=0", "-c:v", "copy", "-c:a", "pcm_s16le", noisySrc);
    const Y = await project("fill-noisy", [{ ...add, src: noisySrc }]);
    const ry = await run(Y, { id: "talk" });
    check("remove_fillers still finds the pauses of a recording with low room noise", ry.removed.length === 5 && close(source(await all(Y)), [[0, 0.85], [1.15, 1.85], [2.45, 4.25], [4.85, 6]]), { ry, cut: source(await all(Y)) });

    say([["Hello", 0.2, 0.6], ["à", 1.35, 1.65]]);
    const E = await project("fill-none", [add]), still = JSON.stringify((await timeline(E)).tracks);
    const re = await run(E, { id: "talk" });
    check("remove_fillers with no filler leaves the clip as it was and says so", JSON.stringify((await timeline(E)).tracks) === still && JSON.stringify(re.segments) === '["talk"]' && re.removed.length === 0 && re.left_in.length === 0 && re.removed_seconds === 0 && /no filler word/.test(re.note), re);

    say([["um", 0.2, 0.6]]);
    const G = await project("fill-all", [{ ...add, in: 0.25, duration: 0.3 }]), full = JSON.stringify((await timeline(G)).tracks);
    const refused: any = await run(G, { id: "talk" }).catch((e) => e);
    check("remove_fillers refuses a clip that would have nothing left", refused.code === "bad_value" && /remove_clip/.test(refused.hint) && JSON.stringify((await timeline(G)).tracks) === full, { code: refused.code, message: refused.message });

    const n = asrRuns().length, codes: string[] = [];
    for (const bad of [{ words: "um" }, { words: [] }, { words: [1] }, { words: ["..."] }, { words: ["you know"] }, { language: 5 }, { language: "" }])
      codes.push(await run(E, { id: "talk", ...bad }).then(() => "ok", (e) => (e.hint ? e.code : `${e.code} without hint`)));
    check("remove_fillers refuses bad words and language arguments before any engine runs", codes.every((c) => c === "bad_value") && asrRuns().length === n, codes);
    const picture = await project("fill-picture", [{ op: "add_clip", track: "main", src: join(m, "p.png"), id: "pic" }]);
    check("remove_fillers needs a video or audio clip", (await run(picture, { id: "pic" }).catch((e) => e.code)) === "bad_type");

    say(talk);
    await run(E, { id: "talk", language: "vi" });
    check("remove_fillers passes the transcript language to the engine", / -l vi$/.test(asrRuns().at(-1)!), asrRuns().at(-1));
    const H = await project("fill-saved", [add]);
    await api.moments.index(H, { words: true });
    const saved = asrRuns().length;
    const rh = await run(H, { id: "talk" });
    check("remove_fillers reuses the saved words of the file", asrRuns().length === saved && rh.removed.length === 5, { runs: asrRuns().length - saved, rh });

    process.env.AGENTCUT_WHISPER_MODEL = join(tmp, "absent.model");
    const missing: any = await run(E, { id: "talk" }).catch((e) => e);
    check("remove_fillers without a usable engine gives the transcription's error", missing.code === "not_found" && /whisper model/.test(missing.message), { code: missing.code, message: missing.message });
  } finally {
    process.env.PATH = was.path;
    if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model;
  }
}

console.log("track lock");
{
  const mk = async () => {
    const t = newTimeline(640, 360, 30);
    t.assets.v = { path: "/none.mp4", kind: "video", duration: 20, has_audio: true, ...VF };
    t.assets.a = { path: "/none.wav", kind: "audio", duration: 60 };
    const [t1] = await applyOps(null as any, t, [
      { op: "add_clip", track: "main", asset: "v", id: "m1", duration: 2 }, { op: "add_clip", track: "main", asset: "v", id: "m2", duration: 2 },
      { op: "add_clip", track: "overlay", asset: "v", id: "ov", at: 1, duration: 1 },
      { op: "add_clip", track: "text", text: "T", id: "tt", attach_to: "m2", offset: 0.5, duration: 1 },
      { op: "add_clip", track: "music", asset: "a", id: "bed", until_end: true },
      { op: "update_track", id: "overlay", set: { locked: true } }, { op: "update_track", id: "text", set: { locked: true } }, { op: "update_track", id: "music", set: { locked: true } }]);
    return t1;
  };
  const codeOf = async (ops: any[]) => { try { await applyOps(null as any, await mk(), ops); return "ok"; } catch (e: any) { return e.code; } };
  const families: [string, any][] = [
    ["add_clip", { op: "add_clip", track: "overlay", asset: "v", at: 3, duration: 1 }], ["update_clip", { op: "update_clip", id: "ov", set: { opacity: 0.5 } }],
    ["remove_clip", { op: "remove_clip", id: "ov" }], ["move_clip onto it", { op: "move_clip", id: "m1", track: "overlay", at: 5 }], ["move_clip off it", { op: "move_clip", id: "ov", track: "main", index: 0 }],
    ["trim_clip", { op: "trim_clip", id: "ov", trim_start: 0.2 }], ["split_clip", { op: "split_clip", id: "ov", at: 1.5 }], ["add_effect", { op: "add_effect", id: "ov", type: "bw" }],
    ["set_keyframes", { op: "set_keyframes", id: "ov", prop: "opacity", keyframes: [[0, 1], [1, 0]] }], ["duplicate_clip into it", { op: "duplicate_clip", id: "m1", track: "overlay", at: 6 }],
    ["freeze_frame", { op: "freeze_frame", id: "ov", at: 1.5, duration: 0.5 }], ["remove_clip of a clip it attaches to", { op: "remove_clip", id: "m2" }],
  ];
  const refused = await Promise.all(families.map(async ([, o]) => codeOf([o])));
  check("a locked track refuses every op family that changes, adds or removes its clips (code locked)", refused.every((c) => c === "locked"), Object.fromEntries(families.map(([n], i) => [n, refused[i]])));
  let err: any;
  try { await applyOps(null as any, await mk(), [{ op: "update_clip", id: "ov", set: { opacity: 0.5 } }]); } catch (e) { err = e; }
  check("  the error names the track and how to unlock it", /track 'overlay' is locked/.test(err?.message) && /update_track id=overlay set=\{locked: false\}/.test(err?.hint), err && [err.message, err.hint]);
  const [t2] = await applyOps(null as any, await mk(), [{ op: "trim_clip", id: "m1", duration: 1 }, { op: "add_clip", track: "main", asset: "v", id: "m3", duration: 5 }]);
  const by = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  check("  edits elsewhere still pass, and the locked clips' computed start and length follow them (attached title, music bed)",
    near(by(t2, "tt").start, 1.5) && near(by(t2, "bed").duration, 8), [by(t2, "tt"), by(t2, "bed")]);
  check("  update_track (volume, or locked false) and remove_track pass; after unlocking the clip can be edited",
    await codeOf([{ op: "update_track", id: "overlay", set: { volume: 0.5 } }]) === "ok" && await codeOf([{ op: "update_track", id: "overlay", set: { locked: false } }, { op: "update_clip", id: "ov", set: { opacity: 0.5 } }]) === "ok"
    && await codeOf([{ op: "remove_track", id: "overlay" }]) === "ok");
  { // add_track saves every track field it accepts, locked included, and the new track then refuses clips
    const fields = { name: "L", magnetic: false, role: "titles", duck: -6, volume: 0.5, muted: true, hidden: true, locked: true, pan: -0.5 };
    const [t3] = await applyOps(null as any, await mk(), [{ op: "add_track", id: "lk", kind: "video", above: "overlay", ...fields }]);
    const lk: any = t3.tracks.find((tr: any) => tr.id === "lk");
    check("  add_track saves every track field it is given, locked included", Object.entries(fields).every(([k, v]) => lk[k] === v) && lk.clips.length === 0, lk);
    const onNew = await codeOf([{ op: "add_track", id: "lk", kind: "video", locked: true }, { op: "add_clip", track: "lk", asset: "v", at: 0, duration: 1 }]);
    check("  a track added locked refuses clips (locked)", onNew === "locked", onNew);
  }
  { // replace_timeline that keeps the track but drops its lock cannot change its clips in the same call
    const t0 = await mk(), alt: any = structuredClone(t0), ov = alt.tracks.find((tr: any) => tr.id === "overlay");
    delete ov.locked; ov.clips[0].opacity = 0.5;
    let code = "ok";
    try { await applyOps(null as any, t0, [{ op: "replace_timeline", timeline: alt }]); } catch (e: any) { code = e.code; }
    check("  replace_timeline that drops a lock and changes that track's clips is refused (locked)", code === "locked", code);
    const both = await codeOf([{ op: "update_track", id: "main", set: { locked: true } }, { op: "update_track", id: "main", set: { locked: false, magnetic: false } }]);
    check("  one update_track that unlocks a magnetic track and makes it plain passes (no clip moves)", both === "ok", both);
    const plain: any = structuredClone(t0), pm = plain.tracks.find((tr: any) => tr.id === "main");
    pm.locked = true; pm.magnetic = false; pm.clips[0].start = 3;
    let moved = "ok";
    try { await applyOps(null as any, t0, [{ op: "update_track", id: "main", set: { locked: true } }, { op: "replace_timeline", timeline: plain }]); } catch (e: any) { moved = e.code; }
    check("  replace_timeline that makes a locked magnetic track plain and moves a clip is refused (locked)", moved === "locked", moved);
    const back = await codeOf([{ op: "update_track", id: "main", set: { locked: false, magnetic: false } }, { op: "update_clip", id: "m2", set: { start: 9 } },
      { op: "update_track", id: "main", set: { locked: true } }, { op: "update_track", id: "main", set: { magnetic: true } }]);
    check("  update_track that turns a locked plain track magnetic and so moves its clips is refused (locked)", back === "locked", back);
  }
  check("  locked must be a boolean (validate)", validate({ ...(await mk()), tracks: (await mk()).tracks.map((tr: any) => (tr.id === "overlay" ? { ...tr, locked: "yes" } : tr)) }).some((i: any) => i.level === "error" && /locked/.test(i.path + i.message)));
}

console.log("clip copies: split, duplicate, freeze, remove");
{
  const mk = () => {
    const t = newTimeline(640, 360, 30);
    t.assets.v = { path: "/none.mp4", kind: "video", duration: 20, has_audio: true, ...VF };
    t.assets.i = { path: "/none.png", kind: "image" };
    return t;
  };
  const run = async (t: any, ops: any[]) => (await applyOps(null as any, t, ops));
  const at = (t: any, id: string) => t.tracks.flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  const ids = (t: any, track: string) => t.tracks.find((tr: any) => tr.id === track).clips.map((c: any) => c.id).join();
  const ok = (name: string, t: any) => check(`${name}: the timeline validates`, !validate(t).some((i: any) => i.level === "error"), validate(t).filter((i: any) => i.level === "error"));
  const refusedWith = async (t: any, ops: any[]) => { try { (await run(t, ops)); return "no error"; } catch (e: any) { return e.code; } };

  // split_clip
  const [fx, [, sfx]] = (await run(mk(), [
    { op: "add_clip", track: "overlay", asset: "i", id: "box", at: 0, duration: 4, effects: [{ type: "vignette" }, { type: "grain", start: 1, duration: 2 }, { type: "blur", start: 3 }] },
    { op: "split_clip", id: "box", at: 2 }]));
  const rfx = at(fx, sfx.right).effects;
  check("split_clip: the right half gets the effects in its own time (whole-clip ones stay, a window is cut at the split)", rfx.length === 3 && rfx[0].start === undefined && rfx[1].type === "grain" && near(rfx[1].start, 0) && near(rfx[1].duration, 1) && rfx[2].type === "blur" && near(rfx[2].start, 1) && at(fx, "box").effects.length === 3, [rfx, at(fx, "box").effects]);
  const [aw, [, saw]] = (await run(mk(), [
    { op: "add_clip", track: "captions", type: "captions", id: "cap", at: 0, duration: 4, words: [{ text: "a", s: 0, e: 1 }, { text: "b", s: 2, e: 3 }] },
    { op: "split_clip", id: "cap", at: 1.5 }]));
  const lw = at(aw, "cap").words, rw = at(aw, saw.right).words;
  check("split_clip: caption words written with the s/e aliases survive in both halves", lw.length === 1 && lw[0].text === "a" && rw.length === 1 && rw[0].text === "b" && near(rw[0].start, 0.5) && near(rw[0].end, 1.5), [lw, rw]);
  const withSrt = (await run(mk(), [{ op: "add_clip", track: "captions", type: "captions", id: "scap", at: 0, duration: 4, srt: "/none.srt" }]))[0];
  check("split_clip: srt-backed captions are refused (their cues cannot be moved into the right half)", (await refusedWith(withSrt, [{ op: "split_clip", id: "scap", at: 2 }])) === "bad_type");

  // duplicate_clip keeps the sound of a picture with detached audio
  const dbase = (await run(mk(), [
    { op: "add_clip", track: "overlay", asset: "v", id: "pic", at: 2, in: 1, duration: 3 },
    { op: "j_cut", id: "pic", seconds: 0.5 }]))[0];
  check("j_cut on a new track sets no role", at(dbase, at(dbase, "pic").id) && dbase.tracks.find((tr: any) => tr.id === "dialogue")?.role === undefined, dbase.tracks.map((tr: any) => [tr.id, tr.role]));
  const [dt, [dd]] = (await run(dbase, [{ op: "duplicate_clip", id: "pic", at: 8 }]));
  const da = at(dt, dd.audio?.[0]), oa = at(dt, "aud1");
  check("duplicate_clip: the copy gets its own copy of the detached audio (result.audio lists its one id), connected to it and with the same lead", dd.audio.length === 1 && !!da && da.attach_to === dd.id && da.id !== oa.id && oa.attach_to === "pic" && near(da.offset, oa.offset) && near(da.start, 7.5) && near(da.duration, oa.duration) && near(da.in, oa.in) && at(dt, dd.id).muted === true, [da, oa]);
  ok("duplicate_clip with detached audio", dt);

  // freeze_frame at the clip start plays before the clip
  const fbase = async () => (await run(mk(), [
    { op: "add_clip", track: "main", asset: "i", id: "first", duration: 2 },
    { op: "add_clip", track: "main", asset: "v", id: "pic", in: 1, duration: 3, transition: { type: "crossfade", duration: 0.5 } }]))[0];
  const [fm, [fr]] = (await run((await fbase()), [{ op: "freeze_frame", id: "pic", at: 1.5, duration: 1 }]));
  check("freeze_frame at the start of a storyline clip: the freeze comes first, then the whole clip", ids(fm, "main") === `first,${fr.id},pic` && near(at(fm, fr.id).in, 1) && near(at(fm, "pic").duration, 3) && near(at(fm, "pic").start, at(fm, fr.id).start + 1), [ids(fm, "main"), at(fm, fr.id), at(fm, "pic")]);
  check("  the transition from the previous clip leads into the freeze", at(fm, fr.id).transition?.type === "crossfade" && at(fm, "pic").transition === undefined, [at(fm, fr.id).transition, at(fm, "pic").transition]);
  ok("freeze_frame at a storyline clip start", fm);
  const [fo, [, fo1]] = (await run(mk(), [{ op: "add_clip", track: "overlay", asset: "v", id: "pic", at: 1, in: 2, duration: 2 }, { op: "freeze_frame", id: "pic", at: 1, duration: 1.5 }]));
  check("freeze_frame at the start of a free-placed clip: the freeze sits at that time and the clip moves after it", ids(fo, "overlay") === `${fo1.id},pic` && near(at(fo, fo1.id).start, 1) && near(at(fo, fo1.id).in, 2) && near(at(fo, "pic").start, 2.5), [ids(fo, "overlay"), at(fo, fo1.id), at(fo, "pic")]);
  ok("freeze_frame at a free-placed clip start", fo);

  // remove_clip follows the attach chain
  const cbase = async () => (await run(mk(), [
    { op: "add_clip", track: "overlay", asset: "i", id: "k0", at: 0, duration: 4 },
    { op: "add_clip", track: "overlay", asset: "i", id: "k1", attach_to: "k0", offset: 0.5, duration: 1 },
    { op: "add_clip", track: "overlay", asset: "i", id: "k2", attach_to: "k1", offset: 0.2, duration: 0.5 },
    { op: "add_clip", track: "text", type: "text", text: "x", id: "k3", attach_to: "k2", offset: 0.1, duration: 0.2 },
    { op: "add_clip", track: "text", type: "text", text: "y", id: "keep", at: 3, duration: 1 }]))[0];
  const [cr, [crr]] = (await run((await cbase()), [{ op: "remove_clip", id: "k0" }]));
  check("remove_clip removes the whole attach chain", JSON.stringify([...crr.removed_attached].sort()) === '["k1","k2","k3"]' && !at(cr, "k1") && !at(cr, "k2") && !at(cr, "k3") && !!at(cr, "keep"), { crr, left: cr.tracks.flatMap((tr: any) => tr.clips.map((c: any) => c.id)) });
  const [ck] = (await run((await cbase()), [{ op: "remove_clip", id: "k0", keep_attached: true }]));
  check("remove_clip keep_attached detaches only the direct dependents", !at(ck, "k0") && at(ck, "k1").attach_to === undefined && at(ck, "k2").attach_to === "k1" && at(ck, "k3").attach_to === "k2", [at(ck, "k1"), at(ck, "k2")]);
  ok("remove_clip chain", cr);

  // flash: `at` is clip-local like keyframes, so it moves with the content
  const fxs = async (fxl: any[]) => (await run(mk(), [{ op: "add_clip", track: "overlay", asset: "i", id: "fl", at: 0, duration: 6, effects: fxl }]))[0];
  const [ft] = (await run((await fxs([{ type: "flash", at: 2 }, { type: "flash", at: 0.5 }])), [{ op: "trim_clip", id: "fl", trim_start: 1 }]));
  check("trim_start moves a flash with the content and drops one that is already over", JSON.stringify(at(ft, "fl").effects.map((f: any) => f.at)) === "[1]", at(ft, "fl").effects);
  const [fs, [fsr]] = (await run((await fxs([{ type: "flash", at: 2 }, { type: "flash", at: 0.5 }])), [{ op: "split_clip", id: "fl", at: 1 }]));
  check("split_clip: the right half's flash fires at the same moment, the one before the split stays on the left", JSON.stringify(at(fs, fsr.right).effects.map((f: any) => f.at)) === "[1]" && at(fs, "fl").effects.length === 2, [at(fs, fsr.right).effects, at(fs, "fl").effects]);
  const [fw] = (await run((await fxs([{ type: "flash", start: 1, duration: 0.5 }])), [{ op: "trim_clip", id: "fl", trim_start: 1.25 }]));
  const fwf = at(fw, "fl").effects?.[0];
  check("a flash cut into by the head keeps its own length and fades from where it was", near(fwf?.at, -0.25) && near(fwf?.duration, 0.5) && fwf.start === undefined, fwf);
  ok("flash after trim_start", fw);
  const { createCanvas } = await import("@napi-rs/canvas");
  const { applyEffects } = await import("../src/effects.ts");
  const flashAt = (f: any, t: number) => {
    const cv = createCanvas(8, 8), g = cv.getContext("2d");
    g.fillStyle = "#000"; g.fillRect(0, 0, 8, 8);
    return applyEffects(cv, [f], t, 30, 1).canvas.getContext("2d").getImageData(4, 4, 1, 1).data[0];
  };
  check("a flash fires at its `at` for its own duration, which is not also a window from the clip start", flashAt({ type: "flash", at: 2, duration: 0.25 }, 2.1) > 100 && flashAt({ type: "flash", at: 2, duration: 0.25 }, 2.3) === 0 && flashAt({ type: "flash", at: -0.25, duration: 0.5 }, 0.1) > 50, [flashAt({ type: "flash", at: 2, duration: 0.25 }, 2.1), flashAt({ type: "flash", at: 2, duration: 0.25 }, 2.3)]);

  // expand_compound
  const cbase2 = async () => (await run(mk(), [
    { op: "add_clip", track: "main", asset: "i", id: "A", duration: 2 },
    { op: "add_clip", track: "main", asset: "i", id: "B", duration: 1, transition: { type: "crossfade", duration: 0.5 }, effects: [{ type: "flash", at: 0.8 }] },
    { op: "add_clip", track: "overlay", asset: "i", id: "O", at: 1.5, duration: 1 },
    { op: "add_clip", track: "main", asset: "i", id: "D", duration: 2 },
    { op: "make_compound", ids: ["B", "O"], id: "C" }]))[0];
  const nested = (t: any, tid: string) => at(t, "C").tracks.find((x: any) => x.id === tid);
  const kept = async (f: (t: any) => void) => { const t = structuredClone((await cbase2())); f(t); return (await run(t, [{ op: "expand_compound", id: "C" }]))[0]; };
  check("expand_compound setup: the compound sits 0.5 over the previous clip and D follows it", near(at((await cbase2()), "C").start, 1.5) && near(at((await cbase2()), "D").start, 2.5), [at((await cbase2()), "C").start, at((await cbase2()), "D").start]);
  const noHome = (t: any) => { at(t, "C").tracks = at(t, "C").tracks.filter((x: any) => x.id !== "main"); };
  const e1c = (await (async () => { const t = structuredClone((await cbase2())); noHome(t); try { (await run(t, [{ op: "expand_compound", id: "C" }])); return "no error"; } catch (e: any) { return e.code; } })());
  check("expand_compound with nothing back on its storyline refuses to drop the compound's transition", e1c === "layer_properties", e1c);
  const e1b = (await (async () => { const t = structuredClone((await cbase2())); noHome(t); return (await run(t, [{ op: "update_clip", id: "C", set: { transition: null } }]))[0]; })());
  const e1 = (await run(e1b, [{ op: "expand_compound", id: "C" }]))[0];
  check("expand_compound with nothing back on its storyline: the clips after it keep their time", near(at(e1, "D").start, at(e1b, "D").start), [at(e1b, "D"), at(e1, "D")]);
  ok("expand_compound time-keeping gap", e1);
  for (const [name, st, dur] of [["a head gap shorter than the transition becomes a smaller overlap", 0.3, 0.7], ["a head gap longer than the transition stays a gap", 0.8, 0.2]] as const) {
    const e2 = (await kept((t) => { Object.assign(nested(t, "main").clips[0], { start: st, duration: dur }); }));
    check(`expand_compound: ${name}; the clip keeps its time and D stays at 2.5`, near(at(e2, "B").start, 1.5 + st) && near(at(e2, "D").start, 2.5), [at(e2, "B"), at(e2, "D")]);
    ok(`expand_compound head gap ${st}`, e2);
  }
  const cutHead = (await run((await cbase2()), [{ op: "update_clip", id: "C", set: { in: 0.5, duration: 0.5 } }, { op: "expand_compound", id: "C" }]))[0];
  check("expand_compound: a head cut moves the nested flash with the content", near(at(cutHead, "B").effects?.[0].at, 0.3), at(cutHead, "B").effects);

  // layer properties: identity values lose nothing; a drop that would be silent is refused
  const refuse = async (t: any, ops: any[]) => { try { (await run(t, ops)); return undefined; } catch (e: any) { return e; } };
  const withProps = async (props: any) => { const t = structuredClone((await cbase2())); Object.assign(at(t, "C"), props); return (await refuse(t, [{ op: "expand_compound", id: "C" }])); };
  check("expand_compound accepts identity layer values (opacity 1, scale 1, rotation 0, blend normal, radius 0)", (await withProps({ opacity: 1, scale: 1, scale_x: 1, rotation: 0, blend: "normal", radius: 0 })) === undefined);
  check("expand_compound still refuses a real layer value", (await withProps({ opacity: 0.5 }))?.code === "layer_properties");
  for (const props of [{ until_end: true }, { pending: { auto_reframe: { op: "auto_reframe" } } }]) {
    const er = (await withProps(props));
    check(`expand_compound refuses ${Object.keys(props)[0]} instead of dropping it`, er?.code === "layer_properties" && er.message.includes(Object.keys(props)[0]), er && [er.code, er.message]);
  }
  const free = (await run(mk(), [
    { op: "add_clip", track: "overlay", asset: "i", id: "f1", at: 0, duration: 2 }, { op: "add_clip", track: "overlay", asset: "i", id: "f2", at: 2, duration: 2 },
    { op: "make_compound", ids: ["f2"], id: "FC" }]))[0];
  at(free, "FC").transition = { type: "crossfade", duration: 0.5 };
  const ft2 = (await refuse(free, [{ op: "expand_compound", id: "FC" }]));
  check("expand_compound refuses the transition of a compound on a free track instead of dropping it", ft2?.code === "layer_properties" && ft2.message.includes("transition"), ft2 && [ft2.code, ft2.message]);

  // the srt refusal while expanding names the compound, not the nested clip it cannot reach
  const srtc = (await run(mk(), [
    { op: "add_clip", track: "captions", type: "captions", id: "sc", at: 0, duration: 4, srt: "/none.srt" },
    { op: "make_compound", ids: ["sc"], id: "SC" }, { op: "update_clip", id: "SC", set: { in: 1, duration: 3 } }]))[0];
  const es = (await refuse(srtc, [{ op: "expand_compound", id: "SC" }]));
  check("expand_compound over srt captions with a cut head: the hint names the compound", es?.code === "bad_type" && /update_clip id=SC set=\{in: 0\}/.test(es.hint) && !/give the clip/.test(es.hint), es && [es.code, es.hint]);
}

console.log("untrusted field names and pending requests");
{
  const polluted = () => (!("polluted" in {}) && !("evil" in {}));
  const bad = JSON.parse('{"__proto__": {"polluted": 1}}');
  for (const dry of [false, true]) {
    let code = "ok";
    try { await one({ op: "update_clip", id: "vid1", set: bad }, dry); } catch (e: any) { code = e.code; }
    check(`update_clip with a __proto__ field${dry ? " (dry run)" : ""}: refused as bad_key, Object.prototype unchanged`, code === "bad_key" && polluted(), { code });
  }
  // the same refusal at the op input, for every op that copies input keys onto an object
  const protoRows: [string, any][] = [
    ["add_clip with an own __proto__ in the clip", JSON.parse('{"op":"add_clip","track":"overlay","type":"text","text":"x","duration":1,"__proto__":{"evil":1}}')],
    ["set_keyframes with prop __proto__", { op: "set_keyframes", id: "vid1", prop: "__proto__", keyframes: [[0, 1]] }],
    ["replace_timeline with an own __proto__ at the top", JSON.parse('{"op":"replace_timeline","timeline":' + JSON.stringify({ ...(await tl()), revision: undefined }).replace(/^\{/, '{"__proto__":{"evil":1},') + "}")],
  ];
  for (const [name, o] of protoRows) {
    const before = JSON.stringify((await tl()));
    let c = "ok";
    try { await one(o); } catch (e: any) { c = e.code; }
    check(`${name}: refused as bad_key, project and Object.prototype unchanged`, c === "bad_key" && polluted() && JSON.stringify((await tl())) === before, { c });
  }
  // an asset id the importer derives or accepts obeys the same rule, so the project's own timeline always goes back through replace_timeline
  for (const f of ["prototype.png", "Constructor.png"]) copyFileSync(join(m, "p.png"), join(m, f));
  const imp = [await one({ op: "import_media", path: join(m, "prototype.png") }), await one({ op: "import_media", path: join(m, "Constructor.png") })];
  check("a media file named prototype.* or Constructor.* gets a different asset id", imp[0].asset === "prototype_2" && imp[1].asset === "constructor_2", imp.map((x) => x.asset));
  let back = "ok";
  try { await one({ op: "replace_timeline", timeline: (await tl()) }); } catch (e: any) { back = e.code; }
  check("the project's own timeline is accepted by replace_timeline", back === "ok", back);
  for (const id of ["__proto__", "prototype", "constructor"]) {
    const before = JSON.stringify((await tl()));
    let c = "ok";
    try { await one({ op: "import_media", path: join(m, "p.png"), id }); } catch (e: any) { c = e.code; }
    check(`import_media id=${id}: refused as bad_key, project unchanged`, c === "bad_key" && JSON.stringify((await tl())) === before, { c });
  }
  const { setDotted, deepMerge } = await import("../src/model.ts");
  let code2 = "ok";
  try { deepMerge({ a: {} }, JSON.parse('{"a": {"constructor": {"prototype": {"evil": 1}}}}')); } catch (e: any) { code2 = e.code; }
  check("a nested constructor.prototype field: refused, Object.prototype unchanged", code2 === "bad_key" && polluted(), { code2 });
  let code3 = "ok";
  try { setDotted({}, "a.__proto__.evil", 1); } catch (e: any) { code3 = e.code; }
  check("a dotted key through __proto__: refused, Object.prototype unchanged", code3 === "bad_key" && polluted(), { code3 });

  const { missingFor } = await import("../src/prepare.ts");
  const proj = new (await import("../src/project.ts")).Project(P);
  const t = proj.load();
  const c = t.tracks.flatMap((x: any) => x.clips).find((x: any) => x.id === "vid1");
  c.pending = { auto_reframe: { op: "remove_clip", id: "vid2", fps: 5 } };
  let msg = "";
  try { missingFor(proj, t); } catch (e: any) { msg = e.message; }
  check("a stored request cannot change its op or clip id", msg.startsWith("pending auto_reframe on 'vid1'"), { msg, removed: !t.tracks.flatMap((x: any) => x.clips).some((x: any) => x.id === "vid2") });
}

console.log("inherited names are not registry entries");
{
  const code = async (o: any) => { try { await one(o); return "ok"; } catch (e: any) { return e.code; } };
  const before = JSON.stringify((await tl()));
  const rows: [string, any, string][] = [
    ["op constructor", { op: "constructor" }, "unknown_op"],
    ["add_clip asset toString", { op: "add_clip", track: "main", asset: "toString" }, "not_found"],
    ["remove_asset id toString", { op: "remove_asset", id: "toString" }, "not_found"],
    ["apply_template name constructor", { op: "apply_template", name: "constructor" }, "bad_template"],
    ["add_clip text preset constructor", { op: "add_clip", track: "overlay", type: "text", text: "x", duration: 1, preset: "constructor" }, "bad_preset"],
    ["add_effect type constructor", { op: "add_effect", id: "vid1", type: "constructor" }, "bad_effect"],
    ["set_settings preset constructor", { op: "set_settings", preset: "constructor" }, "bad_preset"],
  ];
  for (const [name, o, want] of rows) { const c = await code(o); check(`${name}: ${want}`, c === want, { c }); }
  check("none of those rows changed the project", JSON.stringify((await tl())) === before);
  // the validator reads field, filter and effect names from the same tables: each name is one issue, not a throw or a pass
  const named = structuredClone((await tl())), c0 = named.tracks.flatMap((t: any) => t.clips)[0];
  c0.constructor = 1; c0.filters = ["toString"]; c0.effects = ["constructor"]; named.settings.effects = ["constructor"];
  let paths: string[] | string;
  try { paths = validate(named).filter((i: any) => i.level === "error").map((i: any) => i.path); } catch (e: any) { paths = `threw ${e.message}`; }
  check("validate: a field, filter and effect named like a prototype member are issues", Array.isArray(paths) && paths.includes("$.settings.effects[0]")
    && paths.some((x) => x.endsWith(".constructor")) && paths.some((x) => x.endsWith(".filters[0]")) && paths.some((x) => x.startsWith("$.tracks") && x.endsWith(".effects[0]")), paths);
  let pc = "ok";
  try { api.create(join(tmp, "proj-constructor"), { preset: "constructor" }); } catch (e: any) { pc = e.code; }
  check("create with preset constructor: bad_preset", pc === "bad_preset", { pc });
  // an explicit import id is honoured or refused when the path is already imported
  const existing = (await one({ op: "import_media", path: join(m, "p.png") })).asset;
  let ex: any = null;
  try { await one({ op: "import_media", path: join(m, "p.png"), id: "other_name" }); } catch (e: any) { ex = e; }
  check("import_media of an imported path with a different id: exists, naming the existing id", ex?.code === "exists" && `${ex.message} ${ex.hint}`.includes(`'${existing}'`) && !("other_name" in (await tl()).assets), ex && { code: ex.code, message: ex.message, hint: ex.hint });
  const same = await one({ op: "import_media", path: join(m, "p.png"), id: existing });
  check("import_media of an imported path with its own id returns it", same.asset === existing, same);
}

console.log("templates and beats");
{
  const P2 = join(tmp, "proj2");
  api.create(P2, { preset: "720p" });
  const png = join(m, "p.png");
  const ap = (ops: any[]) => applyLatest(P2, ops).then((r) => r.results);
  const code = async (ops: any[]) => { try { await ap(ops); return "ok"; } catch (e: any) { return e.code; } };
  check("the slideshow template documents the argument it reads (title_preset)", "title_preset" in (api.capabilities().templates as any).slideshow.args);
  await ap([{ op: "apply_template", name: "slideshow", media: [png], title: "Hi", title_preset: "neon" }]);
  const title = (await api.info(P2, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.text === "Hi");
  check("slideshow title_preset styles the title", !!title?.glow, title);
  check("quote template without text is refused as missing_arg", await code([{ op: "apply_template", name: "quote" }]) === "missing_arg");
  check("every required template arg is refused by name when missing or blank (listicle title and items, beat_montage music)",
    await code([{ op: "apply_template", name: "listicle", title: " ", items: [] }]) === "missing_arg" && await code([{ op: "apply_template", name: "beat_montage", media: [png] }]) === "missing_arg"
    && await (async () => { try { await ap([{ op: "apply_template", name: "listicle" }]); return false; } catch (e: any) { return /needs title, items/.test(e.message) && /headline/.test(e.hint); } })());
  check("capabilities.templates gives each arg its kind and doc, and marks the required ones", (api.capabilities().templates as any).listicle.args.items.kind === "items" && (api.capabilities().templates as any).listicle.args.title.required === true && !(api.capabilities().templates as any).listicle.args.music.required);

  // a template on a timeline with clips builds a section after main's end; music given by asset id is the project's file
  const P3 = join(tmp, "proj-section"), song = join(tmp, "section-beats.wav");
  api.create(P3, { preset: "720p" });
  ff("-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.03)\\,sin(2*PI*1000*t)\\,0):s=22050:d=6", song);
  await applyLatest(P3, [{ op: "add_clip", track: "main", src: png, id: "x1", duration: 4 }, { op: "add_clip", track: "main", src: png, id: "x2", duration: 4 }, { op: "import_media", path: song, id: "song" }]);
  await applyLatest(P3, [{ op: "apply_template", name: "beat_montage", media: [png, png, png], music: "song", title: "Go" }]);
  const t3 = resolve((await api.info(P3, "json")).timeline), main3 = t3.tracks.find((t: any) => t.id === "main")!.clips as any[];
  const bed = t3.tracks.find((t: any) => t.id === "music")!.clips[0], go = t3.tracks.flatMap((t: any) => t.clips).find((c: any) => c.text === "Go");
  const P4 = join(tmp, "proj-section-empty");
  api.create(P4, { preset: "720p" });
  await applyLatest(P4, [{ op: "apply_template", name: "beat_montage", media: [png, png, png], music: song }]);
  const alone = (await api.info(P4, "json")).timeline.tracks.find((t: any) => t.id === "main")!.clips.map((c: any) => c.duration);
  check("beat_montage on a timeline with clips: the clips there keep their lengths, the new ones follow at 8 s with the lengths the same build has alone, the music (asset id, not imported again) and the title start with them",
    main3.length === 5 && main3[0].duration === 4 && main3[1].duration === 4 && main3[2].start === 8 && JSON.stringify(main3.slice(2).map((c: any) => c.duration)) === JSON.stringify(alone) && alone[0] !== 1 && bed.asset === "song" && bed.start === 8
      && Object.keys(t3.assets).length === 2 && go?.attach_to === main3[2].id && Math.abs(go.start - 8.1) < 1e-6,
    { main: main3.map((c: any) => [c.id, c.start, c.duration]), alone, bed, go, assets: Object.keys(t3.assets) });
  { // an end_at clip whose target is disabled still counts to that start in the end until_end clips stretch to
    const d = newTimeline(640, 360, 30);
    d.tracks = [{ id: "bgs", kind: "video", clips: [{ id: "bg", type: "color", start: 0, duration: 1, end_at: "ref" }, { id: "ref", type: "color", start: 10, duration: 1, enabled: false }] },
      { id: "wm", kind: "video", clips: [{ id: "mark", type: "color", start: 0, duration: 1, until_end: true }] }] as any;
    resolve(d);
    const c = (id: string) => d.tracks.flatMap((t) => t.clips).find((x) => x.id === id)!;
    check("an end_at clip ending at a disabled clip: it lasts to that start (10 s) and an until_end clip stretches as far", c("bg").duration === 10 && c("mark").duration === 10, { bg: c("bg").duration, mark: c("mark").duration });
  }
  check("snap_to_beats on an empty magnetic track retimes nothing", await (async () => { const E = join(tmp, "proj-snap-empty"); api.create(E, { preset: "720p" }); const r = (await applyLatest(E, [{ op: "add_track", id: "main2", kind: "video", magnetic: true }, { op: "snap_to_beats", track: "main2", beats: [0, 1, 2] }])).results[1]; return r.beats_used === 0 && r.retimed.length === 0; })());
  check("snap_to_beats from a clip not on the track is refused by name", await code([{ op: "snap_to_beats", track: "main", from: "nope", beats: [0, 1, 2] }]) === "bad_value");
  // a second section with music: the first section's bed ends where it starts, so two songs never overlap; a graphic that follows the bed's length keeps following it
  const bed0 = (await api.info(P4, "json")).timeline.tracks.find((t: any) => t.id === "music")!.clips[0].id;
  await applyLatest(P4, [{ op: "add_clip", track: "overlay", type: "text", text: "logo", id: "logo", attach_to: bed0, match_duration: true }]);
  await applyLatest(P4, [{ op: "apply_template", name: "beat_montage", media: [png, png], music: song }]);
  const t4 = resolve((await api.info(P4, "json")).timeline), beds = t4.tracks.find((t: any) => t.id === "music")!.clips as any[], sec2: any = t4.tracks.find((t: any) => t.id === "main")!.clips[3];
  check("a second template with music: the earlier bed now ends where the new section starts (end_at its first clip), the new bed runs from there to the end",
    beds.length === 2 && !beds[0].until_end && beds[0].end_at === sec2.id && Math.abs(beds[0].start + beds[0].duration - sec2.start) < 1e-6 && beds[1].until_end === true && beds[1].start === sec2.start, { beds, sec2 });
  const logoLen = (x: any) => x.tracks.find((t: any) => t.id === "overlay")!.clips.find((c: any) => c.id === "logo").duration;
  check("  a clip that followed the old bed's length (attach_to + match_duration) still follows it", logoLen(t4) === beds[0].duration, { logo: logoLen(t4), bed: beds[0].duration });
  const handoff = async (d: number) => {
    await applyLatest(P4, [{ op: "update_clip", id: t4.tracks.find((t: any) => t.id === "main")!.clips[0].id, duration: d }]);
    const x = resolve((await api.info(P4, "json")).timeline), b = x.tracks.find((t: any) => t.id === "music")!.clips as any[], s2: any = x.tracks.find((t: any) => t.id === "main")!.clips[3];
    return Math.abs(b[0].start + b[0].duration - s2.start) < 1e-6 && Math.abs(b[1].start - s2.start) < 1e-6 && logoLen(x) === b[0].duration;
  };
  check("  trimming the first section shorter or longer moves the handoff with it: the old bed still ends where the new song starts, and its follower with it", await handoff(0.3) && await handoff(3));
  const ref = async (ops: any[]) => { try { await applyLatest(P4, ops); return "ok"; } catch (e: any) { return e.code; } };
  check("end_at is refused on a magnetic track, and so is a length on a magnetic track that follows an end_at clip; removing its target leaves the length it had",
    await ref([{ op: "update_clip", id: sec2.id, end_at: beds[1].id }]) !== "ok" && await ref([{ op: "add_clip", track: "main", src: png, match_duration: beds[0].id }]) !== "ok"
      && await (async () => { const len = resolve((await api.info(P4, "json")).timeline).tracks.find((t: any) => t.id === "music")!.clips[0].duration;
        const r = (await applyLatest(P4, [{ op: "remove_clip", id: sec2.id, keep_attached: true }])).results[0];
        const b0: any = (await api.info(P4, "json")).timeline.tracks.find((t: any) => t.id === "music")!.clips[0];
        return r.unlinked_durations?.includes(b0.id) && b0.end_at === undefined && b0.duration === len; })());
  // a quote after a clip stretched to the end (until_end) by a voice: its text and music move with its background, so they do not stretch that clip
  const P5 = join(tmp, "proj-section-stretch");
  api.create(P5, { preset: "720p" });
  await applyLatest(P5, [{ op: "add_clip", track: "main", src: png, id: "bg", until_end: true }, { op: "add_clip", track: "voice", src: song, at: 0 }]);
  await applyLatest(P5, [{ op: "apply_template", name: "quote", text: "Hi", author: "Me", music: song }]);
  const clipEndOf = (tl: any, id: string) => { const c = tl.tracks.flatMap((t: any) => t.clips).find((x: any) => x.id === id); return c.start + c.duration; };
  const t5 = resolve((await api.info(P5, "json")).timeline), qbg: any = t5.tracks.find((t: any) => t.id === "main")!.clips[1], all5 = t5.tracks.flatMap((t: any) => t.clips);
  const qtext = all5.find((c: any) => c.text === "“Hi”"), qby = all5.find((c: any) => c.text === "— Me"), qmusic: any = t5.tracks.find((t: any) => t.id === "music")!.clips[0];
  check("quote after an until_end clip: the stretched clip ends with the voice (6 s), the quote text, attribution and music start 0.4 s, 1.6 s and 0 s into its background",
    Math.abs(clipEndOf(t5, "bg") - 6) < 1e-3 && Math.abs(qbg.start - 6) < 1e-3 && Math.abs(qtext.start - qbg.start - 0.4) < 1e-6 && Math.abs(qby.start - qbg.start - 1.6) < 1e-6 && Math.abs(qmusic.start - qbg.start) < 1e-6,
    { bg: clipEndOf(t5, "bg"), qbg: qbg.start, text: qtext?.start, by: qby?.start, music: qmusic?.start });
  // snap_to_beats from a clip whose transition in is capped by its length: a new length would move its start (beat time 0), so it is refused
  let n6 = 0;
  const snapFrom = async (bLen: number, beats: number[]) => {
    const P6 = join(tmp, `proj-snap-from-${n6++}`);
    api.create(P6, { preset: "720p" });
    await applyLatest(P6, [{ op: "add_clip", track: "main", src: png, id: "a", duration: 5 }, { op: "add_clip", track: "main", src: png, id: "b", duration: bLen, transition: { type: "crossfade", duration: 1 } }, { op: "add_clip", track: "main", src: png, id: "c", duration: 2 }]);
    try { await applyLatest(P6, [{ op: "snap_to_beats", track: "main", from: "b", beats }]); return "accepted"; } catch (e: any) { return e.code; }
  };
  check("snap_to_beats from: refused when the new length caps the transition into it, or frees it from a cap; accepted when the start stays",
    await snapFrom(2, [0, 0.5, 1]) === "bad_beats" && await snapFrom(0.5, [0, 2, 3]) === "bad_beats" && await snapFrom(2, [0, 1.5, 3]) === "accepted");

  // beats read from an audio path follow the file: a replaced file gives its own beats
  const click = join(m, "click.wav");
  const makeClicks = (period: number) => ff("-f", "lavfi", "-i", `sine=f=1000:d=14,volume='lt(mod(t,${period}),0.05)':eval=frame`, "-ar", "22050", click);
  const firstCut = async (n: number) => {
    const Pn = join(tmp, `snap-${n}`);
    api.create(Pn, { width: 640, height: 360, fps: 30 });
    const { results } = await applyLatest(Pn, [
      { op: "add_clip", track: "main", src: png, id: "a", duration: 3 }, { op: "add_clip", track: "main", src: png, id: "b", duration: 3 },
      { op: "snap_to_beats", track: "main", beats: click, every: 1 }]);
    return results[2].retimed[0].duration as number;
  };
  makeClicks(0.5);
  const d1 = await firstCut(1);
  makeClicks(1);
  const d2 = await firstCut(2);
  check("snap_to_beats re-reads beats after the audio file is replaced", Math.abs(d2 - d1) > 0.2, { d1, d2 });
  { // a path relative to the project folder (as the UI passes an asset's stored path) is found by snap_to_beats as by add_clip, from another working directory
    const Pr = join(tmp, "snap-rel");
    api.create(Pr, { width: 640, height: 360, fps: 30 });
    mkdirSync(join(Pr, "media"), { recursive: true }); copyFileSync(click, join(Pr, "media", "click.wav"));
    const { results } = await applyLatest(Pr, [{ op: "add_clip", track: "main", src: png, duration: 3 }, { op: "add_clip", track: "main", src: png, duration: 3 },
      { op: "snap_to_beats", track: "main", beats: join("media", "click.wav"), every: 1 }]);
    check("snap_to_beats takes an audio path relative to the project folder", process.cwd() !== Pr && Math.abs(results[2].retimed[0].duration - d2) < 1e-6, results[2]);
  }
}

console.log("colour validation and atomic batches");
{
  const Q = join(tmp, "colours-proj");
  api.create(Q, { preset: "720p" });
  const shape = { id: "shape1", type: "shape", shape: "rect", start: 0, duration: 1 };
  const text = { id: "text1", type: "text", text: "Hello", start: 0, duration: 1 };
  const cases: [string, any, string][] = [
    ["shape fill", { ...shape, fill: "notacolor" }, ".fill"],
    ["text color", { ...text, color: "notacolor" }, ".color"],
    ["solid color", { ...shape, type: "color", shape: undefined, color: "notacolor" }, ".color"],
    ...["stroke", "border", "shadow", "glow", "background"].map((key): [string, any, string] =>
      [key, { ...text, [key]: { color: "notacolor" } }, `.${key}.color`]),
    ...["glow", "background", "highlight_color", "highlight_bg"].map((key): [string, any, string] =>
      [key, { ...text, type: "captions", words: [{ text: "Hello", start: 0, end: 1 }], [key]: "notacolor" }, `.${key}`]),
    ...["shape", "text", "color"].map((type): [string, any, string] =>
      [`${type} gradient`, { id: "gradient1", type, text: "Hello", start: 0, duration: 1, gradient: { colors: ["red", "notacolor"] } }, ".gradient.colors[1]"]),
  ];
  for (const [name, clip, suffix] of cases) {
    const t = newTimeline(640, 360, 30);
    t.tracks[0].clips.push(clip);
    const issues = validate(t);
    check(`validate rejects invalid ${name} at its field`, issues.some((i) => i.level === "error" && i.path.endsWith(suffix) && /unknown colour/.test(i.message) && !!i.hint), issues);
  }
  const t = newTimeline(640, 360, 30);
  t.settings.background = "notacolor";
  check("validate rejects invalid canvas background", validate(t).some((i) => i.level === "error" && i.path === "$.settings.background"));
  t.settings.background = "transparent";
  check("validate accepts absent optional colours on an empty timeline", !validate(t).some((i) => i.level === "error"), validate(t));
  t.tracks[0].clips.push({ id: "compound1", type: "compound", start: 0, duration: 1, tracks: [{ id: "nested", kind: "video", clips: [{ ...shape, fill: "notacolor" }] }] });
  check("validate rejects invalid colours inside compounds", validate(t).some((i) => i.level === "error" && i.path.includes("<compound1>") && i.path.endsWith("<shape1>.fill")), validate(t));
  for (const [name, clip] of cases.slice(0, 2)) {
    const { start, ...args } = clip;
    const before = readFileSync(join(Q, "project.json"), "utf8");
    let error: any;
    try { await applyLatest(Q, [{ op: "add_clip", track: "overlay", ...args, at: start }]); } catch (e) { error = e; }
    check(`ops batch rejects invalid ${name} without saving`, error?.code === "validation_failed" && readFileSync(join(Q, "project.json"), "utf8") === before, error?.details);
  }
  const valid = await applyLatest(Q, [
    { op: "add_clip", track: "overlay", id: shape.id, type: "shape", shape: "rect", duration: 1, fill: "#f08a", stroke: { color: "rgba(1,2,3,0.5)", width: 2 } },
    { op: "add_clip", track: "text", id: text.id, text: "Hello", duration: 1, color: "white", background: "#12345678", glow: { color: "rgb(1,2,3)" }, gradient: { colors: ["red", "#aabbcc"] } },
  ]);
  check("valid colours pass ops batch and validate", valid.errors === 0 && (await api.validate(Q)).valid === true, valid);
}

console.log("op arguments, documented ranges, undo steps");
{
  const Q = join(tmp, "args-proj");
  api.create(Q, { preset: "720p" });
  await applyLatest(Q, [{ op: "add_clip", track: "main", src: join(m, "a.mp4"), duration: 3, id: "c1" }, { op: "add_clip", track: "main", type: "color", color: "#404040", duration: 3, id: "c2" }]);
  const err = (o: any, dryRun = true): Promise<any> => applyLatest(Q, [o], { dryRun }).then(() => ({}), (e: any) => e);
  // [label, op with the misspelled key, the misspelled key, the name the hint must give]
  const typos: [string, any, string, string][] = [
    ["add_marker", { op: "add_marker", t: 2, lable: "x" }, "lable", "label"], ["trim_clip", { op: "trim_clip", id: "c1", trim_strt: 0.5 }, "trim_strt", "trim_start"],
    ["freeze_frame", { op: "freeze_frame", id: "c1", at: 1, duraton: 1 }, "duraton", "duration"], ["set_settings", { op: "set_settings", preset: "reels", fsp: 24 }, "fsp", "fps"],
    ["add_effect", { op: "add_effect", type: "grain", intesity: 0.9 }, "intesity", "intensity"], ["snap_to_beats", { op: "snap_to_beats", track: "main", beats: [0, 1, 2], evry: 2 }, "evry", "every"],
    ["move_clip", { op: "move_clip", id: "c2", idx: 0 }, "idx", "index"], ["add_sequence", { op: "add_sequence", items: [], defualts: {} }, "defualts", "defaults"],
    ["add_clip, type inferred", { op: "add_clip", track: "main", scr: "x.mp4" }, "scr", "src"], ["add_clip, type given", { op: "add_clip", type: "video", track: "main", scr: "x.mp4" }, "scr", "src"],
    ["update_clip", { op: "update_clip", id: "c1", opacty: 0.5 }, "opacty", "opacity"], ["split_clip", { op: "split_clip", id: "c1", att: 0.5 }, "att", "at"],
    ["apply_template", { op: "apply_template", name: "quote", text: "hi", auther: "x" }, "auther", "author"],
  ];
  for (const [label, o, key, good] of typos) {
    const e = await err(o);
    check(`a misspelled argument is refused: ${label} ${key} -> ${good}`, e.code === "bad_arg" && e.message.includes(`'${key}'`) && e.hint === `did you mean '${good}'?` && e.path === `ops[0](${o.op}).${key}`, { code: e.code, message: e.message, hint: e.hint, path: e.path });
  }
  const gap = await err({ op: "split_clip", id: "c1", at: 2, gap: 1 });
  check("an argument with no near name is refused and the allowed names are listed", gap.code === "bad_arg" && gap.hint === "allowed: id, at" && gap.path === "ops[0](split_clip).gap", gap);
  const under = await err({ op: "add_track", id: "t9", _note: "x" });
  check("add_track does not save a _ key, so it is refused like any other unknown argument", under.code === "bad_arg" && under.path === "ops[0](add_track)._note", under);
  const seq = await err({ op: "add_sequence", items: [{ type: "color", color: "#111" }, { type: "color", color: "#222", duraton: 1 }] });
  const dflt = await err({ op: "add_sequence", items: [{ type: "color", color: "#111" }], defaults: { duraton: 1 } });
  check("add_sequence names where an unknown key is: items[1] (0-based) or defaults", seq.code === "bad_arg" && seq.path === "ops[0](add_sequence).items[1].duraton" && dflt.code === "bad_arg" && dflt.path === "ops[0](add_sequence).defaults.duraton", { seq: seq.path, dflt: dflt.path });
  const none = await err({ op: "add_clip", track: "main" });
  check("add_clip with nothing to infer a type from says what it needs", none.code === "missing_type" && /src, asset, text/.test(none.message), none);
  check("a declared alias form is accepted: move_clip index, after and before", (await Promise.all([{ index: 0 }, { after: "c1" }, { before: "c1" }].map((x) => err({ op: "move_clip", id: "c2", ...x })))).every((e) => e.code === undefined));
  check("a clip's own effects entry is checked against the effect's params", (await err({ op: "update_clip", id: "c1", effects: [{ type: "grain", intesity: 1 }] })).details?.issues?.[0]?.hint === "did you mean 'intensity'?");

  const ranges: [string, any][] = [["opacity 5", { opacity: 5 }], ["opacity -1", { opacity: -1 }], ["fade_in -2", { fade_in: -2 }], ["scale 0", { scale: 0 }], ["scale -1", { scale: -1 }], ["radius -5", { radius: -5 }], ["volume 99", { volume: 99 }],
    ["an opacity keyframe 2", { keyframes: { opacity: [[0, 0], [1, 2]] } }], ["a scale keyframe -1", { keyframes: { scale: [[0, 1], [1, -1]] } }]];
  for (const [name, patch] of ranges) {
    const e = await err({ op: "update_clip", id: "c1", set: patch });
    check(`a value outside its documented range is refused at apply: ${name}`, e.code === "validation_failed" && /^\$\.tracks.*\.(opacity|fade_in|scale|radius|volume|keyframes\.opacity)$/.test(e.details?.issues?.[0]?.path ?? ""), { code: e.code, issues: e.details?.issues });
  }
  const text = (weight: unknown) => err({ op: "add_clip", track: "text", text: "hi", weight });
  check("a numeric string weight is checked against the same range as a number", (await text("950")).details?.issues?.[0]?.path?.endsWith(".weight") && (await text(950)).details?.issues?.[0]?.path?.endsWith(".weight")
    && (await text("700")).code === undefined && (await text("bold")).code === undefined);
  const colours: [string, any, string][] = [["an rgb() stop with a channel missing", { op: "add_clip", track: "overlay", type: "shape", shape: "rect", duration: 1, gradient: { colors: ["#fff", "rgb(255,0)"] } }, ".gradient.colors[1]"],
    ["an rgba() with an alpha that is not a number", { op: "add_clip", track: "text", text: "hi", color: "rgba(1,2,3,half)" }, ".color"],
    ["an rgb() with an empty channel", { op: "add_clip", track: "text", text: "hi", color: "rgb(1,,3)" }, ".color"]];
  for (const [name, o, end] of colours) {
    const e = await err(o), is = e.details?.issues?.[0];
    check(`an rgb() colour needs 3 or 4 numbers: ${name} is refused at apply`, e.code === "validation_failed" && is?.path?.endsWith(end) && /unknown colour/.test(is.message), { code: e.code, issues: e.details?.issues });
  }
  check("an rgb() channel or rgba() alpha may be a percentage, as in CSS", JSON.stringify([parseColor("rgba(0,0,0,0%)"), parseColor("rgba(100%,0%,50%,50%)")]) === JSON.stringify([[0, 0, 0, 0], [255, 0, 128, 128]])
    && (await err({ op: "set_settings", background: "rgba(0,0,0,0%)" })).code === undefined, [parseColor("rgba(0,0,0,0%)"), parseColor("rgba(100%,0%,50%,50%)")]);
  check("a value at the edge of its range is accepted: opacity 0 and 1, volume 4, scale_x -1 (a mirror), a scale keyframe of 0 (pop-in)", (await Promise.all([{ opacity: 1 }, { opacity: 0 }, { volume: 4 }, { scale_x: -1 }, { keyframes: { scale: [[0, 0], [0.3, 1]] } }].map((patch) => err({ op: "update_clip", id: "c1", set: patch })))).every((e) => e.code === undefined));

  const both = await err({ op: "update_clip", id: "c1", set: { reverse: true, loop: true } }), pair = both.details?.issues?.[0];
  check("a clip with reverse and loop both set is a validation error that says to set one", both.code === "validation_failed" && pair?.level === "error" && pair.path.endsWith(".loop") && /reverse/.test(pair.message) && /one of/.test(pair.hint), { code: both.code, issues: both.details?.issues });
  const RL = join(tmp, "revloop-proj");
  api.create(RL, { preset: "720p" });
  await applyLatest(RL, [{ op: "add_clip", track: "main", src: join(m, "a.mp4"), duration: 3, id: "r1", reverse: true }]);
  const rlBefore = readFileSync(join(RL, "project.json"), "utf8"), rlRej = await applyLatest(RL, [{ op: "update_clip", id: "r1", set: { loop: true } }]).catch((e: any) => e);
  check("a batch that sets loop on a reversed clip is rejected whole and the project file is unchanged", rlRej.code === "validation_failed" && readFileSync(join(RL, "project.json"), "utf8") === rlBefore, { code: rlRej.code });

  const pop = join(tmp, "pop-proj");
  api.create(pop, { preset: "720p" });
  await applyLatest(pop, [{ op: "add_clip", track: "main", type: "color", color: "#336699", duration: 2, id: "p1", keyframes: { scale: [[0, 0], [0.3, 1]] } }]).catch(() => {}); // refused: the row below fails, the later rows still run
  const popFrame: any = await api.frame(pop, 0, { out: join(tmp, "pop0.png"), scale: 0.25 }).catch((e: any) => e);
  check("a pop-in scale keyframe (0 -> 1) validates and its t=0 frame renders", (await api.validate(pop)).valid && popFrame.ok !== false && popFrame.code === undefined, popFrame);

  const hist = join(tmp, "hist-proj");
  let hrev = api.create(hist, { preset: "720p" }).revision;
  for (const label of ["a", "b"]) hrev = (await api.apply(hist, [{ op: "add_marker", t: 1, label }], { revision: hrev })).revision;
  for (const n of [0, -1, 1.5]) check(`redo steps ${n} is bad_value`, (await Promise.resolve().then(() => api.redo(hist, n, hrev)).then(() => ({}), (e: any) => e)).code === "bad_value");
  const u: any = await Promise.resolve().then(() => api.undo(hist, 5, hrev)).catch((e: any) => e);
  check("undo 5 with 2 available reports 5 requested and 2 done", u.requested === 5 && u.done === 2 && u.undone.length === 2, u);
  const r: any = await Promise.resolve().then(() => api.redo(hist, 1, u.revision)).catch((e: any) => e);
  check("redo reports the steps requested and done", r.requested === 1 && r.done === 1, r);

  // who made each change: recorded by apply, kept when an entry moves between the stacks, and who moved it is recorded too
  const real = await import("../src/api.ts"); // no default author here, unlike ./author-api.ts
  const ha = join(tmp, "author-proj"), same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // history() as listed, with each entry's stored time checked as a clock value and left out of the comparison (it is the wall clock)
  const listed = () => { const h: any = api.history(ha), timed = [...h.undo, ...h.redo].every((e: any) => typeof e.time === "number"), drop = (l: any[]) => l.map(({ time: _t, ...e }: any) => e); return timed ? { ...h, undo: drop(h.undo), redo: drop(h.redo) } : h; };
  const hmade = api.create(ha, { preset: "720p" });
  const a1 = await api.apply(ha, [{ op: "add_marker", t: 1, label: "m1" }], { label: "one", author: "alice", revision: hmade.revision });
  const a2 = await api.apply(ha, [{ op: "add_marker", t: 2, label: "m2" }], { label: "two", author: "bob", revision: a1.revision });
  check("history lists each entry's label, author and the revision of the state it holds, oldest first, and how many each stack holds", same(listed(), { undo: [{ label: "one", author: "alice", revision: 0 }, { label: "two", author: "bob", revision: 1 }], redo: [], total: { undo: 2, redo: 0 }, cap: MAX_HISTORY }), api.history(ha));
  const un2: any = await api.undo(ha, 2, a2.revision, "carol");
  check("undo reports each entry's author and who undid it", same(un2.undone, [{ label: "two", author: "bob", movedBy: "carol" }, { label: "one", author: "alice", movedBy: "carol" }]), un2);
  check("the redo stack keeps the authors and the mover", same(listed(), { undo: [], redo: [{ label: "two", author: "bob", movedBy: "carol", revision: 2 }, { label: "one", author: "alice", movedBy: "carol", revision: 3 }], total: { undo: 0, redo: 2 }, cap: MAX_HISTORY }), api.history(ha));
  const re2: any = await api.redo(ha, 1, un2.revision, "dave");
  check("redo reports the author and its own mover, and the entry moves back with both", same(re2.redone, [{ label: "one", author: "alice", movedBy: "dave" }])
    && same(listed(), { undo: [{ label: "one", author: "alice", movedBy: "dave", revision: 4 }], redo: [{ label: "two", author: "bob", movedBy: "carol", revision: 2 }], total: { undo: 1, redo: 1 }, cap: MAX_HISTORY }), { re2, h: api.history(ha) });
  const before = readFileSync(join(ha, "project.json"), "utf8"), count = () => readdirSync(join(ha, ".agentcut", "history", "undo")).length, n0 = count();
  const refused = async (what: string, f: () => unknown, code: string) => {
    const e: any = await Promise.resolve().then(f).then(() => ({}), (x: any) => x);
    check(`${what} is ${code}, nothing is saved`, e.code === code && !!e.hint && readFileSync(join(ha, "project.json"), "utf8") === before && count() === n0 && same(api.history(ha).redo.map((x) => x.label), ["two"]), { code: e.code, message: e.message });
  };
  const mark = [{ op: "add_marker", t: 3, label: "m3" }];
  await refused("the real api.apply with no author", () => real.apply(ha, mark, { revision: re2.revision }), "missing_author");
  await refused("the real api.undo with no author", () => real.undo(ha, 1, re2.revision), "missing_author");
  await refused("the real api.redo with no author", () => real.redo(ha, 1, re2.revision), "missing_author");
  await refused("an author of 65 characters", () => api.apply(ha, mark, { author: "x".repeat(65), revision: re2.revision }), "bad_author");
  await refused("an author with markup characters", () => api.apply(ha, mark, { author: "<b>x</b>", revision: re2.revision }), "bad_author");
  await refused("an author with a leading space", () => api.undo(ha, 1, re2.revision, " x"), "bad_author");
  const a64 = await api.apply(ha, mark, { author: "x".repeat(64), revision: re2.revision });
  check("an author of exactly 64 characters is accepted", !!a64.ok);
  // an entry written before the field existed
  const undoDir = join(ha, ".agentcut", "history", "undo"), file = join(undoDir, readdirSync(undoDir).sort()[0]), raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.author; delete raw.movedBy;
  writeFileSync(file, JSON.stringify(raw));
  check("an entry without an author field reads as unknown in history", api.history(ha).undo[0].author === "unknown" && api.history(ha).undo[0].label === "one", api.history(ha));
  const old: any = await api.undo(ha, 2, a64.revision, "erin");
  check("undo of entries including one without an author reports it as unknown", same(old.undone.map((x: any) => x.author), ["x".repeat(64), "unknown"]) && old.undone.every((x: any) => x.movedBy === "erin"), old);
  const redoDir = join(ha, ".agentcut", "history", "redo"), newest = join(redoDir, readdirSync(redoDir).sort().pop()!), moved = JSON.parse(readFileSync(newest, "utf8"));
  check("the entry that was unknown keeps that word when it moves", moved.author === "unknown" && moved.movedBy === "erin", moved);
  writeFileSync(newest, JSON.stringify({ ...moved, author: "<b>x</b>" }));
  const hb: any = await Promise.resolve().then(() => api.history(ha)).then(() => ({}), (x: any) => x);
  check("a stored author that is not plain text is a named error, never shown", hb.code === "bad_json" && /invalid author/.test(hb.message) && !!hb.hint, { code: hb.code, message: hb.message });
  const nfd = "Trí Nguyễn"; // Vietnamese with combining marks (NFD)
  const nfdRun: any = await api.apply(ha, mark, { author: nfd, revision: old.revision }).catch((e: any) => e);
  check("an author with combining marks is accepted and kept as given", nfdRun.ok === true && api.history(ha).undo.at(-1)?.author === nfd, { code: nfdRun.code, message: nfdRun.message });
}

console.log("validity + render");
const inf = (await api.info(P));
check("timeline valid", inf.errors === 0, inf.issues);
const out = join(P, "renders", "jcut.mp4");
const rr: any = await api.render(P, { draft: true, sheet: false, out, end: 4 });
check("draft render", rr.frames > 0, rr);
const pr: any = (await api.probe(out));
check("render has audio", pr.has_audio && near(pr.duration, 4, 0.15), pr);
// B's 660 Hz tone starts in the J-cut lead (2.0..2.5), under A's 440 Hz, before B's picture (2.5)
const tone = (ss: number) => {
  const x = spawnSync("ffmpeg", ["-v", "info", "-nostdin", "-ss", String(ss), "-t", "0.3", "-i", out, "-af", "bandpass=f=660:width_type=q:w=20,volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(x.stderr)?.[1] ?? -99);
};
const [before, lead] = [tone(1.4), tone(2.1)];
check("B's audio is heard in the J-cut lead", lead - before > 12, { before, lead });

console.log("empty batch, source-length wording, sub-frame clips, odd canvas draft size");
{
  const E = join(tmp, "empty-proj");
  api.create(E, { preset: "720p" });
  await applyLatest(E, [{ op: "add_marker", t: 1, label: "a" }]);
  const eb = await applyLatest(E, [{ op: "add_marker", t: 2, label: "b" }]);
  const eu = await api.undo(E, 1, eb.revision); // redo holds one entry
  const loaded = (await applyLatest(E, [], { dryRun: true })) as any;
  const empty: any = await applyLatest(E, []);
  check("an empty batch keeps the revision and returns no results", empty.ok && empty.revision === loaded.revision && empty.results.length === 0, { empty, loaded });
  const rd: any = await Promise.resolve().then(() => api.redo(E, 5, eu.revision)).catch((e: any) => e);
  const ud: any = await Promise.resolve().then(() => api.undo(E, 5, rd.revision)).catch((e: any) => e);
  check("an empty batch keeps the redo stack and adds no undo entry", rd.done === 1 && ud.done === 2, { rd, ud });
  const stale = await api.apply(E, [], { revision: 0 }).then(() => ({}), (e: any) => e);
  check("an empty batch with a stale revision is a conflict", stale.code === "conflict", stale);

  const base = () => { const t = newTimeline(640, 360, 30); t.assets = { au: { path: "x.wav", kind: "audio", duration: 2 }, vi: { path: "x.mp4", kind: "video", duration: 2, ...VF } } as any; return t; };
  const w = (t: any) => validate(t).filter((i: any) => i.level === "warning");
  const longer = base();
  longer.tracks = [{ id: "a", kind: "audio", clips: [{ id: "ac", type: "audio", asset: "au", start: 0, duration: 5, in: 0.5, speed: 1.5 }] }, { id: "v", kind: "video", clips: [{ id: "vc", type: "video", asset: "vi", start: 0, duration: 5 }] }] as any;
  const src = w(longer).filter((i: any) => /of source/.test(i.message));
  const am = src.find((i: any) => /<ac>/.test(i.path))?.message ?? "", vm = src.find((i: any) => /<vc>/.test(i.path))?.message ?? "";
  check("an audio clip longer than its source says when the sound ends; a video clip keeps the held-frame wording", /sound ends at 1\.00s into the clip and is silent after that/.test(am) && !/last frame/.test(am) && /the last frame is held/.test(vm), { am, vm });

  const tiny = base();
  tiny.tracks = [{ id: "v", kind: "video", clips: [{ id: "tv", type: "video", asset: "vi", start: 0, duration: 0.01 }, { id: "tt", type: "text", text: "x", start: 1, duration: 0.01 } ] },
    { id: "a", kind: "audio", clips: [{ id: "ta", type: "audio", asset: "au", start: 0, duration: 0.01 }] }] as any;
  const sub = w(tiny).filter((i: any) => /shorter than one frame/.test(i.message)).map((i: any) => /<(\w+)>/.exec(i.path)?.[1]);
  check("a video or text clip under one frame warns by id; an audio clip does not", sub.length === 2 && sub.includes("tv") && sub.includes("tt"), sub);

  const pastEnd = base();
  pastEnd.tracks = [{ id: "a", kind: "audio", clips: [{ id: "pe", type: "audio", asset: "au", start: 0, duration: 1, in: 3 }] }] as any;
  const pe = w(pastEnd).find((i: any) => /<pe>/.test(i.path) && /of source/.test(i.message))?.message ?? "";
  check("an audio clip whose 'in' is past the source end says the clip is silent, with no negative time", /the clip is silent/.test(pe) && !/-\d/.test(pe.split("; ")[1] ?? "-"), pe);

  { // a hint offers loop only where validate accepts it on every clip the hint is given for
    const mk = (clips: any[], extra: any = {}) => { const t = base(); t.assets.va = { path: "x.mp4", kind: "video", duration: 2, has_audio: true, ...VF, ...extra }; t.tracks[0].clips = clips; return t; };
    const vid = (o: any = {}) => ({ id: "y", type: "video", asset: "va", in: 0, duration: 2, ...o });
    const refusedHint = async (t: any, ops: any[]) => { try { (await applyOps(null as any, t, ops)); return "no error"; } catch (e: any) { return e.code === "out_of_range" ? String(e.hint) : `${e.code}: ${e.message}`; } };
    const warnHint = (t: any) => String(w(t).find((i: any) => /of source/.test(i.message))?.hint);
    const slip = [{ op: "slip_clip", id: "y", by: 1 }], lcut = [{ op: "l_cut", id: "y", seconds: 1 }];
    const reversedSound = (await applyOps(null as any, mk([vid()]), [{ op: "detach_audio", id: "y" }, { op: "update_clip", id: "aud1", set: { reverse: true } }]))[0]; // an op builds the state: the picture plays forward, its detached sound backwards
    // loop lifts only the source end: it is offered when the upper bound tripped and the lower did not (a clip longer than its source trips the upper bound alone at by -0.5, both at by -2)
    const longer = mk([vid({ in: 1, duration: 5 })]), slipBy = (by: number) => [{ op: "slip_clip", id: "y", by }];
    check("slip_clip past the source end offers loop on a forward clip, and not on a reversed one, nor when the in-point would pass 0",
      /set loop: true/.test((await refusedHint(mk([vid()]), slip))) && /^no slip fits/.test((await refusedHint(mk([vid({ reverse: true })]), slip))) && !/loop/.test((await refusedHint(mk([vid({ reverse: true })]), slip)))
      && /^no slip fits/.test((await refusedHint(mk([vid()]), slipBy(-1)))) && !/loop/.test((await refusedHint(mk([vid()]), slipBy(-1))))
      && /set loop: true/.test((await refusedHint(longer, slipBy(-0.5)))) && /^no slip fits/.test((await refusedHint(longer, slipBy(-2)))) && !/loop/.test((await refusedHint(longer, slipBy(-2)))),
      [(await refusedHint(mk([vid()]), slipBy(-1))), (await refusedHint(longer, slipBy(-0.5))), (await refusedHint(longer, slipBy(-2)))]);
    check("  nor when only its detached sound is reversed, nor on a source whose format cannot loop", !/loop/.test((await refusedHint(reversedSound, slip))) && /^no slip fits/.test((await refusedHint(reversedSound, slip))) && !/loop/.test((await refusedHint(mk([vid()], { format: "mpegts", key_gap: 1 }), slip))));
    // a hint prints "allowed by: a .. b" only when a non-zero amount fits (a < b, or a = b off zero); a clip longer than its source says so even where loop is offered
    const shown = [(await refusedHint(mk([vid({ duration: 1 })]), slipBy(1.5))), (await refusedHint(mk([vid({ in: 1, duration: 1 })]), slipBy(-2)))];
    const range = (h: string) => /allowed by: (-?[\d.]+) \.\. (-?[\d.]+) s/.exec(h)?.slice(1).map(Number);
    check("slip_clip prints 'allowed by' only for a range that holds an amount; a clip longer than its source, offered loop, says no slip fits",
      shown.every((h) => { const r = range(h); return !!r && r[0] <= r[1] && (r[0] < r[1] || r[0] !== 0); }) && /^no slip fits/.test((await refusedHint(longer, slipBy(-0.5)))), { shown, longer: (await refusedHint(longer, slipBy(-0.5))) });
    // the roll and the slide share the one print: two clips with no spare source say "no by fits", a pair with room still print their range
    const pair = (a: any, b: any) => mk([vid({ id: "L", ...a }), vid({ id: "R", ...b })]), roll = [{ op: "roll_edit", id: "L", by: 0.5 }];
    const slid = (await refusedHint(mk([vid({ id: "A", in: 1, duration: 5 }), vid({ id: "M", in: 1, duration: 1 }), vid({ id: "N", in: 1, duration: 1 })]), [{ op: "slide_clip", id: "M", by: 0.5 }]));
    check("roll_edit and slide_clip say 'no by fits' when a clip is longer than its source, or the pair has no spare source, and print their range when there is one",
      [(await refusedHint(pair({ in: 1, duration: 5 }, { in: 1, duration: 1 }), roll)), (await refusedHint(pair({}, {}), roll)), slid].every((h) => /^no by fits/.test(h) && !range(h))
      && range((await refusedHint(pair({ in: 0.5, duration: 1 }, { in: 0.5, duration: 1 }), [{ op: "roll_edit", id: "L", by: 3 }])))?.join() === "-0.5,0.5", [(await refusedHint(pair({ in: 1, duration: 5 }, { in: 1, duration: 1 }), roll)), (await refusedHint(pair({}, {}), roll)), slid]);
    // a clip's loop flag is its own, so the hint names every clip it must be set on; following it (loop on each named clip, the same op again) must pass
    const det = (await applyOps(null as any, mk([vid()]), [{ op: "detach_audio", id: "y" }]))[0], two = (await applyOps(null as any, det, [{ op: "split_clip", id: "aud1", at: 1 }]))[0];
    const named = (h: string) => [...h.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    const follows = async (t: any, ops: any[], ids: string[], cure = (id: string): any => ({ op: "update_clip", id, set: { loop: true } })) => { try { (await applyOps(null as any, structuredClone(t), [...ids.map(cure), ...ops])); return true; } catch { return false; } };
    const slipNamed = await Promise.all([det, two].map(async (t) => named((await refusedHint(t, slip)))));
    const yLooped = (await applyOps(null as any, det, [{ op: "update_clip", id: "y", set: { loop: true } }]))[0];
    check("slip_clip on a video with detached audio names the video and each piece to set loop on (one piece or two), and setting loop on those clips lets the same slip pass; a clip with loop is not named again",
      slipNamed[0].join() === "y,aud1" && slipNamed[1].join() === "y,aud1,aud2" && (await follows(det, slip, slipNamed[0])) && (await follows(two, slip, slipNamed[1])) && named((await refusedHint(yLooped, slip))).join() === "aud1" && /on 'aud1' \(/.test((await refusedHint(yLooped, slip))) && /on each of 'y', 'aud1' \(/.test((await refusedHint(det, slip))), [slipNamed, (await refusedHint(yLooped, slip))]);
    // trim_clip leaves a reversed picture's audio alone, so on a reversed video with detached audio the trim cure also names each clip; a lone clip, or a forward video whose audio follows the trim, keeps the plain text
    const revDet = (await applyOps(null as any, mk([vid({ reverse: true })]), [{ op: "detach_audio", id: "y" }]))[0], revHint = (await refusedHint(revDet, slipBy(-0.5))), revNamed = named(revHint);
    const trimEnd = (id: string): any => ({ op: "trim_clip", id, trim_end: 0.5 }), trimStart = (id: string): any => ({ op: "trim_clip", id, trim_start: 1 });
    // each trim end opens one bound: a forward clip's trim_end opens the later source (by > 0) and its trim_start the earlier (by < 0); a reversed clip is the other way round
    const revUp = (await refusedHint(revDet, slip));
    // where the audio sits against the picture after ops: lead = audio start - picture start, tail = audio end - picture end, dev = largest difference of the source time they play at the same timeline time (Infinity: they do not overlap)
    const after = async (t: any, ops: any[], aud = "aud1", pic = "y") => {
      try {
        const all = (await applyOps(null as any, structuredClone(t), ops))[0].tracks.flatMap((x: any) => x.clips), p = all.find((c: any) => c.id === pic), a = all.find((c: any) => c.id === aud);
        const src = (c: any, s: number) => c.reverse ? c.in + c.duration - (s - c.start) : c.in + (s - c.start), lo = Math.max(p.start, a.start), hi = Math.min(p.start + p.duration, a.start + a.duration);
        return JSON.stringify({ lead: +(a.start - p.start).toFixed(3), tail: +(a.start + a.duration - p.start - p.duration).toFixed(3), dev: hi > lo ? +Math.max(...[0, 0.5, 1].map((k) => Math.abs(src(a, lo + (hi - lo) * k) - src(p, lo + (hi - lo) * k)))).toFixed(3) : "apart" });
      } catch (e: any) { return `refused ${e.code}`; }
    };
    const inLine = (lead: number, tail: number) => JSON.stringify({ lead, tail, dev: 0 });
    const shorten = (id: string, by: number, d: number): any => ({ op: "trim_clip", id, duration: d - by }); // the audio's share of a trim_start on a reversed video: its head, with no move
    const detachY = async (t: any) => (await applyOps(null as any, t, [{ op: "detach_audio", id: "y" }]))[0];
    const revBoth = (await detachY(mk([vid({ reverse: true, duration: 5 })])));
    const manyAudio = async (t: any, at: number) => (await applyOps(null as any, (await detachY(t)), [{ op: "split_clip", id: "aud1", at }]))[0];
    const slipMany = [(await refusedHint((await manyAudio(mk([vid()]), 1)), slip)), (await refusedHint((await manyAudio(mk([vid({ reverse: true })]), 1)), slip)), (await refusedHint((await manyAudio(mk([vid({ reverse: true })]), 1)), slipBy(-0.5)))];
    // a piece that plays the other way round from its video (an op on the audio alone builds it): the hints name no trim cure (the one a Phase-1 probe found for the mirror's low bound is refused); a length rule the video's trim does not reach is cleared first
    const setAud = async (t: any, set: any) => (await applyOps(null as any, t, [{ op: "update_clip", id: "aud1", set }]))[0], mirror = (await setAud(revDet, { reverse: false })); // reversedSound is the picture forwards and the sound backwards; the mirror is the other way round
    const withZ = (t: any) => { t.tracks.find((x: any) => x.id === "voice").clips.push({ id: "z", type: "audio", asset: "au", start: 0, duration: 2 }); return t; };
    const mdZ = (await setAud(withZ((await detachY(mk([vid()])))), { match_duration: "z" })), mdRev = (await setAud(revDet, { match_duration: true })), mdY = (await setAud((await detachY(mk([vid()]))), { match_duration: true }));
    const clearMd: any = { op: "update_clip", id: "aud1", match_duration: null }, mdHints = [(await refusedHint(mdZ, slipBy(0.5))), (await refusedHint(mdRev, slipBy(-0.5))), (await refusedHint(mdY, slipBy(0.5))), (await refusedHint(mdY, slipBy(-0.5)))];
    const slipPieces = (
      /^no slip fits: the clip or its audio has no spare source to slide over \('aud1' plays backwards but 'y' plays forwards, so no trim cure is named\)$/.test((await refusedHint(reversedSound, slip)))
      && /\('aud1' plays forwards but 'y' plays backwards, so no trim cure is named\)$/.test((await refusedHint(mirror, slipBy(-0.5)))) && (await after(mirror, [trimEnd("y"), trimEnd("aud1"), ...slipBy(-0.5)])) === "refused out_of_range"
      && /\(update_clip id=aud1 match_duration=null first, then trim_clip trim_end; or set loop: true on each of 'y', 'aud1' /.test(mdHints[0]) && (await after(mdZ, [clearMd, trimEnd("y"), ...slipBy(0.5)])) === inLine(0, 0) && (await after(mdZ, [trimEnd("y"), ...slipBy(0.5)])) === "refused out_of_range"
      && /\(update_clip id=aud1 match_duration=null first, then trim_clip trim_end, on each of 'y', 'aud1' /.test(mdHints[1]) && (await after(mdRev, [clearMd, trimEnd("y"), trimEnd("aud1"), ...slipBy(-0.5)])) === inLine(0, 0) && (await after(mdRev, [trimEnd("y"), trimEnd("aud1"), ...slipBy(-0.5)])) === "refused computed_duration"
      && /\(trim_clip trim_end first; or set loop: true on each of 'y', 'aud1' /.test(mdHints[2]) && (await after(mdY, [trimEnd("y"), ...slipBy(0.5)])) === inLine(0, 0)
      && /over \(update_clip id=aud1 match_duration=null first, then trim_clip trim_start\)$/.test(mdHints[3]) && (await after(mdY, [clearMd, trimStart("y"), ...slipBy(-0.5)])) === inLine(0, 0) && (await after(mdY, [trimStart("y"), ...slipBy(-0.5)])) === "refused out_of_range");
    check("slip_clip on a reversed video with detached audio says the clip or its audio has no spare source, names each clip and the end to trim from the bound that tripped, and trimming those clips lets the same slip pass; a lone clip keeps the plain text; a piece that plays the other way round from its video gets no trim, and a computed length is cleared first where the video's trim does not reach it",
      /^no slip fits: the clip or its audio /.test(revHint) && revNamed.join() === "y,aud1" && /trim_clip trim_end first/.test(revHint) && (await follows(revDet, slipBy(-0.5), revNamed, trimEnd)) && !(await follows(revDet, slipBy(-0.5), ["y"], trimEnd))
      && /trim_clip trim_start on 'y' first, then shorten 'aud1' by the same amount/.test(revUp) && !(await follows(revDet, slip, ["y", "aud1"], trimEnd))
      && (await after(revDet, [trimStart("y"), shorten("aud1", 1, 2), ...slip])) === inLine(0, 0) // the audio stays with the picture: trim_start on both would leave it 1 s late
      && /\(trim_clip trim_end first, on each of 'y', 'aud1' \([^)]*\); and trim_clip trim_start on 'y' first, then shorten 'aud1'/.test((await refusedHint(revBoth, slipBy(-2))))
      && /\(trim_clip trim_end first\)$/.test((await refusedHint(mk([vid({ reverse: true })]), slipBy(-0.5)))) && /^no slip fits: the clip has no spare source/.test((await refusedHint(mk([vid({ reverse: true })]), slip))) && /\(trim_clip trim_end first; or set loop: true on 'aud1' \(/.test((await refusedHint(yLooped, slip)))
      && /trim_clip trim_start first/.test((await refusedHint(mk([vid()]), slipBy(-1)))) && /trim_clip trim_start and trim_end first/.test((await refusedHint(longer, slipBy(-2))))
      && slipMany.every((h) => /^no slip fits: the clip or its audio has no spare source to slide over \(it has 2 audio clips, which no trim_clip keeps in line/.test(h) && !/trim_clip trim_(start|end)/.test(h)) && /set loop: true on each of 'y', 'aud1', 'aud2'/.test(slipMany[0]) && slipPieces,
      [revHint, revUp, (await refusedHint(yLooped, slip)), (await refusedHint(mk([vid()]), slipBy(-1))), (await refusedHint(longer, slipBy(-2))), (await refusedHint(revBoth, slipBy(-2))), slipMany, (await refusedHint(reversedSound, slip)), (await refusedHint(mirror, slipBy(-0.5))), mdHints]);
    const lcutName = async (t: any) => named((await refusedHint(t, lcut)).split("set loop")[1] ?? ""), lcutNamed = (await lcutName(det)), linked = mk([vid({ in: 1, duration: 1 })]); // the audio clip an l_cut makes is thrown away with its refused batch: there the video is the clip to set
    check("l_cut out of range offers loop on a forward clip, and not on a reversed one", /or set loop/.test((await refusedHint(mk([vid({ in: 1, duration: 1 })]), lcut))) && /trim_end/.test((await refusedHint(mk([vid({ reverse: true, duration: 1 })]), lcut))) && !/loop/.test((await refusedHint(mk([vid({ reverse: true, duration: 1 })]), lcut))));
    // trim_clip leaves a reversed picture's audio alone, so on such a video with detached audio the trim cure names each clip; trimming the video alone is refused again
    const cured = (h: string) => named(h.replace(/^[^;:]*[;:]/, "")); // the clip ids of the cure: the lead-in holds an apostrophe that `named` would read as a quote
    const lcutRev = (await refusedHint(revDet, lcut));
    const tsFmt = { format: "mpegts", key_gap: 1 }, tsDet = (await applyOps(null as any, mk([vid()], tsFmt), [{ op: "detach_audio", id: "y" }]))[0], tsLinked = mk([vid({ in: 1, duration: 1 })], tsFmt), tsLooped = (await (async () => { try { return (await applyOps(null as any, tsDet, [{ op: "update_clip", id: "aud1", set: { loop: true } }, ...lcut]))[0]; } catch { return null; } })()); // a format that cannot loop refuses loop on the picture only: its detached sound loops
    check("l_cut names the audio clip to set loop on when the video already has one, the video when the l_cut would make the audio, and setting the named clip lets the same l_cut pass, also where the video's format cannot loop but its detached sound can; on a reversed video with detached audio it names each clip to trim",
      lcutNamed.join() === "aud1" && (await follows(det, lcut, lcutNamed)) && (await lcutName(linked)).join() === "y" && (await follows(linked, lcut, (await lcutName(linked))))
      && (await lcutName(tsDet)).join() === "aud1" && (await follows(tsDet, lcut, (await lcutName(tsDet)))) && !!tsLooped && validate(tsLooped).every((i: any) => i.level !== "error") && /trim_end/.test((await refusedHint(tsLinked, lcut))) && !/loop/.test((await refusedHint(tsLinked, lcut)))
      && /^an L-cut needs source after the clip's out-point; trim_clip trim_end first/.test(lcutRev) && cured(lcutRev).join() === "y,aud1" && cured((await refusedHint(revDet, [{ op: "l_cut", id: "aud1", seconds: 1 }]))).join() === "y,aud1"
      && (await after(revDet, [trimEnd("y"), trimEnd("aud1"), { op: "l_cut", id: "y", seconds: 0.5 }])) === inLine(0, 0.5) && !(await follows(revDet, lcut, ["y"], trimEnd)) && /trim_clip trim_end on 'y' first/.test((await refusedHint(det, lcut)))
      && /^an L-cut needs source after the clip's out-point; 'aud1' plays backwards but 'y' plays forwards, so trimming 'y' gives it no source$/.test((await refusedHint(reversedSound, lcut))) && !(await follows(reversedSound, lcut, ["y"], trimEnd)) // a piece that plays the other way round from its video: no trim gives it source
      && /^an L-cut needs source after the clip's out-point; 'aud1' plays forwards but 'y' plays backwards, so trimming 'y' gives it no source; or set loop: true on 'aud1'$/.test((await refusedHint(mirror, lcut))) && (await follows(mirror, lcut, ["aud1"])), // loop is tested on the clip it is set on, not on the video
      [(await refusedHint(det, lcut)), (await refusedHint(linked, lcut)), lcutRev, (await refusedHint(reversedSound, lcut)), (await refusedHint(mirror, lcut)), (await refusedHint(tsDet, lcut)), (await refusedHint(tsLinked, lcut)), tsLooped && validate(tsLooped).filter((i: any) => i.level === "error")]);
    // j_cut: each bound that tripped names its own cure, and following it lets the same j_cut pass
    const jcut = [{ op: "j_cut", id: "y", seconds: 0.5 }], behind = (o: any = {}) => mk([vid({ id: "x1", duration: 1 }), vid(o)]);
    const addBefore = (id: string): any => ({ op: "add_clip", track: "main", asset: "va", id: "pre", in: 0, duration: 1, before: id }), trimHalf = (id: string): any => ({ op: "trim_clip", id, trim_start: 0.5 });
    const jRev = (await detachY(behind({ reverse: true }))), jRevHint = (await refusedHint(jRev, jcut)), jFwd = (await refusedHint(behind(), jcut)), jLinked = behind({ reverse: true });
    const atZero = mk([vid({ in: 1, duration: 1 })]), zeroHint = (await refusedHint(atZero, jcut)), zeroDet = (await detachY(atZero)), overlay = mk([]), bothHint = (await refusedHint(mk([vid()]), jcut));
    overlay.tracks[1].clips = [vid({ in: 1, duration: 1 })];
    const ovHint = (await refusedHint(overlay, jcut)), onM2 = (await applyOps(null as any, structuredClone(atZero), [{ op: "add_track", id: "m2", kind: "video", magnetic: true }, { op: "move_clip", id: "y", track: "m2" }]))[0]; // a magnetic track other than main
    // on a reversed video trim_start on the audio would also move it, so the hint cuts its head by a shorter duration; the J-cut then leads the picture by what was asked, and the two stay in line (also on a track that is not magnetic, and after an earlier J-cut)
    const onOverlay = (c: any) => { const t = mk([]); t.tracks[1].clips = [c]; return t; };
    const jRevOv = (await detachY(onOverlay(vid({ reverse: true, start: 1 })))), jLed = (await applyOps(null as any, (await detachY(behind({ reverse: true, duration: 1.5 }))), [{ op: "j_cut", id: "y", seconds: 0.5 }]))[0];
    const jTrim = [{ op: "trim_clip", id: "y", trim_start: 0.5 }, shorten("aud1", 0.5, 2), ...jcut];
    const jMixedT = (await setAud((await detachY(behind())), { reverse: true })), jMixed = (await refusedHint(jMixedT, jcut)), jMirror = (await refusedHint((await setAud(jRev, { reverse: false })), jcut));
    check("j_cut with no source at the audio's head names the video, and for a reversed video with detached audio cuts the audio's head by a shorter duration; the J-cut then leads by what was asked with the audio in line, and trimming the video alone is refused again",
      /^a J-cut needs spare source at the audio's head: trim_clip trim_start on 'y' first/.test(jFwd) && cured(jFwd).join() === "y" && (await follows(behind(), jcut, ["y"], trimStart))
      && /^a J-cut needs spare source at the audio's head: trim_clip trim_start on 'y' first, then shorten 'aud1' by the same amount \(trim_clip id='aud1' duration=/.test(jRevHint) && !(await follows(jRev, jcut, ["y"], trimStart))
      && (await after(jRev, jTrim)) === inLine(-0.5, 0) && (await after(jRevOv, jTrim)) === inLine(-0.5, 0) && /^a J-cut needs spare source at the audio's head: trim_clip trim_start on 'y' first, then shorten/.test((await refusedHint(jLed, jcut))) && (await after(jLed, jTrim)) === inLine(-1, 0)
      && cured((await refusedHint(jLinked, jcut))).join() === "y" && (await follows(jLinked, jcut, ["y"], trimStart))
      && /^a J-cut needs spare source at the audio's head: 'aud1' plays backwards but 'y' plays forwards, so trimming 'y' gives it no source$/.test(jMixed) && !(await follows(jMixedT, jcut, ["y"], trimStart)) // a piece that plays the other way round from its video
      && /^a J-cut needs spare source at the audio's head: 'aud1' plays forwards but 'y' plays backwards, so trimming 'y' gives it no source$/.test(jMirror), [jFwd, jRevHint, (await refusedHint(jLinked, jcut)), (await after(jRev, jTrim)), (await after(jRevOv, jTrim)), (await after(jLed, jTrim)), jMixed, jMirror]);
    check("j_cut on a clip that starts at 0 offers a clip before it and a move to a non-magnetic track on a magnetic track, a move to a later time on any other, and not trim_start; each cure lets the same j_cut pass",
      /^a J-cut needs a clip that starts after timeline 0: add a clip before it \(add_clip track='main' before='y'\), or move_clip 'y' to a non-magnetic track/.test(zeroHint) && !/trim_clip/.test(zeroHint)
      && /add_clip track='m2' before='y'/.test((await refusedHint(onM2, jcut))) && (await follows(onM2, jcut, ["y"], (id) => ({ ...addBefore(id), track: "m2" })))
      && (await follows(atZero, jcut, ["y"], addBefore)) && (await follows(zeroDet, jcut, ["y"], addBefore)) && (await follows(atZero, jcut, ["y"], (id) => ({ op: "move_clip", id, track: "overlay", at: 1 }))) && !(await follows(atZero, jcut, ["y"], trimHalf))
      && /^a J-cut needs a clip that starts after timeline 0: move_clip 'y' to a later time/.test(ovHint) && !/add_clip/.test(ovHint) && (await follows(overlay, jcut, ["y"], (id) => ({ op: "move_clip", id, shift: 1 })))
      && /^a J-cut needs spare source at the audio's head: trim_clip trim_start on 'y' first; and a clip that starts after timeline 0: add a clip before it/.test(bothHint)
      && /^a J-cut needs spare source at the audio's head/.test((await refusedHint((await applyOps(null as any, mk([vid()]), [addBefore("y")]))[0], jcut))), [zeroHint, ovHint, bothHint]);
    // several audio clips: trim_clip refuses such a video, so a forward cut splits it at the inner edge of the clip that was refused (that clip then has a picture of its own, and the repeat names the trim); a reversed one has no trim_start that keeps them in line
    const lTwo = (await manyAudio(mk([vid({ in: 1, duration: 1 })]), 0.5)), lCut = { op: "l_cut", id: "aud2", seconds: 0.25 }, lSplit = { op: "split_clip", id: "y", at: 0.5 };
    const half = /trim_clip trim_end on '(\w+)' first/.exec((await refusedHint(lTwo, [lSplit, lCut])))?.[1] ?? "";
    const jTwo = (await manyAudio(behind(), 2)), jAud = { op: "j_cut", id: "aud1", seconds: 0.5 }, jSplit = { op: "split_clip", id: "y", at: 2 };
    const revL = (await manyAudio(mk([vid({ reverse: true })]), 1)), revJ = (await manyAudio(behind({ reverse: true }), 2));
    check("a cut on a video with several audio clips splits it at the edge of the clip refused, and the repeat then passes with the audio in line; for a reversed video the tail cut trims both clips and the head cut offers no trim",
      /^an L-cut needs source after the clip's out-point; 'y' has 2 audio clips, so trim_clip refuses it: split_clip 'y' at 0.5 first so that 'aud2' has a picture of its own, then repeat the l_cut; or set loop: true on 'aud2'/.test((await refusedHint(lTwo, [lCut])))
      && half !== "" && half !== "y" && (await after(lTwo, [lSplit, { op: "trim_clip", id: half, trim_end: 0.25 }, lCut], "aud2", half)) === inLine(0, 0.25)
      && /^a J-cut needs spare source at the audio's head: 'y' has 2 audio clips, so trim_clip refuses it: split_clip 'y' at 2 first so that 'aud1' has a picture of its own, then repeat the j_cut/.test((await refusedHint(jTwo, [jAud])))
      && /trim_clip trim_start on 'y' first/.test((await refusedHint(jTwo, [jSplit, jAud]))) && (await after(jTwo, [jSplit, { op: "trim_clip", id: "y", trim_start: 0.5 }, jAud])) === inLine(-0.5, 0)
      && /^an L-cut needs source after the clip's out-point; trim_clip trim_end first, on each of 'y', 'aud2'/.test((await refusedHint(revL, [{ ...lCut, seconds: 0.5 }]))) && (await after(revL, [trimEnd("y"), trimEnd("aud2"), { ...lCut, seconds: 0.5 }], "aud2")) === inLine(1, 0.5)
      && /^a J-cut needs spare source at the audio's head: 'y' is reversed and has 2 audio clips, which no trim_start keeps in line/.test((await refusedHint(revJ, [jAud]))) && !/trim_clip|split_clip/.test((await refusedHint(revJ, [jAud]))),
      [(await refusedHint(lTwo, [lCut])), (await refusedHint(lTwo, [lSplit, lCut])), (await refusedHint(jTwo, [jAud])), (await refusedHint(jTwo, [jSplit, jAud])), (await refusedHint(revL, [{ ...lCut, seconds: 0.5 }])), (await refusedHint(revJ, [jAud]))]);
    // the split time is the stored edge: printed to the millisecond it would split the piece and leave a sliver (an edge of 0.5006 or 0.5004 rounds up or down)
    const splitCure = async (t: any) => {
      const at = Number(/split_clip 'y' at ([\d.]+)/.exec((await refusedHint(t, [lCut])))?.[1]), sp = { op: "split_clip", id: "y", at }, h = /trim_clip trim_end on '(\w+)' first/.exec((await refusedHint(t, [sp, lCut])))?.[1] ?? "";
      return (await after(t, [sp, { op: "trim_clip", id: h, trim_end: 0.25 }, lCut], "aud2", h));
    };
    const edgeUp = (await manyAudio(mk([vid({ in: 1, duration: 1 })]), 0.5006)), edgeDown = (await manyAudio(mk([vid({ in: 1, duration: 1 })]), 0.5004));
    check("the split cure names the stored edge of the piece, so following it leaves the audio in line whether the edge is off the millisecond upwards or downwards",
      /split_clip 'y' at 0\.5006 first/.test((await refusedHint(edgeUp, [lCut]))) && /split_clip 'y' at 0\.5004 first/.test((await refusedHint(edgeDown, [lCut]))) && (await splitCure(edgeUp)) === inLine(0, 0.25) && (await splitCure(edgeDown)) === inLine(0, 0.25),
      [(await refusedHint(edgeUp, [lCut])), (await splitCure(edgeUp)), (await splitCure(edgeDown))]);
    // audio that is not the video's own sound (another file attached to it): trimming the video does not reach it, so no trim of the video is offered
    const foreignOn = (t: any) => { t.assets.au = { path: "x.wav", kind: "audio", duration: 1 }; t.tracks.find((x: any) => x.id === "voice").clips = [{ id: "vo", type: "audio", asset: "au", in: 0, duration: 1, attach_to: "y", offset: 0 }]; return t; };
    const foreign = foreignOn(mk([vid({ in: 1, duration: 1 })])), foreignHead = foreignOn(mk([vid({ id: "x1", duration: 1 }), vid({ in: 1, duration: 1 })])), foreignPiece = foreignOn((await detachY(mk([vid({ in: 1, duration: 1 })]))));
    const foreignHints = [(await refusedHint(foreign, [{ op: "l_cut", id: "vo", seconds: 0.5 }])), (await refusedHint(foreignHead, [{ op: "j_cut", id: "vo", seconds: 0.5 }])), (await refusedHint(foreignPiece, [{ op: "l_cut", id: "vo", seconds: 0.5 }]))];
    const foreignCut = [{ op: "l_cut", id: "vo", seconds: 0.5 }], foreignRev = foreignOn(mk([vid({ in: 1, duration: 1, reverse: true })])), foreignRevHint = (await refusedHint(foreignRev, foreignCut));
    check("a cut on audio of another file attached to the video says trimming the video gives it no source, and names no trim of the video, also where the video has its own detached sound",
      /^an L-cut needs source after the clip's out-point; 'vo' is not the sound of 'y', so trimming 'y' gives it no source/.test(foreignHints[0]) && /^a J-cut needs spare source at the audio's head: 'vo' is not the sound of 'y', so trimming 'y' gives it no source/.test(foreignHints[1])
      && /^an L-cut needs source after the clip's out-point; 'vo' is not the sound of 'y'/.test(foreignHints[2]) && foreignHints.every((h) => !/trim_clip/.test(h))
      && /; or set loop: true on 'vo'$/.test(foreignHints[0]) && /^an L-cut needs source after the clip's out-point; 'vo' is not the sound of 'y', so trimming 'y' gives it no source; or set loop: true on 'vo'$/.test(foreignRevHint) && (await follows(foreignRev, foreignCut, ["vo"])), // a reversed video does not hide the loop a forward foreign audio takes
      [...foreignHints, foreignRevHint]);
    check("the clip-past-its-source warning offers loop on a forward clip, a forward ramped clip, and not on a reversed one",
      /set loop: true/.test(warnHint(mk([vid({ duration: 5 })]))) && /set loop: true/.test(warnHint(mk([vid({ duration: 5, keyframes: { speed: [[0, 1], [1, 2]] } })]))) && !/loop/.test(warnHint(mk([vid({ duration: 5, reverse: true })]))) && !/loop/.test(warnHint(mk([vid({ duration: 5, reverse: true, keyframes: { speed: [[0, 1], [1, 2]] } })]))));
    // a loop pass ends at the picture's length: over an asset with no recorded length validate refuses a looping video (a freeze reads no pass, an audio clip needs none), and no hint reaches that case
    const loopErr = (t: any) => validate(t).find((i: any) => i.level === "error" && /\.loop$/.test(i.path));
    const noLen = { duration: 0 }, refuse = loopErr(mk([vid({ loop: true })], noLen));
    check("validate refuses a looping video over an asset with no recorded length and names the cure; a freeze, an audio clip and a clip without loop pass",
      /no picture length/.test(String(refuse?.message)) && /relink_asset the file to probe it again/.test(String(refuse?.hint)) && !loopErr(mk([vid({ loop: true, freeze: true })], noLen)) && !loopErr(mk([{ ...vid({ loop: true }), type: "audio" }], noLen)) && !loopErr(mk([vid()], noLen)), refuse);
    // no hint reaches the no-length case: such an asset has an unlimited source length, so no upper bound trips one; canLoop is still the predicate "validate accepts loop on these clips" for every refusal
    const agrees = (clip: any, extra: any = {}) => { const t = mk([clip], extra); return canLoop(t.assets, t.tracks[0].clips[0]) === !loopErr(t); };
    const agreed = { plain: agrees(vid({ loop: true })), noLength: agrees(vid({ loop: true }), noLen), noLengthFreeze: agrees(vid({ loop: true, freeze: true }), noLen), noLengthAudio: agrees({ ...vid({ loop: true }), type: "audio" }, noLen), mpegts: agrees(vid({ loop: true }), { format: "mpegts", key_gap: 1 }), reversed: agrees(vid({ loop: true, reverse: true })) };
    check("canLoop equals validate's acceptance of loop: plain, no recorded length (video, freeze, audio), a format that cannot loop, reversed", Object.values(agreed).every(Boolean), agreed);
  }

  for (const fps of [30, 23.976]) { // a duration made by an op is stored through round6, up to 5e-7 below 1/fps
    const F = join(tmp, `oneframe-${fps}`);
    api.create(F, { preset: "720p", fps });
    await applyLatest(F, [{ op: "add_clip", track: "main", type: "color", color: "#336699", duration: 1 / fps, id: "one" }]);
    const v: any = await api.validate(F);
    check(`a clip of exactly one frame made by add_clip at ${fps} fps does not warn`, !v.issues.some((i: any) => /shorter than one frame/.test(i.message)), v.issues);
  }

  const dims = (f: string) => probeValue(f, "stream=width,height", { stream: "v:0" });
  for (const [name, W, H, full, draft] of [["odd", 1081, 1921, "1082,1922", "540,960"], ["even", 1080, 1920, "1080,1920", "540,960"]] as const) {
    const D = join(tmp, `${name}-canvas`);
    api.create(D, { width: W, height: H, fps: 30 });
    await applyLatest(D, [{ op: "add_clip", track: "main", type: "color", color: "#336699", duration: 0.2 }]);
    await api.render(D, { out: join(tmp, `${name}-full.mp4`), quality: "draft" });
    await api.render(D, { out: join(tmp, `${name}-draft.mp4`), draft: true });
    check(`${name} ${W}x${H} canvas renders ${full} at scale 1 and ${draft} as a draft`, dims(join(tmp, `${name}-full.mp4`)) === full && dims(join(tmp, `${name}-draft.mp4`)) === draft, { a: dims(join(tmp, `${name}-full.mp4`)), b: dims(join(tmp, `${name}-draft.mp4`)) });
  }
}

console.log("relink_asset");
{
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=1", "-pix_fmt", "yuv420p", join(m, "short.mp4"));
  ff("-f", "lavfi", "-i", "sine=frequency=330:duration=2", join(m, "tone.wav"));
  writeFileSync(join(m, "note.txt"), "not media");
  const R = join(tmp, "relink");
  api.create(R, { preset: "720p" });
  const ra = async (ops: any[]) => (await applyLatest(R, ops)).results;
  const code = async (ops: any[]) => { try { await applyLatest(R, ops); return "none"; } catch (e: any) { return e; } };
  const rtl = async () => (await api.info(R, "json")).timeline;
  await ra([
    { op: "import_media", path: join(m, "a.mp4"), id: "av" },
    { op: "import_media", path: join(m, "b.mp4"), id: "other" },
    { op: "import_media", path: join(m, "tone.wav"), id: "snd" },
    { op: "add_clip", track: "main", asset: "av", in: 0, duration: 3 },
  ]);
  const clipsBefore = JSON.stringify((await rtl()).tracks), timelineBefore = JSON.stringify(await rtl());

  console.log("  refusals");
  const e1 = await code([{ op: "relink_asset", id: "nope", path: join(m, "short.mp4") }]);
  check("unknown asset id -> not_found", e1.code === "not_found", e1.code);
  const e2 = await code([{ op: "relink_asset", id: "av", path: join(m, "missing.mp4") }]);
  check("file not found -> not_found", e2.code === "not_found", e2.code);
  const e3 = await code([{ op: "relink_asset", id: "av", path: join(m, "note.txt") }]);
  check("a file that is not media -> bad_media", e3.code === "bad_media", e3.code);
  const e4 = await code([{ op: "relink_asset", id: "av", path: join(m, "p.png") }]);
  check("video -> image -> bad_type with a hint", e4.code === "bad_type" && !!e4.hint, e4.code);
  const e5 = await code([{ op: "relink_asset", id: "snd", path: join(m, "silent.mp4") }]);
  check("audio -> video -> bad_type", e5.code === "bad_type", e5.code);
  const e6 = await code([{ op: "relink_asset", id: "av", path: join(m, "b.mp4") }]);
  check("a path already imported as another asset -> exists, naming it", e6.code === "exists" && /'other'/.test(e6.message), e6.code);
  const e7 = await code([{ op: "relink_asset", id: "av", path: join(m, "..", "media", "b.mp4") }]);
  check("the same path spelled differently -> exists", e7.code === "exists" && /'other'/.test(e7.message), e7.code);
  check("refused relinks change nothing", JSON.stringify(await rtl()) === timelineBefore);

  console.log("  accept: shorter video without audio");
  const before = (await rtl()).assets.av;
  const r = await applyLatest(R, [{ op: "relink_asset", id: "av", path: join(m, "short.mp4") }]);
  const res = r.results[0], after = (await rtl()).assets.av;
  check("record replaced by the new probe", after.path === join(m, "short.mp4") && near(after.duration, 1, 0.1) && after.has_audio === false && after.width === 320, after);
  check("result carries the record without path, asset id and changed old/new", res.asset === "av" && res.path === undefined && res.width === 320 && res.changed.width.old === 640 && res.changed.width.new === 320 && res.changed.has_audio.old === true && res.changed.has_audio.new === false && res.changed.path.old === before.path && res.changed.path.new === after.path && res.changed.kind === undefined, res);
  check("clips unchanged", JSON.stringify((await rtl()).tracks) === clipsBefore);
  check("validate reports the clip past its media", r.issues.some((i: any) => i.level === "warning" && /\.duration$/.test(i.path)), r.issues);

  console.log("  undo");
  await api.undo(R, 1, r.revision);
  check("undo restores the old record and the old file is still there", JSON.stringify((await rtl()).assets.av) === JSON.stringify(before) && existsSync(join(m, "a.mp4")));

  console.log("  in place");
  copyFileSync(join(m, "a.mp4"), join(m, "inplace.mp4"));
  await ra([{ op: "import_media", path: join(m, "inplace.mp4"), id: "ip" }]);
  const ipOld = (await rtl()).assets.ip;
  ff("-f", "lavfi", "-i", "testsrc=size=160x120:rate=25:duration=2", "-pix_fmt", "yuv420p", join(m, "inplace.mp4"));
  const ip = (await ra([{ op: "relink_asset", id: "ip", path: join(m, "inplace.mp4") }]))[0], ipNew = (await rtl()).assets.ip;
  check("relink to the asset's own path re-probes the changed file", ipNew.path === ipOld.path && ipNew.width === 160 && near(ipNew.duration, 2, 0.1) && ip.changed.width.old === 640 && ip.changed.path === undefined, { ipNew, changed: ip.changed });

  console.log("  copy");
  const mediaDir = join(R, "media"), listing = () => readdirSync(mediaDir).sort();
  const none = listing();
  await ra([{ op: "relink_asset", id: "ip", path: join(m, "silent.mp4"), copy: true }]);
  check("copy=true copies into media/ and points the asset at the copy", listing().length === none.length + 1 && (await rtl()).assets.ip.path.startsWith("media/") && existsSync(join(R, (await rtl()).assets.ip.path)), { files: listing(), path: (await rtl()).assets.ip.path });
  const kept = listing();
  const rej = await code([{ op: "relink_asset", id: "snd", path: join(m, "short.mp4"), copy: true }]);
  check("a refused batch leaves no copy in media/", rej.code === "bad_type" && JSON.stringify(listing()) === JSON.stringify(kept), { code: rej.code, files: listing() });
  const rej2 = await code([{ op: "relink_asset", id: "ip", path: join(m, "short.mp4"), copy: true }, { op: "remove_clip", id: "nope" }]);
  check("a batch that fails later leaves no copy in media/", rej2 !== "none" && JSON.stringify(listing()) === JSON.stringify(kept), { code: rej2.code, files: listing() });
  // a file inside the project whose name starts with ".." is inside it: stored relative like any other, not as an absolute path
  copyFileSync(join(m, "silent.mp4"), join(R, "..intro.mp4"));
  await ra([{ op: "relink_asset", id: "ip", path: join(R, "..intro.mp4") }]);
  check("a file in the project named ..intro.mp4 is stored as ..intro.mp4, relative like any file inside it", (await rtl()).assets.ip.path === "..intro.mp4", (await rtl()).assets.ip.path);

  console.log("  recheck list");
  await ra([
    { op: "add_clip", track: "main", asset: "av", duration: 1, id: "reframed" },
    { op: "add_clip", track: "text", text: "tag", duration: 1, attach_to: "reframed", id: "follower" },
    { op: "add_clip", track: "text", text: "plain", duration: 1, id: "plaintext" },
    { op: "add_clip", track: "text", text: "tag2", duration: 1, attach_to: "main#0", id: "follower2" },
    { op: "add_clip", track: "text", text: "quiet", duration: 1, attach_to: "main#0", id: "quiet" },
    { op: "update_clip", id: "reframed", set: { keyframes: { focus_x: [[0, 0.3], [1, 0.6]] } } },
    { op: "update_clip", id: "follower", set: { keyframes: { x: [[0, 10], [1, 50]], y: [[0, 10], [1, 50]] } } },
    { op: "update_clip", id: "follower2", set: { keyframes: { y: [[0, 10], [1, 50]] } } },
  ]);
  const rc = (await ra([{ op: "relink_asset", id: "av", path: join(m, "short.mp4") }]))[0];
  const ids = rc.recheck.map((x: any) => x.id).sort();
  check("a reframed clip and every keyframed follower of the asset's clips (reframed or plain) are listed; clips without such keyframes are not", JSON.stringify(ids) === JSON.stringify(["follower", "follower2", "reframed"]) && rc.recheck.every((x: any) => typeof x.reason === "string" && x.reason), rc.recheck);
  const kept2 = (await rtl()).tracks.flatMap((t: any) => t.clips);
  check("the keyframes are kept", !!kept2.find((c: any) => c.id === "reframed").keyframes.focus_x && !!kept2.find((c: any) => c.id === "follower").keyframes.x);

  console.log("  warnings a relink makes visible");
  ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=24:duration=6", "-pix_fmt", "yuv420p", join(m, "fzsrc.mp4"));
  ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=24:duration=6", "-pix_fmt", "yuv420p", join(m, "rampsrc.mp4"));
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=1", "-pix_fmt", "yuv420p", join(m, "short2.mp4"));
  ff("-f", "lavfi", "-i", "gradients=size=200x200:n=2", "-frames:v", "1", join(m, "p2.png"));
  const R2 = join(tmp, "relink2");
  api.create(R2, { preset: "720p" });
  const rb = async (ops: any[]) => (await applyLatest(R2, ops));
  const warns = (r: any, re: RegExp) => r.issues.filter((i: any) => i.level === "warning" && re.test(i.path));
  const setup = await rb([
    { op: "import_media", path: join(m, "b.mp4"), id: "dv" },
    { op: "import_media", path: join(m, "fzsrc.mp4"), id: "fz" },
    { op: "import_media", path: join(m, "rampsrc.mp4"), id: "rp" },
    { op: "import_media", path: join(m, "p.png"), id: "im" },
    { op: "add_clip", track: "main", asset: "dv", duration: 1, id: "v1" },
    { op: "detach_audio", id: "v1" },
    { op: "add_clip", track: "main", asset: "fz", freeze: true, in: 2, duration: 1, id: "f1" },
    { op: "add_clip", track: "main", asset: "fz", freeze: true, in: 0.5, duration: 1, id: "f0" },
    { op: "add_clip", track: "main", asset: "rp", duration: 2, id: "r1" },
    { op: "update_clip", id: "r1", set: { keyframes: { speed: [[0, 1], [2, 2]] } } },
    { op: "add_clip", track: "overlay", asset: "im", duration: 1, focus: [0.2, 0.3], id: "i1" },
    { op: "add_clip", track: "overlay", asset: "im", duration: 1, at: 1, id: "i2" },
  ]);
  const aud = setup.results[5].audio;
  check("before a relink none of these clips warns", !warns(setup, /<(aud\d+|f1|f0|r1)>/).length, setup.issues);
  const w1 = await rb([{ op: "relink_asset", id: "dv", path: join(m, "silent.mp4") }]);
  check("relink to a video without sound: the detached audio clip is warned as silent", warns(w1, new RegExp(`<${aud}>\\.asset$`)).length === 1, w1.issues);
  const w2 = await rb([{ op: "relink_asset", id: "fz", path: join(m, "short.mp4") }]);
  check("relink to a shorter source: a freeze clip whose 'in' is past the end is warned, one inside is not", warns(w2, /<f1>\.duration$/).length === 1 && warns(w2, /<f0>\.duration$/).length === 0, w2.issues);
  const w3 = await rb([{ op: "relink_asset", id: "rp", path: join(m, "short2.mp4") }]);
  check("relink to a shorter source: a speed-ramped clip that runs past the end is warned", warns(w3, /<r1>\.duration$/).length === 1, w3.issues);
  const w4 = (await rb([{ op: "relink_asset", id: "im", path: join(m, "p2.png") }])).results[0];
  check("an image clip with a static focus is listed for recheck, the one without is not", JSON.stringify(w4.recheck.map((x: any) => x.id)) === JSON.stringify(["i1"]), w4.recheck);
}

console.log("asset ids from accented names, and one file reached by several paths");
{
  const Q = join(tmp, "proj-ids");
  api.create(Q, { preset: "720p" });
  const imp = async (path: string, id?: string) => (await applyLatest(Q, [{ op: "import_media", path, ...(id ? { id } : {}) }])).results[0].asset;
  const names = ["cảnh quay 1", "đám cưới", "Đường", "złoty ø ß æ œ", "日本語"];
  for (const n of names) copyFileSync(join(m, "p.png"), join(m, `${n}.png`));
  const got: string[] = [];
  for (const n of names) got.push(await imp(join(m, `${n}.png`)));
  check("an accented name keeps its letters in the asset id (đ, ł, ø, ß, æ, œ mapped; other scripts fall back to the plain rule)", JSON.stringify(got) === JSON.stringify(["canh_quay_1", "dam_cuoi", "duong", "zloty_o_ss_ae_oe", "asset"]), got);
  copyFileSync(join(m, "p.png"), join(m, "canh quay 1.png")); copyFileSync(join(m, "p.png"), join(m, "cạnh quay 1.png"));
  const [a1, a2] = [await imp(join(m, "canh quay 1.png")), await imp(join(m, "cạnh quay 1.png"))];
  check("names that differ only by accents get distinct ids through the _2 suffix", a1 === "canh_quay_1_2" && a2 === "canh_quay_1_3", { a1, a2 });

  const real = join(m, "real dir"), link = join(m, "linked dir"), hard = join(m, "hard.png");
  mkdirSync(real);
  copyFileSync(join(m, "p.png"), join(real, "f.png"));
  symlinkSync(real, link);
  linkSync(join(real, "f.png"), hard);
  copyFileSync(join(m, "p.png"), join(real, "other.png"));
  const first = await imp(join(real, "f.png"));
  const [viaLink, viaHard, other] = [await imp(join(link, "f.png")), await imp(hard), await imp(join(real, "other.png"))];
  const assets = (await api.info(Q, "json")).timeline.assets;
  check("the same file through a symlinked folder, or a hard link, is the existing asset; a different file is a new one", viaLink === first && viaHard === first && other !== first && Object.keys(assets).filter((k) => /^f(_|$)/.test(k)).length === 1, { first, viaLink, viaHard, other, ids: Object.keys(assets) });
  let ex: any;
  try { await applyLatest(Q, [{ op: "import_media", path: join(link, "f.png"), id: "elsewhere" }]); } catch (e: any) { ex = e; }
  check("an explicit other id for a file already imported through another path is refused naming the existing asset", ex?.code === "exists" && `${ex.message} ${ex.hint}`.includes(`'${first}'`), ex && { code: ex.code, message: ex.message });
  // copy:true of a file that is already in media/ (reached through a linked folder) is that file, not a -1 copy
  const C = join(tmp, "proj-copy-link");
  api.create(C, { preset: "720p" });
  copyFileSync(join(m, "p.png"), join(C, "media", "f.png"));
  symlinkSync(join(C, "media"), join(m, "media link"));
  const cp = (await applyLatest(C, [{ op: "import_media", path: join(m, "media link", "f.png"), copy: true }])).results[0].asset;
  check("import_media copy:true of a file already in media/ through a linked folder makes no -1 copy", readdirSync(join(C, "media")).join() === "f.png" && cp === "f", { files: readdirSync(join(C, "media")), cp });
  // a symlink already at media/<name> that points at the source is not a copy: the file is copied under the next free name and the link stays
  const L = join(tmp, "proj-copy-symlink"), srcDir = join(m, "outside src");
  api.create(L, { preset: "720p" });
  mkdirSync(srcDir);
  copyFileSync(join(m, "p.png"), join(srcDir, "g.png"));
  symlinkSync(join(srcDir, "g.png"), join(L, "media", "g.png"));
  const sl = (await applyLatest(L, [{ op: "import_media", path: join(srcDir, "g.png"), copy: true }])).results[0].asset;
  const own = join(L, "media", "g-1.png");
  check("import_media copy:true with a symlink to the source already at media/<name>: a real copy is made under the next name and the link stays",
    existsSync(own) && !lstatSync(own).isSymbolicLink() && lstatSync(join(L, "media", "g.png")).isSymbolicLink() && (await api.info(L, "json")).timeline.assets[sl].path === "media/g-1.png", { files: readdirSync(join(L, "media")), sl });
}

console.log("a video whose sound outlasts its picture");
{
  const al = join(m, "audiolong.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-pix_fmt", "yuv420p", al);
  const D = join(tmp, "proj-audiolong");
  api.create(D, { width: 64, height: 64, fps: 24 });
  const r = (await applyLatest(D, [
    { op: "import_media", path: al, id: "al" },
    { op: "import_media", path: join(m, "a.mp4"), id: "even" },
    { op: "add_clip", track: "main", asset: "al", id: "dflt" },
    { op: "add_clip", track: "voice", asset: "al", type: "audio", id: "snd" },
    { op: "add_clip", track: "overlay", asset: "al", duration: 8, at: 20, id: "long" },
    { op: "add_clip", track: "overlay", asset: "even", at: 40, id: "same" },
  ])).results;
  const T = (await api.info(D, "json")).timeline;
  check("probe records the picture's length on the asset, only when the sound is longer", near(T.assets.al.video_duration, 3) && near(T.assets.al.duration, 8) && near(r[0].video_duration, 3) && !("video_duration" in T.assets.even), { al: T.assets.al, even: T.assets.even });
  check("a video clip of it is 3 s by default, an audio clip of the same file 8 s", near(r[2].duration, 3) && near(r[3].duration, 8), [r[2].duration, r[3].duration]);
  check("a file whose picture and sound are as long keeps its container length", near(r[5].duration, 6), r[5].duration);
  const v = await api.validate(D);
  const w = v.issues.filter((i: any) => i.level === "warning" && /needs .* of source/.test(i.message));
  check("an explicit 8 s video clip warns that it needs 8 s of a 3 s source; the default clip and the audio clip do not", w.length === 1 && w[0].path.includes("<long>") && /8\.00s of source but 'al' is 3\.00s/.test(w[0].message), w);
  // a picture that starts late is not short: it ends where the container does, so no field is recorded and the clip is as long as the file
  ff("-itsoffset", "1", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=7", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-pix_fmt", "yuv420p", join(m, "late.mp4"));
  const lt = (await applyLatest(D, [{ op: "import_media", path: join(m, "late.mp4"), id: "late" }, { op: "add_clip", track: "overlay", asset: "late", at: 60, id: "latec" }])).results;
  check("a video stream that starts late but ends with the container records no video_duration, and its clip runs the file's length", !("video_duration" in lt[0]) && near(lt[1].duration, 8), lt);
  // the room an edit may grow a video clip into ends with the picture: 1 s used of 3 s leaves 2 s, not 7 s
  const E = join(tmp, "proj-audiolong-roll");
  api.create(E, { width: 64, height: 64, fps: 24 });
  await applyLatest(E, [{ op: "add_clip", track: "main", src: al, duration: 1, id: "lhs" }, { op: "add_clip", track: "main", src: join(m, "a.mp4"), duration: 3, id: "rhs" }]);
  let rc = "ok";
  try { await applyLatest(E, [{ op: "roll_edit", id: "lhs", by: 2.5 }]); } catch (e: any) { rc = e.code; }
  const okRoll = await applyLatest(E, [{ op: "roll_edit", id: "lhs", by: 1.5 }]);
  check("roll_edit cannot grow a video clip past its picture (2.5 s of 2 s spare: out_of_range), and 1.5 s is fine", rc === "out_of_range" && okRoll.ok !== false && near(okRoll.results[0].left.duration, 2.5), { rc, okRoll });
}

{
  const R = join(tmp, "ramp-cut");
  api.create(R, { width: 64, height: 64 });
  await applyLatest(R, [
    { op: "add_clip", track: "main", src: join(m, "a.mp4"), id: "lead", duration: 1 },
    { op: "add_clip", track: "main", src: join(m, "a.mp4"), id: "left", duration: 1 },
    { op: "add_clip", track: "main", src: join(m, "a.mp4"), id: "right", in: 1, duration: 2 },
    { op: "add_clip", track: "main", src: join(m, "a.mp4"), id: "last", duration: 1 },
    { op: "set_keyframes", id: "right", prop: "speed", keyframes: [[0, 2], [2, 2]] },
  ]);
  const before = readFileSync(join(R, "project.json"), "utf8");
  for (const op of [{ op: "roll_edit", id: "left", by: 0.2 }, { op: "slide_clip", id: "left", by: 0.2 }, { op: "roll_edit", id: "right", by: 0.2 }]) {
    let error: any;
    try { await applyLatest(R, [op]); } catch (e) { error = e; }
    check(`${op.op} refuses a ramped cut without changing the timeline`, error?.code === "unsupported" && !!error.hint && readFileSync(join(R, "project.json"), "utf8") === before, error);
  }
  const raw = await import("../src/api.ts");
  for (const ops of [[], [{ op: "add_marker", t: 0 }]]) {
    const reason = new Error("cancelled edit"); let error: unknown;
    try { await raw.apply(R, ops, { revision: (await api.info(R)).revision, author: "test", signal: AbortSignal.abort(reason) }); } catch (e) { error = e; }
    check("pre-aborted apply, including an empty batch, preserves revision and history", error === reason && readFileSync(join(R, "project.json"), "utf8") === before);
  }
}

console.log("update_clip speed keeps the source a clip plays; remove_clip closes the gap it leaves");
{
  const at = (t: any, id: string) => (t.tracks ?? []).flatMap((tr: any) => tr.clips).find((c: any) => c.id === id);
  const base = async (ops: any[] = []) => {
    const t = newTimeline(640, 360, 30);
    t.assets.av = { path: "/none.mp4", kind: "video", duration: 10, has_audio: true, ...VF };
    return (await applyOps(null as any, t, [
      { op: "add_clip", track: "main", asset: "av", id: "whole" }, // 0..10, the whole source
      { op: "add_clip", track: "main", asset: "av", id: "cut", in: 1, duration: 4.5 }, // source 1..5.5
      { op: "add_clip", track: "main", asset: "av", id: "next", duration: 1 },
      ...ops,
    ]))[0];
  };
  const tried = (ops: any[]) => base(ops).catch((e) => e);
  const slow = await base([{ op: "update_clip", id: "whole", speed: 0.5 }]), fast = await base([{ op: "update_clip", id: "whole", speed: 2 }]);
  const held = validate(fast).filter((i: any) => /of source/.test(i.message));
  check("speed 0.5 doubles a clip's length and moves the next clip on a magnetic track; speed 2 halves it, so no last frame is held",
    near(at(slow, "whole").duration, 20) && near(at(slow, "cut").start, 20) && near(at(fast, "whole").duration, 5) && !held.length, { slow: at(slow, "whole"), held });
  const lc = await tried([{ op: "update_clip", id: "cut", speed: 2 }, { op: "l_cut", id: "cut", seconds: 0.4 }]);
  check("a trimmed clip keeps its source span at a new speed, so an l_cut then finds source after it", near(at(lc, "cut")?.duration, 2.25) && near(at(lc, "cut")?.in, 1) && near(at(lc, "aud1")?.duration, 2.65), lc);
  const att = await tried([{ op: "detach_audio", id: "cut" }, { op: "update_clip", id: "cut", speed: 2 }, { op: "attach_audio", id: "cut" }]);
  const jc = await tried([{ op: "j_cut", id: "cut", seconds: 0.5 }, { op: "update_clip", id: "cut", speed: 2 }]), ja = at(jc, "aud1");
  check("detached audio takes the new speed with its length and offset scaled: attach_audio accepts it, and a J-cut's lead starts on the same source moment",
    near(at(att, "cut")?.duration, 2.25) && !at(att, "aud1") && ja?.speed === 2 && near(ja.duration, 2.5) && near(ja.offset, -0.25) && near(ja.in - ja.offset * ja.speed, at(jc, "cut").in), { att, ja });
  const given = [{ op: "detach_audio", id: "cut" }, { op: "update_clip", id: "cut", speed: 2, duration: 3 }];
  const kept = await tried(given), back = await tried([...given, { op: "attach_audio", id: "cut" }]), ka = at(kept, "aud1");
  check("a speed edit that gives the picture's length still carries the speed to the detached audio, which ends with the picture: attach_audio accepts it",
    ka?.speed === 2 && near(ka.duration, 3) && near(ka.offset, 0) && near(at(back, "cut")?.duration, 3) && !at(back, "aud1"), { ka, back });
  const sp = await tried([{ op: "detach_audio", id: "cut" }, { op: "split_clip", id: "aud1", at: 12 }, { op: "update_clip", id: "cut", speed: 2, duration: 0.5 }]);
  const pieces = ["aud1", "aud2"].map((id) => at(sp, id)), spErr = sp.tracks ? validate(sp).filter((i: any) => i.level === "error") : [sp];
  check("a split detached audio under a speed edit that keeps a shorter picture: every piece keeps a positive length and the timeline stays valid",
    pieces.every((x) => x?.speed === 2 && x.duration > 0) && near(pieces[1]?.offset, 1) && near(pieces[1]?.duration, 1.25) && !spErr.length, { pieces, spErr });
  const g = await base([
    { op: "add_clip", track: "o1", asset: "av", id: "fz", at: 0, freeze: true, duration: 2 },
    { op: "add_clip", track: "o2", asset: "av", id: "ue", at: 0, until_end: true },
    { op: "add_clip", track: "o3", asset: "av", id: "md", at: 0, match_duration: "next" },
    { op: "update_clip", id: "whole", speed: 2, duration: 4 },
    ...["fz", "ue", "md"].map((id) => ({ op: "update_clip", id, speed: 2 })),
  ]);
  check("a duration given with the speed wins; a freeze, until_end and match_duration keep their length",
    near(at(g, "whole").duration, 4) && near(at(g, "fz").duration, 2) && near(at(g, "ue").duration, 9.5) && near(at(g, "md").duration, 1), ["whole", "fz", "ue", "md"].map((id) => at(g, id)));
  const content = [
    { op: "update_clip", id: "whole", fade_in: 0.5, fade_out: 1, keyframes: { opacity: [[0, 1], [8, 0.2]], scale: [{ t: "7s", v: 1.5 }] },
      effects: [{ type: "blur", start: "7s", duration: 2, radius: 5 }, { type: "flash", at: 6 }, { type: "flash", start: 2, at: 1 }, { type: "grain" }] },
    { op: "detach_audio", id: "whole" }, { op: "update_clip", id: "aud1", keyframes: { volume: [[0, 1], [8, 0.5]] } },
  ];
  const sc = await base([...content, { op: "update_clip", id: "whole", speed: 2 }]), sv = at(sc, "whole"), sa = at(sc, "aud1");
  check("a speed edit that rescales a clip scales its keyframes (both forms), effect windows (string times too; a flash's moment, not its length) and fades, and those of its detached audio",
    JSON.stringify(sv.keyframes) === JSON.stringify({ opacity: [[0, 1], [4, 0.2]], scale: [{ t: 3.5, v: 1.5 }] })
    && JSON.stringify(sv.effects) === JSON.stringify([{ type: "blur", start: 3.5, duration: 1, radius: 5 }, { type: "flash", at: 3 }, { type: "flash", start: 1, at: 0.5 }, { type: "grain" }])
    && sv.fade_in === 0.25 && sv.fade_out === 0.5 && JSON.stringify(sa.keyframes) === JSON.stringify({ volume: [[0, 1], [4, 0.5]] }) && sa.fade_in === 0.25 && sa.fade_out === 0.5 && near(sa.duration, 5), { sv, sa });
  const kp = await base([...content, { op: "update_clip", id: "whole", speed: 2, duration: 10 }]);
  const gv = at(await base([...content, { op: "update_clip", id: "whole", speed: 2, keyframes: { opacity: [[4, 0]] }, fade_out: 2 }]), "whole");
  const own = { keyframes: { opacity: [[1, 0.5]] }, fade_out: 1 }, ruled = ["fz", "ue", "md"];
  const gd = await base([
    { op: "add_clip", track: "o1", asset: "av", id: "fz", at: 0, freeze: true, duration: 2, ...own },
    { op: "add_clip", track: "o2", asset: "av", id: "ue", at: 0, until_end: true, ...own },
    { op: "add_clip", track: "o3", asset: "av", id: "md", at: 0, match_duration: "next", ...own },
    ...ruled.map((id) => ({ op: "update_clip", id, speed: 2 })),
  ]);
  check("a speed edit that keeps the length (given, freeze, until_end, match_duration) scales nothing; keyframes and fades sent with the speed stay as sent while the rest scales",
    at(kp, "whole").keyframes.opacity[1][0] === 8 && at(kp, "whole").effects[0].start === "7s" && at(kp, "whole").fade_out === 1 && at(kp, "aud1").keyframes.volume[1][0] === 8 && at(kp, "aud1").fade_out === 1
    && ruled.every((id) => at(gd, id).keyframes.opacity[0][0] === 1 && at(gd, id).fade_out === 1)
    && JSON.stringify(gv.keyframes) === JSON.stringify({ opacity: [[4, 0]] }) && gv.fade_out === 2 && gv.fade_in === 0.25 && gv.effects[0].start === 3.5, { kp: [at(kp, "whole"), at(kp, "aud1")], gd: ruled.map((id) => at(gd, id)), gv });
  // detached audio cut in three: aud1 0..2, aud2 2..6 (offset 2), aud3 6..10, which ends with the picture
  const pieces3 = await base([{ op: "detach_audio", id: "whole" }, { op: "split_clip", id: "aud1", at: 2 }, { op: "split_clip", id: "aud2", at: 6 },
    { op: "update_clip", id: "aud2", keyframes: { volume: [[0, 1], [3, 0.5]] }, fade_out: 2 }, { op: "update_clip", id: "aud3", fade_out: 1 },
    { op: "update_clip", id: "whole", speed: 2, duration: 10 }]);
  const [p2, p3] = ["aud2", "aud3"].map((id) => at(pieces3, id));
  check("a picture that keeps its length at a new speed: a detached piece whose own length scales scales its keyframes and fades; the piece that ends with the picture keeps its own",
    near(p2?.offset, 1) && near(p2?.duration, 2) && JSON.stringify(p2?.keyframes) === JSON.stringify({ volume: [[0, 1], [1.5, 0.5]] }) && p2?.fade_out === 1 && p3?.fade_out === 1, { p2, p3 });
  const [rt, rr] = await applyOps(null as any, await base([{ op: "add_clip", track: "o1", asset: "av", id: "a", at: 0, duration: 1 }, { op: "add_clip", track: "o1", asset: "av", id: "b", at: 2, duration: 1 }]),
    [{ op: "remove_clip", id: "cut" }, { op: "remove_clip", id: "a", ripple: true }]);
  check("remove_clip closes the gap on a magnetic track, and with ripple=true on another: the clips after move back by the removed length",
    !at(rt, "cut") && !at(rt, "a") && near(at(rt, "next").start, 10) && near(at(rt, "b").start, 1)
    && JSON.stringify(rr.map((r: any) => [r.op, r.removed])) === JSON.stringify([["remove_clip", "cut"], ["remove_clip", "a"]]), rr);
}
console.log("object-valued clip fields and effect params are checked by sub-key");
{
  const { TEXT_PRESETS, CAPTION_PRESETS, expandPreset } = await import("../src/presets.ts");
  const clips: Record<string, any> = {
    text: { type: "text", text: "hi" }, image: { type: "image", asset: "i" }, shape: { type: "shape" }, color: { type: "color", color: "red" },
    captions: { type: "captions", words: [{ text: "a", start: 0, end: 1 }] },
  };
  const errorsOf = (clip: any, effects?: any[]) => {
    const tl = newTimeline(64, 64, 30);
    if (effects) tl.settings.effects = effects;
    tl.tracks.find((t: any) => t.id === "overlay")!.clips.push({ id: "k", start: 0, duration: 2, ...structuredClone(clip) });
    return validate(tl).filter((i: any) => i.level === "error" && !i.path.endsWith(".asset"));
  };
  // [clip type, field, value, the path refused below the clip (null: accepted)]
  const rows: [string, string, unknown, string | null][] = [
    ["image", "crop", { left: 0.1, right: 0.2, top: 0, bottom: 0.3 }, null],
    ["image", "crop", { lefft: 0.1 }, "crop.lefft"], ["image", "crop", { left: "10%" }, "crop.left"], ["image", "crop", { top: -0.1 }, "crop.top"],
    ["image", "crop", { left: 1 }, "crop.left"], ["image", "crop", { left: 0.5, right: 0.5 }, "crop.right"], ["image", "crop", { top: 0.6, bottom: 0.6 }, "crop.bottom"],
    ["image", "mask", { shape: "rect", x: -0.2, y: 1.2, width: 0.5, height: 0, feather: 4, invert: true, radius: 8 }, null], ["image", "mask", "circle", null],
    ["image", "mask", { shape: "linear", angle: -30, feather: 4 }, null], ["image", "mask", { shape: "mirror", angle: 90, height: 0.4 }, null], ["image", "mask", { radius: 4 }, null],
    ["image", "mask", { shape: "circle", radius: 4 }, "mask.radius"], ["image", "mask", { angle: 30 }, "mask.angle"], ["image", "mask", { shape: "linear", height: 0.4 }, "mask.height"], ["image", "mask", { shape: "mirror", width: 0.4 }, "mask.width"],
    ["image", "mask", "none", "mask"], ["image", "mask", { shape: "none" }, "mask.shape"], ["image", "mask", { shape: "blob" }, "mask.shape"], ["image", "mask", { fether: 2 }, "mask.fether"],
    ["image", "mask", { feather: -1 }, "mask.feather"], ["image", "mask", { width: -0.5 }, "mask.width"], ["image", "mask", { invert: 1 }, "mask.invert"], ["image", "mask", { radius: -1 }, "mask.radius"],
    ["image", "shadow", true, null], ["image", "shadow", { color: "black", x: -4, y: 8, blur: 0 }, null],
    ["image", "shadow", { blurr: 2 }, "shadow.blurr"], ["image", "shadow", { blur: -1 }, "shadow.blur"], ["image", "shadow", { x: "4" }, "shadow.x"], ["image", "shadow", { color: "nocolour" }, "shadow.color"],
    ["image", "border", { color: "white", width: 0 }, null], ["image", "border", { width: -2 }, "border.width"], ["image", "border", { size: 2 }, "border.size"],
    ["text", "stroke", { color: "black", width: 3 }, null], ["shape", "stroke", { width: -1 }, "stroke.width"], ["text", "stroke", { width: "3px" }, "stroke.width"], ["shape", "stroke", { colour: "red" }, "stroke.colour"],
    ["color", "gradient", { colors: ["red", "blue"], angle: -45 }, null], ["text", "gradient", { colors: [] }, "gradient.colors"], ["shape", "gradient", { colors: "red" }, "gradient.colors"],
    ["color", "gradient", { colors: ["red", "nocolour"] }, "gradient.colors[1]"], ["color", "gradient", { angle: "45deg" }, "gradient.angle"], ["color", "gradient", { stops: [] }, "gradient.stops"],
    ["text", "glow", "#fff", null], ["text", "glow", { color: "#fff", blur: -3 }, "glow.blur"], ["text", "glow", { radius: 3 }, "glow.radius"],
    ["text", "background", { color: "red", padding: 0, radius: 0 }, null], ["text", "background", { padding: -1 }, "background.padding"], ["text", "background", { radius: -1 }, "background.radius"], ["text", "background", { pad: 1 }, "background.pad"],
    ["text", "enter", { type: "pop", duration: "300ms", ease: "linear" }, null], ["text", "enter", { type: "pop", durration: 1 }, "enter.durration"],
    ["text", "enter", { type: "pop", duration: 0 }, "enter.duration"], ["text", "exit", { type: "fade", duration: -1 }, "exit.duration"], ["text", "exit", { type: "fade", ease: "easeOut" }, "exit.ease"],
    ["image", "transition", { type: "crossfade", duration: -0.5 }, "transition.duration"], ["image", "transition", { type: "crossfade", ease: "nope" }, "transition.ease"], ["image", "transition", { type: "crossfade", amount: 2 }, "transition.amount"],
    ["image", "motion", { type: "pulse", amount: 0, freq: 2 }, null], ["image", "motion", { type: "ken_burns", amount: -1 }, "motion.amount"], ["image", "motion", { type: "ken_burns", amount: "2" }, "motion.amount"],
    ["image", "motion", { type: "shake", freq: 2 }, "motion.freq"], ["image", "motion", { type: "float", freq: -1 }, "motion.freq"], ["image", "motion", { type: "shake", duration: 1 }, "motion.duration"],
    ["captions", "words", [{ word: "a", s: "500ms", e: 1 }], null], ["captions", "words", [{ text: "a", start: 0, end: 1, confidence: 1 }], "words[0].confidence"],
    ["captions", "words", ["a"], "words[0]"], ["captions", "words", [{ text: 3, start: 0, end: 1 }], "words[0].text"], ["captions", "words", [{ text: "a", start: true, end: 1 }], "words[0].start"],
    ["image", "effects", [{ type: "glitch", intensity: 1, start: "1s", duration: 0.5 }, { type: "flash", at: -0.1 }, { type: "rgb_split", amount: -8 }, { type: "hue", degrees: -90 }], null],
    ["image", "size", [120, "50%"], null], ["image", "size", [0, 40], "size"], ["image", "size", [40], "size"], ["image", "size", ["wide", 40], "size"],
    ["image", "focus", [0, 1], null], ["image", "focus", [1.5, 0.5], "focus"], ["image", "focus", ["0.5", 0.5], "focus"],
    ["image", "keyframes", { scale: [{ t: "500ms", value: 1, ease: "linear" }, [1, 2]] }, null], ["image", "keyframes", { scale: [{ t: 0, v: 1, esae: "linear" }] }, "keyframes.scale"],
    ["image", "keyframes", { opacity: [["soon", 1]] }, "keyframes.opacity"], ["image", "keyframes", { x: [[0, "10%"]] }, "keyframes.x"], ["image", "keyframes", { x: [[0, 1, "linear", 2]] }, "keyframes.x"],
    ...([["glitch", "intensity", 2], ["vhs", "intensity", -0.1], ["brightness", "amount", -1], ["contrast", "amount", -1], ["saturate", "amount", -1], ["rgb_split", "amount", "8"], ["letterbox", "ratio", 0],
      ["strobe", "freq", 0], ["blur", "radius", -1], ["hue", "degrees", "90"], ["grain", "start", -1], ["grain", "duration", 0], ["flash", "at", "soon"]] as const)
      .map(([type, k, v]): [string, string, unknown, string] => ["image", "effects", [{ type, [k]: v }], `effects[0].${k}`]),
  ];
  const wrong = rows.flatMap(([type, field, value, path]) => {
    const got = errorsOf({ ...clips[type], [field]: value });
    const ok = path === null ? !got.length : got.length === 1 && got[0].path.endsWith(`<k>.${path}`) && !!got[0].message;
    return ok ? [] : [{ type, field, value, want: path, got: got.map((i: any) => i.path) }];
  });
  check(`${rows.length} rows: unknown sub-fields, wrong types and unrenderable values are refused at their path, the rest accepted`, !wrong.length, wrong);
  const global = errorsOf(clips.color, [{ type: "vignette", intensity: 3 }]);
  check("  settings.effects params are ranged too", global.length === 1 && global[0].path === "$.settings.effects[0].intensity", global);
  { // {type: "none"} is off, as the string is: no overlap, no animation
    const off = newTimeline(64, 64, 30);
    off.tracks.find((t: any) => t.id === "main")!.clips.push({ id: "p", type: "color", start: 0, duration: 2 }, { id: "q", type: "color", start: 0, duration: 2, transition: { type: "none" } });
    resolve(off);
    check("  a transition of type none overlaps nothing, as the string \"none\"", off.tracks.find((t: any) => t.id === "main")!.clips[1].start === 2 && !validate(off).some((i: any) => i.level === "error"), off.tracks[0]);
  }
  { // update_clip merges objects, so a changed shape can leave a sub-field behind: the hint says how to drop it
    const stale = errorsOf({ ...clips.image, mask: { shape: "circle", radius: 4 }, motion: { type: "shake", freq: 2 } });
    check("  a sub-field the shape or motion does not read: the hint says to set it to null", stale.length === 2 && /radius: null/.test(stale[0].hint ?? "") && /freq: null/.test(stale[1].hint ?? ""), stale);
  }
  const styled = [...Object.keys(TEXT_PRESETS).map((n) => [n, { type: "text", text: "hi", ...expandPreset("text", n, "hi", {}) }] as const),
    ...Object.keys(CAPTION_PRESETS).map((n) => [n, { ...clips.captions, ...expandPreset("captions", n, "hi", {}) }] as const)]
    .flatMap(([n, c]) => errorsOf(c).map((i: any) => [n, i.path, i.message]));
  check("  every text and caption preset is accepted", !styled.length, styled);
  // what the program itself writes passes the same validator: every template, direction, composition and library preview, and the examples
  {
    const { TEMPLATES } = await import("../src/presets.ts");
    const { DIRECTIONS } = await import("../src/directions.ts");
    const { COMPOSITIONS, sampleParams } = await import("../src/motion.ts");
    const { LOOKS } = await import("../src/color.ts");
    const { EFFECTS, TRANSITIONS } = await import("../src/schema.ts");
    const still = join(m, "p.png"), tone = join(tmp, "shipped.wav");
    ff("-f", "lavfi", "-i", "sine=frequency=440:duration=8", tone);
    const bed = [{ op: "add_clip", track: "main", src: still, duration: 3 }, { op: "add_clip", track: "main", src: still, duration: 3 }, { op: "add_clip", track: "text", text: "Hi", at: 0, duration: 2 }];
    const perTemplate: Record<string, Record<string, unknown>> = { listicle: { items: [{ text: "One", media: still }, { text: "Two", media: still }] } };
    const args: Record<string, unknown> = { media: [still, still], music: tone, title: "Hi", text: "Hi", author: "Me", hook: "Hook", cta: "Go", points: ["One", "Two"], };
    const example = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", "examples", name), "utf8"), (_, v) =>
      typeof v === "string" ? v.replace(/\/ABS\/[\w/.-]+?\.(mp4|jpg|png|mp3)/g, (_m, ext) => (ext === "mp3" ? tone : ext === "mp4" ? join(m, "a.mp4") : still)) : v).ops
      .filter((op: any) => op.op !== "add_voiceover" && op.op !== "snap_to_beats");
    const cases: [string, any[]][] = [
      ...Object.entries(TEMPLATES).map(([name, t]): [string, any[]] => [`template ${name}`, [{ op: "apply_template", name, ...Object.fromEntries(Object.keys(t.args).map((k) => [k, perTemplate[name]?.[k] ?? args[k]]).filter(([, v]) => v !== undefined)) }]]),
      ...Object.keys(DIRECTIONS).map((name): [string, any[]] => [`direction ${name}`, [...bed, { op: "apply_direction", name }]]),
      ...Object.keys(COMPOSITIONS).map((name): [string, any[]] => [`composition ${name}`, [{ op: "add_composition", name, at: 0, duration: 3, params: sampleParams(name, still) }]]),
      ["every look, effect and transition", [...Object.keys(LOOKS).map((look) => ({ op: "add_clip", track: "main", src: still, duration: 1, color: { look } })),
        ...Object.keys(EFFECTS).map((type) => ({ op: "add_effect", type })), ...TRANSITIONS.map((type) => ({ op: "add_clip", track: "main", src: still, duration: 2, transition: { type, duration: 0.3 } }))]],
      ["the reels example", example("reels-promo.ops.json")], ["the template example", example("template-promo.json")],
    ];
    const failed: unknown[] = [];
    for (const [i, [name, ops]] of cases.entries()) {
      try {
        const p = join(tmp, `shipped-${i}`);
        api.create(p, { preset: "reels" });
        await applyLatest(p, ops);
        const tl = (await api.info(p, "json")).timeline;
        const errors = validate(tl).filter((i: any) => i.level === "error");
        if (errors.length) failed.push([name, errors.slice(0, 3)]);
      } catch (e: any) { failed.push([name, e.code, e.message]); }
    }
    check(`  ${cases.length} shipped templates, directions, compositions, presets and examples are accepted`, !failed.length, failed);
  }
  { // a direction sets the title's type: nothing of the old type is left to override its preset
    const p = join(tmp, "shipped-type");
    api.create(p, { preset: "reels" });
    await applyLatest(p, [{ op: "add_clip", track: "text", id: "t", text: "Hi", at: 0, duration: 2, weight: 100, reveal: { unit: "word" } }, { op: "apply_direction", name: "playful" }]);
    const tl = (await api.info(p, "json")).timeline;
    const t = tl.tracks.flatMap((x: any) => x.clips).find((c: any) => c.id === "t") as any;
    check("apply_direction replaces a title's weight and reveal with its preset's", t.weight === undefined && t.reveal === undefined, t);
  }
  // until_end and an attached length both set the duration: the op and validate refuse the pair
  const [base] = await applyOps(null as any, newTimeline(64, 64, 30), [
    { op: "add_clip", track: "main", type: "color", id: "bg", duration: 10 },
    { op: "add_clip", track: "overlay", type: "color", id: "a", at: 1, duration: 2 }]);
  const pinned = { op: "add_clip", track: "text", type: "color", id: "b", attach_to: "a", match_duration: true };
  const refusal = (ops: any[]) => applyOps(null as any, structuredClone(base), ops).then(() => null, (e: any) => e);
  const refused = [
    await refusal([{ ...pinned, until_end: true }]),
    await refusal([pinned, { op: "update_clip", id: "b", set: { until_end: true } }]),
    await refusal([{ ...pinned, match_duration: false, until_end: true }, { op: "update_clip", id: "b", set: { match_duration: true } }]),
  ];
  check("until_end with match_duration:true on an attached clip is refused with a hint (add, and either update)",
    refused.every((e) => e?.code === "bad_value" && /until_end/.test(e.message) && !!e.hint), refused.map((e) => e && [e.code, e.message]));
  const [hand] = await applyOps(null as any, structuredClone(base), [pinned]);
  hand.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === "b")!.until_end = true;
  const both = validate(hand).filter((i: any) => i.level === "error");
  check("  and validate reports it once", both.length === 1 && both[0].path.endsWith("<b>.match_duration") && !!both[0].hint, both);
}
console.log("copy: the event loop stays free");
{
  const { copyFile, copyFileToFree } = await import("../src/safe-write.ts");
  const dir = join(tmp, "free-copy");
  mkdirSync(join(dir, "a"), { recursive: true });
  const src = join(dir, "a", "clip.bin"), other = join(dir, "clip.bin"), body = randomBytes(8 << 20);
  writeFileSync(src, body);
  writeFileSync(other, "another source");
  const out = join(dir, "out");
  mkdirSync(out);
  const to = join(out, "clip.bin"), name = (i: number) => join(out, i ? "clip-" + i + ".bin" : "clip.bin");

  const running = copyFile(src, to, dir), during = existsSync(to);
  await running;
  check("copyFile returns to its caller before the file is there, then it is whole", !during && readFileSync(to).equals(body), during);
  rmSync(to);

  const stop = new AbortController(), reason = new Error("stopped by the caller");
  const cancelled = Promise.resolve(copyFile(src, to, dir, stop.signal)).then(() => "done", (e) => e);
  stop.abort(reason);
  check("a copy cancelled on the way ends with the signal's reason and leaves neither the file nor a temp", (await cancelled) === reason && readdirSync(out).length === 0, readdirSync(out));

  // the name is taken when the content lands: two copies that start together never replace each other
  const got = await Promise.all([copyFileToFree(src, name, dir), copyFileToFree(other, name, dir)]);
  check("two copies started together into the same name both keep their own content", new Set(got).size === 2 && readFileSync(got[0]).equals(body) && readFileSync(got[1], "utf8") === "another source" && readdirSync(out).length === 2, [got, readdirSync(out)]);
}

// ---------------------------------------------------------------- large deletion guard
console.log("large deletion");
{
  const L = join(tmp, "large"), a = join(m, "a.mp4"), b = join(m, "b.mp4"), talk = join(tmp, "large-talk.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=8", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,0,1)+between(t,3,4)+between(t,6,7))':s=48000:d=8", "-shortest", "-pix_fmt", "yuv420p", talk);
  api.create(L, { preset: "square" });
  const ids = [0, 1, 2, 3, 4, 5].map((i) => `s${i}`);
  await applyLatest(L, ids.map((id, i) => ({ op: "add_clip", track: "main", src: a, id, in: i, duration: 1 })));
  const disk = () => readFileSync(join(L, "project.json"), "utf8"), saved = disk();
  const timeline = async () => structuredClone((await api.info(L, "json")).timeline) as any;
  /** the error of a dry run of ops (nothing is saved), or "ok" */
  const dry = (ops: any[], o: { allowLargeDelete?: boolean; only?: string[] } = {}) => api.apply(L, ops, { dryRun: true, ...o }).then(() => "ok", (e: any) => e);
  const passes = async (what: string, ops: any[]) => { const r = await dry(ops); check(`not a large deletion: ${what}`, r === "ok", r === "ok" ? r : r.toJSON?.() ?? r); };
  const stopped = async (what: string, ops: any[]) => { const r = await dry(ops); check(`a large deletion: ${what}`, r !== "ok" && r.code === "large_delete", r === "ok" ? r : r.toJSON?.() ?? r); };
  const removes = (list: string[]) => list.map((id) => ({ op: "remove_clip", id }));

  const r: any = await applyLatest(L, removes(ids.slice(0, 4))).then(() => "applied", (e: any) => e);
  check("removing 4 of 6 clips is refused: large_delete says what would go, nothing is saved", r !== "applied" && r.code === "large_delete" && r.details?.deleted?.clips === 4 && r.details.deleted.of === 6 && near(r.details.deleted.seconds, 4) && near(r.details.deleted.share, 0.667, 0.01)
    && r.details.deleted.ids.join() === "s0,s1,s2,s3" && /4 of 6 clips/.test(r.message) && /allow_large_delete/.test(r.hint) && disk() === saved, r === "applied" ? r : r.toJSON());
  await stopped("remove_track of the whole storyline", [{ op: "remove_track", id: "main" }]);
  const empty = await timeline();
  for (const t of empty.tracks) t.clips = [];
  await stopped("replace_timeline with an empty one", [{ op: "replace_timeline", timeline: empty }]);
  await stopped("start over with other footage", [...removes(ids), ...ids.map((_, i) => ({ op: "add_clip", track: "main", src: b, in: i, duration: 1 }))]);
  await passes("one or two clips, under the floor of three", removes(["s0", "s1"]));
  check("  allowLargeDelete applies it", await dry(removes(ids.slice(0, 4)), { allowLargeDelete: true }) === "ok");
  check("  so does only naming every deleted clip", await dry(removes(ids.slice(0, 4)), { only: ids.slice(0, 4) }) === "ok");
  const partly = await dry(removes(ids.slice(0, 4)), { only: ids.slice(0, 3) });
  check("  only that misses one of them is out_of_scope as before", partly !== "ok" && partly.code === "out_of_scope", partly);

  await passes("moves and splits", [{ op: "move_clip", id: "s0", index: 5 }, { op: "split_clip", id: "s3", at: 2.5 }]);
  await passes("every clip trimmed", ids.map((id) => ({ op: "trim_clip", id, trim_end: 0.6 })));
  const renamed = await timeline();
  for (const [i, c] of renamed.tracks.find((t: any) => t.id === "main").clips.entries()) c.id = `new${i}`;
  await passes("every clip renamed", [{ op: "replace_timeline", timeline: renamed }]);
  const elsewhere = await timeline();
  const key = elsewhere.tracks.find((t: any) => t.id === "main").clips[0].asset;
  elsewhere.assets[key].path = b;
  await stopped("replace_timeline that keeps every id and asset id but points them at another file", [{ op: "replace_timeline", timeline: elsewhere }]);
  await passes("the asset relinked to a file that moved or was replaced", [{ op: "relink_asset", id: key, path: b }]);
  await passes("rebuilt from the same stretches of the same file", [...removes(ids), ...ids.map((_, i) => ({ op: "add_clip", track: "main", src: a, id: `re${i}`, in: i, duration: 1 }))]);
  await passes("regrouped into a compound and expanded again", [{ op: "make_compound", ids: ids.slice(0, 4), id: "g" }, { op: "expand_compound", id: "g" }]);
  await passes("sound detached", ids.map((id) => ({ op: "detach_audio", id })));
  await applyLatest(L, [{ op: "make_compound", ids: ids.slice(0, 4), id: "g" }]);
  await stopped("a compound removed counts the clips inside it", removes(["g"]));
  await applyLatest(L, [{ op: "expand_compound", id: "g" }, ...ids.map((id) => ({ op: "detach_audio", id }))]);
  const sounds = (await timeline()).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "audio").map((c: any) => c.id);
  await stopped("the detached sound removed from muted videos", removes(sounds));
  await passes("the detached sound put back on its videos", ids.map((id) => ({ op: "attach_audio", id })));
  await applyLatest(L, ids.map((id) => ({ op: "attach_audio", id })));

  const words = (text: string) => text.split(" ").map((w, i) => ({ text: w, start: i * 0.4, end: i * 0.4 + 0.3 }));
  await applyLatest(L, [0, 1, 2, 3, 4, 5, 6].map((i) => ({ op: "add_captions", track: "text", id: `cc${i}`, words: words("one two"), at: i * 0.8 })));
  const caps = (await timeline()).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "captions").map((c: any) => c.id);
  await passes("captions deleted and made again with other words", [...removes(caps), { op: "add_captions", words: words("three four five") }]);
  await stopped("7 of 13 clips are captions: deleted with nothing in their place", removes(caps));
  await api.apply(L, removes(caps), { revision: (await api.info(L, "json")).revision, allowLargeDelete: true });

  await applyLatest(L, [{ op: "add_clip", track: "overlay", src: talk, id: "talk", at: 0 }]);
  await passes("remove_silence on a mostly silent talking head", [{ op: "remove_silence", id: "talk", padding: 0 }]);
  const pieces = (await applyLatest(L, [{ op: "remove_silence", id: "talk", padding: 0 }])).results[0].segments;
  await stopped("most of the pieces of a split talking head removed", removes([...pieces, "s0", "s1", "s2"]));

  let requests = 0;
  const tts = createServer((q, s) => { requests++; q.resume(); s.writeHead(500); s.end(); });
  await new Promise<void>((ok) => tts.listen(0, "127.0.0.1", ok));
  const url = process.env.AGENTCUT_TTS_URL;
  process.env.AGENTCUT_TTS_URL = `http://127.0.0.1:${(tts.address() as any).port}/v1`;
  try {
    const spoken: any = await applyLatest(L, [...removes(ids), { op: "remove_clip", id: "talk" }, { op: "add_voiceover", text: "Hello there.", voice: "openai:alloy" }]).then(() => "applied", (e: any) => e);
    check("a refused batch that speaks makes no request to the speech provider", spoken.code === "large_delete" && requests === 0, { code: spoken.code ?? spoken, message: spoken.message, requests });
  } finally {
    if (url === undefined) delete process.env.AGENTCUT_TTS_URL; else process.env.AGENTCUT_TTS_URL = url;
    tts.close();
  }
}

await (await import("./take-rows.ts")).takesRows(tmp);
await (await import("./rough-rows.ts")).roughRows(tmp);

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
