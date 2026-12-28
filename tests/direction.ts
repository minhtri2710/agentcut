// Creative directions (src/directions.ts, op apply_direction): three directions applied to the same footage give three different edits, as ordinary fields of the
// clips that were already there. Checked: what each direction chose (shot windows from the moment catalog, lengths, look, motion, transitions, type, mix, beats),
// stable ids, one undo step, the result reviewed (safe layout, pace, beats), frames that seek the same, no-catalog and no-music behaviour, refusals.
// Run: bun tests/direction.ts [--keep]          (needs ffmpeg on PATH)
import { createHash } from "node:crypto";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, undoLatest } from "./harness.ts";

const tmp = makeTmp("direction");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();
const P = join(tmp, "proj"), M = join(P, "media"), S = "size=360x640:rate=30";
api.create(P, { preset: "reels" });
// shared footage: three 12 s sources; the first has a soft stretch (blurred 0-4 s) then sharp, so a window the direction picks is not simply the head
ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=4,gblur=sigma=14", "-f", "lavfi", "-i", "testsrc2=" + S + ":duration=8", "-filter_complex", "[0][1]concat=n=2:v=1:a=0,format=yuv420p[v]", "-map", "[v]", join(M, "a.mp4"));
ff("-f", "lavfi", "-i", "rgbtestsrc=" + S + ":duration=12", "-pix_fmt", "yuv420p", join(M, "b.mp4"));
ff("-f", "lavfi", "-i", "smptebars=" + S + ":duration=12", "-pix_fmt", "yuv420p", join(M, "c.mp4"));
ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=40", "-ac", "2", join(M, "bed.wav")); // a beat every 0.5 s
await applyLatest(P, [...["a", "b", "c"].map((n) => ({ op: "import_media", path: join(M, n + ".mp4"), id: n })), { op: "import_media", path: join(M, "bed.wav"), id: "bed" }]);
const shot = (id: string, asset: string, d: number, at: number) => ({ op: "add_clip", track: "main", asset, in: at, duration: d, id });
await applyLatest(P, [shot("s1", "a", 7, 0), shot("s2", "b", 0.6, 1), shot("s3", "c", 2.3, 2), shot("s4", "a", 9, 1), shot("s5", "b", 2, 6), shot("s6", "c", 0.5, 8)]);
await applyLatest(P, [{ op: "add_clip", track: "text", text: "Mimi the poodle", attach_to: "s2", offset: 0.1, duration: 0.9, id: "ti" }, { op: "add_clip", track: "music", asset: "bed", at: 0, until_end: true, id: "mu" }]);
await api.moments.index(P);

const tl = async () => (await api.info(P, "json")).timeline as any;
const clips = (t: any, id?: string) => t.tracks.flatMap((x: any) => x.clips).filter((c: any) => !id || c.id === id);
const one = (t: any, id: string) => clips(t, id)[0];
const main = (t: any) => t.tracks.find((x: any) => x.id === "main").clips as any[];
const digest = (t: any) => createHash("sha1").update(JSON.stringify(t.tracks)).digest("hex");
const before = await tl(), revBefore = (await api.info(P)).revision;

console.log("refusals");
const refused = await api.apply(P, [{ op: "apply_direction", name: "tendr" }], { revision: revBefore }).then(() => null, (e: any) => e);
check("an unknown direction is bad_direction, with the nearest name and the list", refused?.code === "bad_direction" && /tender/.test(refused.hint) && /playful/.test(refused.hint), refused);
const missing = await api.apply(P, [{ op: "apply_direction", name: "tender", ids: ["nope"] }], { revision: revBefore }).then(() => null, (e: any) => e);
check("  a shot that is not on the primary storyline is not_found, nothing changed", missing?.code === "not_found" && digest(await tl()) === digest(before), missing);

const made: Record<string, any> = {}, outcome: Record<string, any> = {};
for (const name of ["tender", "playful", "cinematic"]) {
  console.log("direction " + name);
  const rev = (await api.info(P)).revision;
  const r = await applyLatest(P, [{ op: "apply_direction", name }]);
  outcome[name] = r.results[0];
  made[name] = await tl();
  const m = main(made[name]);
  check("one revision; the same clips with the same ids, nothing added or removed", (await api.info(P)).revision === rev + 1 && JSON.stringify(clips(made[name]).map((c: any) => c.id)) === JSON.stringify(clips(before).map((c: any) => c.id)), clips(made[name]).map((c: any) => c.id));
  check("  every shot has the direction's look and motion, and every cut but the first its transition", m.every((c: any, i: number) => c.color?.look === ({ tender: "portra", playful: "vivid", cinematic: "teal_orange" } as any)[name] && c.motion === ({ tender: "ken_burns", playful: "pulse", cinematic: "zoom_slow" } as any)[name]
    && (i === 0 ? !c.transition : c.transition?.type === ({ tender: "crossfade", playful: "zoom", cinematic: "dip_black" } as any)[name])), m.map((c: any) => [c.id, c.color, c.motion, c.transition]));
  check("  the title takes the direction's type and sits inside the safe area; the music takes its gain and ducking", one(made[name], "ti").preset === undefined && one(made[name], "ti").font_size > 0
    && made[name].tracks.find((x: any) => x.role === "music").volume === ({ tender: 0.7, playful: 0.5, cinematic: 0.85 } as any)[name] && made[name].tracks.find((x: any) => x.role === "music").duck === ({ tender: -14, playful: -22, cinematic: -16 } as any)[name], [one(made[name], "ti"), made[name].tracks.find((x: any) => x.role === "music")]);
  const rv = await api.review(P, { black: false, beats: [] }) as any;
  check("  review finds no title outside the safe area and no pacing_monotone in the result", !rv.findings.some((f: any) => f.type === "text_unsafe" || f.type === "pacing_monotone"), rv.findings.filter((f: any) => f.type === "text_unsafe" || f.type === "pacing_monotone"));
  await undoLatest(P, 1);
  check("  one undo restores the cut exactly", digest(await tl()) === digest(before), (await api.info(P)).revision);
}

console.log("three directions, one footage");
const len = (n: string) => main(made[n]).map((c: any) => c.duration);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
check("the pace differs: playful cuts are short, tender medium, cinematic long (mean shot length of the same six shots)", mean(len("playful")) < mean(len("tender")) && mean(len("tender")) < mean(len("cinematic")), ["tender", "playful", "cinematic"].map((n) => [n, +mean(len(n)).toFixed(2)]));
const looks = new Set(["tender", "playful", "cinematic"].map((n) => JSON.stringify([main(made[n])[0].color, main(made[n])[0].motion, main(made[n])[1].transition.type, one(made[n], "ti").font_size, one(made[n], "ti").stroke, one(made[n], "ti").letter_spacing])));
check("  the styling differs in all of look, motion, transition and type", looks.size === 3, [...looks]);

console.log("shot choices from the catalog");
const s1 = one(made.tender, "s1"), s4 = one(made.cinematic, "s4");
check("a shot cut down keeps its best-measured window, not its head: s1 (7 s, blurred for its first 4 s) is cut to a 4 s window, and the sharpest one is the last it can start, at 3 s", Math.abs(s1.in - 3) < 1e-6 && s1.duration <= 5 && /best-measured window/.test(outcome.tender.shots.find((x: any) => x.id === "s1").length), [s1.in, s1.duration, outcome.tender.shots[0]]);
check("  the source of the window stays inside the file and the clip its source range (in + duration <= 12)", ["tender", "playful", "cinematic"].every((n) => main(made[n]).every((c: any) => c.in >= 0 && c.in + c.duration <= 12 + 1e-6)), main(made.playful).map((c: any) => [c.id, c.in, c.duration]));
check("  a shot already inside the range is kept (s3 is 2.3 s: inside the tender range 3-5? no, held; inside playful 0.8-1.6? no, cut) and each row says why", outcome.tender.shots.every((x: any) => typeof x.length === "string" && x.length.length > 5), outcome.tender.shots);

console.log("beats");
// a clip's length includes the overlap of the transition into the next one: the cuts are where the clips start
const starts = (t: any) => { const m = main(t); let at = 0; return m.map((c: any, i: number) => { if (i) at += m[i - 1].duration - (c.transition?.duration ?? 0); return +at.toFixed(3); }); };
const gaps = (t: any) => starts(t).slice(1).map((s: number, i: number) => +(s - starts(t)[i]).toFixed(3));
const offBeat = async () => ((await api.review(P, { black: false, beats: "music" })) as any).findings.filter((f: any) => f.type === "cut_off_beat");
// the title on s2 (15 chars) needs 0.1 + 1 s to be read: a cut on every beat (0.5 s) would leave it too little, so the spacing widens to every second beat
let r = await applyLatest(P, [{ op: "apply_direction", name: "playful" }]);
check("playful with a title to read: the cuts widen from every beat to every second beat (1 s apart), the result says so, and review finds none off the beat",
  /every 2 beat\(s\) of mu \(wider than the direction's 1/.test(r.results[0].beats) && gaps(await tl()).slice(1, -1).every((g: number) => Math.abs(g - 1) < 0.02) && (await offBeat()).length === 0, [r.results[0].beats, gaps(await tl())]);
await undoLatest(P, 1);
const withTitle = digest(await tl());
await applyLatest(P, [{ op: "remove_clip", id: "ti" }]);
r = await applyLatest(P, [{ op: "apply_direction", name: "playful" }]);
check("  with no title to read the cuts are one beat apart (0.5 s), review finds none off the beat", /every 1 beat\(s\) of mu$/.test(r.results[0].beats) && gaps(await tl()).slice(1, -1).every((g: number) => Math.abs(g - 0.5) < 0.02) && (await offBeat()).length === 0, [r.results[0].beats, gaps(await tl())]);
await undoLatest(P, 2);
check("  two undos return to the cut with the title", digest(await tl()) === withTitle, 0);
await applyLatest(P, [{ op: "apply_direction", name: "cinematic" }]);
check("  cinematic cuts every fourth beat: 2 s apart, and review finds none off the beat", gaps(await tl()).slice(1, -1).every((g: number) => Math.abs(g - 2) < 0.02) && (await offBeat()).length === 0, gaps(await tl()));
await undoLatest(P, 1);
check("  and one more returns to it again", digest(await tl()) === withTitle, 0);

console.log("a bed shorter than the cut");
{
  const sp = join(M, "short.wav");
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=6", "-ac", "2", sp);
  await applyLatest(P, [{ op: "import_media", path: sp, id: "shortbed" }, { op: "update_clip", id: "mu", set: { asset: "shortbed", until_end: true } }]);
  const rs = await applyLatest(P, [{ op: "apply_direction", name: "cinematic" }]);
  check("when the bed's beats end before the cut does, the result names how many shots keep their lengths off the beat", /the bed's beats end after \d+ cut\(s\): the last \d+ shot\(s\) keep their lengths/.test(rs.results[0].beats), rs.results[0].beats);
  await undoLatest(P, 2);
}

console.log("titles");
{
  // a long title on a short shot, in the old style's y, box and tilt: the direction clears the old style, gives the shot the time to read it, and the title is safe
  await applyLatest(P, [{ op: "update_clip", id: "ti", set: { text: "Trốn trong tổ ong một mình", y: "17.4%", background: { color: "#ff0000", padding: 9 }, rotation: -3, match_duration: true, end_offset: 0.1 } }]);
  const w = await applyLatest(P, [{ op: "apply_direction", name: "playful" }]), t2 = await tl(), ti = one(t2, "ti");
  const shotOfTitle = main(t2).find((c: any) => c.id === "s2"), rvT = await api.review(P, { black: false }) as any;
  check("the old style of a title does not outlive the direction (no y, box or tilt of the old one)", ti.y === undefined && ti.background?.color === "#ffffff" && ti.background?.padding === 30 && ti.rotation === -6 && ti.preset === undefined && !!ti.position, ti);
  check("  the shot a title is attached to is long enough to read it (15 chars/s), and review finds the title neither unsafe nor too short", shotOfTitle.duration >= 0.1 + 26 / 15 - 1e-6 && !rvT.findings.some((f: any) => (f.type === "text_unsafe" || f.type === "text_too_short") && f.id === "ti"), [shotOfTitle.duration, rvT.findings.filter((f: any) => f.id === "ti")]);
  check("  the row says the title set the length", w.results[0].shots.find((x: any) => x.id === "s2").title_need > 0, w.results[0].shots.find((x: any) => x.id === "s2"));
  await undoLatest(P, 2);

  await applyLatest(P, [{ op: "update_clip", id: "ti", set: { text: "Trốn trong tổ ong một mình", match_duration: true, offset: "500ms", end_offset: "0:00.2" } }]);
  const ws = await applyLatest(P, [{ op: "apply_direction", name: "playful" }]), held = main(await tl()).find((c: any) => c.id === "s2");
  check("a title's offset and end offset given as time strings count in the time its shot needs", held.duration >= 0.7 + 26 / 15 - 1e-6 && ws.results[0].shots.find((x: any) => x.id === "s2").title_need > 0, [held, ws.results[0].shots.find((x: any) => x.id === "s2")]);
  await undoLatest(P, 2);
}

console.log("seek");
const hashOf = async (t: number) => createHash("sha1").update((await api.frameImage(P, t, { scale: 0.25 })).data).digest("hex");
const times = [0.2, 1.5, 3.1, 6.2, 9.9];
const a1 = await Promise.all(times.map(hashOf)), a2 = await Promise.all([...times].reverse().map(hashOf));
check("the frame at a time is the same whatever was drawn before it (seek order does not change a picture)", JSON.stringify(a1) === JSON.stringify(a2.reverse()), { a1, a2 });
check("  the pictures at different times differ (the motion and the title are not frozen)", new Set(a1).size === times.length, a1);
await undoLatest(P, 1);

console.log("beats: a selection retimes only what it names; the cuts follow the beats the music is heard to play");
{
  const bp = join(tmp, "beatproj"), bm = join(bp, "media");
  api.create(bp, { preset: "reels" });
  for (const n of ["p", "q", "r", "t"]) ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=6", "-pix_fmt", "yuv420p", join(bm, n + ".mp4"));
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=30", "-ac", "2", join(bm, "b120.wav")); // 120 BPM: a beat every 0.5 s
  await applyLatest(bp, [...["p", "q", "r", "t"].map((n) => ({ op: "import_media", path: join(bm, n + ".mp4"), id: n })), { op: "import_media", path: join(bm, "b120.wav"), id: "b120" }]);
  await applyLatest(bp, ["p", "q", "r", "t"].map((a, i) => ({ op: "add_clip", track: "main", asset: a, in: 0, duration: 3, id: "s" + (i + 1) })));
  // the bed starts at 0.25 s of the timeline, plays from 0.7 s of its file at speed 1.25; a second bed on a muted music track must not count
  await applyLatest(bp, [{ op: "add_clip", track: "music", asset: "b120", at: 0.25, in: 0.7, speed: 1.25, until_end: true, id: "mu" }, { op: "add_track", id: "mute", role: "music", kind: "audio", muted: true }, { op: "add_clip", track: "mute", asset: "b120", at: 0, until_end: true, id: "mu2" }]);
  const lens = async () => ((await api.info(bp, "json")).timeline.tracks.find((x: any) => x.id === "main").clips as any[]).map((c) => c.duration);
  const startsOf = async () => { const l = (await api.info(bp, "json")).timeline.tracks.find((x: any) => x.id === "main").clips as any[]; let at = 0; return l.map((c, i) => { if (i) at += l[i - 1].duration - (c.transition?.duration ?? 0); return +at.toFixed(3); }); };
  const before = await lens();
  await api.apply(bp, [{ op: "apply_direction", name: "playful", ids: ["s2"] }], { revision: (await api.info(bp)).revision, author: "test" });
  const after = await lens();
  check("ids: [s2] (playful, music bed): s1, s3 and s4 keep their lengths exactly", after[0] === before[0] && after[2] === before[2] && after[3] === before[3], { before, after });
  await undoLatest(bp, 1);
  await api.apply(bp, [{ op: "apply_direction", name: "playful", ids: ["s1", "s3"] }], { revision: (await api.info(bp)).revision, author: "test" });
  const nc = await lens();
  check("a noncontiguous selection [s1, s3]: s2 (between them) and s4 (after them) keep their lengths", nc[1] === before[1] && nc[3] === before[3], { before, nc });
  await undoLatest(bp, 1);
  await applyLatest(bp, [{ op: "apply_direction", name: "playful" }]);
  const st = await startsOf(), rv: any = await api.review(bp, { black: false, beats: "music" });
  const off = rv.findings.filter((f: any) => f.type === "cut_off_beat");
  // the beats review compares the cuts with: the bed's source beats (every 0.5 s) at 0.25 + (x - 0.7) / 1.25 on the timeline
  const tlBeats: number[] = []; for (let x = 0; x < 30; x += 0.5) { const t = 0.25 + (x - 0.7) / 1.25; if (t >= 0.25 - 1e-6) tlBeats.push(t); }
  const onTl = st.slice(1).every((s) => tlBeats.some((b) => Math.abs(b - s) < 0.04));
  check("the whole cut with an offset, in-point and speed on the bed and a muted second bed: every cut is on a beat of the timeline (not of the file), review finds none off the beat", onTl && off.length === 0, { starts: st, off: off.map((f: any) => f.t), tlBeats: tlBeats.slice(0, 12) });
}

console.log("beats: a cut never holds a shot past the end of its file");
{
  const op = join(tmp, "overproj"), om = join(op, "media");
  api.create(op, { preset: "reels" });
  for (const n of ["o1", "o2", "o3"]) ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=0.8", "-pix_fmt", "yuv420p", join(om, n + ".mp4")); // each file holds 0.8 s
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.95))':s=44100:d=30", "-ac", "2", join(om, "slow.wav")); // a beat every 0.95 s, two of them inside the 2 s cut: a cut on each would hold a 0.8 s file past its end
  await applyLatest(op, [...["o1", "o2", "o3"].map((n) => ({ op: "import_media", path: join(om, n + ".mp4"), id: n })), { op: "import_media", path: join(om, "slow.wav"), id: "slow" }]);
  await applyLatest(op, ["o1", "o2", "o3"].map((a, i) => ({ op: "add_clip", track: "main", asset: a, in: 0, duration: 0.8, id: "q" + (i + 1) })));
  await applyLatest(op, [{ op: "add_clip", track: "music", asset: "slow", at: 0, until_end: true, id: "bed" }]);
  const r = await applyLatest(op, [{ op: "apply_direction", name: "playful" }]);
  const clips = ((await api.info(op, "json")).timeline.tracks.find((x: any) => x.id === "main").clips as any[]);
  const held = clips.filter((c) => c.in + c.duration > 0.8 + 0.05);
  check("a bed whose beats would hold a 0.8 s file for 1 s: no shot is held past its file (no frozen picture), the result says the cut was not snapped and why", held.length === 0 && /not snapped/.test(r.results[0].beats) && /past the end of its file/.test(r.results[0].beats), { beats: r.results[0].beats, lens: clips.map((c) => [c.in, c.duration]) });
  const rv: any = await api.review(op, { black: false });
  check("  and review finds no frozen tail in the result", !rv.findings.some((f: any) => /frozen|past the end/.test(f.type + f.message)), rv.findings.map((f: any) => f.type));
}

console.log("detached sound and a sound that outlasts the picture");
{
  const dp = join(tmp, "detached"), dm = join(dp, "media");
  api.create(dp, { preset: "square" });
  ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=2", "-f", "lavfi", "-i", "sine=d=5", "-pix_fmt", "yuv420p", join(dm, "v.mp4")); // 2 s of picture, 5 s of sound
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=30", "-ac", "2", join(dm, "m.wav"));
  await applyLatest(dp, [{ op: "import_media", path: join(dm, "v.mp4"), id: "v" }, { op: "import_media", path: join(dm, "m.wav"), id: "m" }]);
  await applyLatest(dp, [...["v1", "v2"].map((id) => ({ op: "add_clip", track: "main", asset: "v", duration: 1.55, id })), { op: "detach_audio", id: "v1" }, { op: "add_clip", track: "music", asset: "m", duration: 15, id: "bed" }]);
  const r = await applyLatest(dp, [{ op: "apply_direction", name: "playful" }]);
  const t = (await api.info(dp, "json")).timeline as any, pic = one(t, "v1"), snd = clips(t).find((c: any) => c.type === "audio" && c.attach_to === "v1");
  check("a shot retimed onto the beats takes its detached sound with it: same in-point and length", /cuts on every/.test(r.results[0].beats) && snd && Math.abs(snd.duration - pic.duration) < 1e-6 && Math.abs((snd.in ?? 0) - (pic.in ?? 0)) < 1e-6,
    { beats: r.results[0].beats, pic: [pic.in, pic.duration], snd: snd && [snd.in, snd.duration] });
  // Detach only after snapping: the source starts at zero, with no stored in-point.
  const repeat = join(tmp, "repeat"), playful = { op: "apply_direction", name: "playful" };
  api.create(repeat, { preset: "square" });
  await applyLatest(repeat, [...["v1", "v2"].map((id) => ({ op: "add_clip", track: "main", src: join(dm, "v.mp4"), duration: 1.55, id })),
    { op: "add_clip", track: "music", src: join(dm, "m.wav"), duration: 15, id: "bed" }, playful, { op: "detach_audio", id: "v1" }]);
  const dialogue = async () => (await api.info(repeat, "json")).timeline.tracks.find((tr: any) => tr.id === "dialogue").clips;
  for (const mode of ["protected", "locked", "split"]) {
    if (mode === "locked") await applyLatest(repeat, [{ op: "update_track", id: "dialogue", set: { locked: true } }]);
    if (mode === "split") await applyLatest(repeat, [{ op: "update_track", id: "dialogue", set: { locked: false } }, { op: "split_clip", id: (await dialogue())[0].id, at: 0.4 }]);
    const before = await dialogue(), scope = mode === "protected" ? { tracks: ["dialogue"] } : undefined;
    const result = await api.apply(repeat, [playful], { revision: (await api.info(repeat)).revision, scope }).catch((e: any) => e);
    check("  reapplying playful leaves " + mode + " dialogue untouched", result.ok && before.length === (mode === "split" ? 2 : 1) && JSON.stringify(before) === JSON.stringify(await dialogue()), result.code);
  }
  const tp = join(tmp, "tail"), tm = join(tp, "media");
  api.create(tp, { preset: "square" });
  ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=2", "-f", "lavfi", "-i", "sine=d=5", "-pix_fmt", "yuv420p", join(tm, "v.mp4"));
  await applyLatest(tp, [{ op: "import_media", path: join(tm, "v.mp4"), id: "v" }]);
  await applyLatest(tp, ["w1", "w2"].map((id) => ({ op: "add_clip", track: "main", asset: "v", duration: 1, id })));
  const h = await applyLatest(tp, [{ op: "apply_direction", name: "tender" }]);
  const w = main((await api.info(tp, "json")).timeline as any);
  check("  a shot is never held past the end of its picture, even when its sound runs on (2 s of picture, 5 s of sound): it stops where the picture ends and says so",
    w.every((c: any) => (c.in ?? 0) + c.duration <= 2 + 0.05) && /source ends/.test(h.results[0].shots[0].length), { shots: h.results[0].shots, lengths: w.map((c: any) => [c.in, c.duration]) });
}

console.log("beats with length rules on the storyline");
{
  const proj = (name: string) => {
    const rp = join(tmp, name), rm = join(rp, "media");
    api.create(rp, { preset: "square" });
    ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=8", "-f", "lavfi", "-i", "sine=d=8", "-pix_fmt", "yuv420p", join(rm, "v.mp4"));
    ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=30", "-ac", "2", join(rm, "m.wav"));
    return rp;
  };
  const media = (rp: string) => [{ op: "import_media", path: join(rp, "media", "v.mp4"), id: "v" }, { op: "import_media", path: join(rp, "media", "m.wav"), id: "m" }];
  const state = async (rp: string) => (await api.info(rp, "json")).timeline as any;
  // a shot outside the chosen ones keeps its until_end
  const a = proj("rules-a");
  await applyLatest(a, media(a));
  await applyLatest(a, [{ op: "add_clip", track: "main", asset: "v", duration: 1.55, id: "r1" }, { op: "detach_audio", id: "r1" }, { op: "add_clip", track: "main", asset: "v", in: 2, until_end: true, id: "r2" },
    { op: "add_clip", track: "music", asset: "m", at: 0, until_end: true, id: "bed" }]);
  await applyLatest(a, [{ op: "apply_direction", name: "playful", ids: ["r1"] }]);
  check("a shot the direction did not choose keeps its until_end after the beats", one(await state(a), "r2").until_end === true, one(await state(a), "r2"));
  // detached sound of a stretched shot stays as long as its picture
  const b = proj("rules-b");
  await applyLatest(b, media(b));
  await applyLatest(b, [{ op: "add_clip", track: "main", asset: "v", duration: 1.55, id: "q1" }, { op: "add_clip", track: "main", asset: "v", in: 2, until_end: true, id: "q2", transition: { type: "zoom", duration: 0.2 } },
    { op: "add_clip", track: "main", asset: "v", in: 4, duration: 1.55, id: "q3" }, { op: "add_clip", track: "music", asset: "m", at: 0, duration: 4, id: "bed" }, { op: "detach_audio", id: "q2" }]);
  await applyLatest(b, [{ op: "apply_direction", name: "playful" }]);
  { const t = await state(b), pic = one(t, "q2"), snd = clips(t).find((c: any) => c.type === "audio" && c.attach_to === "q2");
    check("  a stretched shot's detached sound keeps its picture's length after the beats", !!snd && Math.abs(snd.duration - (pic.duration ?? NaN)) < 1e-6 && Math.abs((snd.in ?? 0) - (pic.in ?? 0)) < 1e-6, { pic: [pic.in, pic.duration, pic.until_end], snd: snd && [snd.in, snd.duration] }); }
  for (const [first, lead] of [[1.55, 0], [1.55, 0.3], [2.2, 0]]) {
    const q = proj("stretch-" + first + "-" + lead);
    await applyLatest(q, media(q));
    await applyLatest(q, [{ op: "add_clip", track: "main", asset: "v", duration: first, id: "q1" }, { op: "add_clip", track: "main", asset: "v", in: 2, until_end: true, id: "q2" },
      { op: "add_clip", track: "main", asset: "v", in: 4, duration: 1.55, id: "q3" }, { op: "add_clip", track: "music", asset: "m", duration: 4, id: "bed" },
      lead ? { op: "j_cut", id: "q2", seconds: lead } : { op: "detach_audio", id: "q2" }]);
    const r = await applyLatest(q, [{ op: "apply_direction", name: "playful" }]);
    const t = await state(q), pic = one(t, "q2"), snd = clips(t).find((x: any) => x.attach_to === "q2");
    check("  new transition after " + first + " s: stretched picture and sound keep their " + lead + " s lead through snapping",
      /cuts on every/.test(r.results[0].beats) && !!snd && snd.offset === -lead && Math.abs(snd.duration - pic.duration - lead) < 1e-6 && Math.abs(snd.in - pic.in + lead) < 1e-6,
      { pic: [pic.in, pic.duration], snd: snd && [snd.in, snd.duration, snd.offset] });
  }
  // a shot whose length follows another shot is left to follow it
  const c = proj("rules-c");
  await applyLatest(c, media(c));
  await applyLatest(c, [...["k1", "k2", "k3"].map((id, i) => ({ op: "add_clip", track: "main", asset: "v", in: i * 2, duration: 1.55, id })), { op: "add_clip", track: "music", asset: "m", at: 0, duration: 6, id: "bed" }]);
  await applyLatest(c, [{ op: "update_clip", id: "k1", set: { match_duration: "k2" } }, { op: "detach_audio", id: "k1" }]);
  const mk = await api.apply(c, [{ op: "apply_direction", name: "playful" }], { revision: (await api.info(c)).revision }).then((x: any) => x, (e: any) => e);
  const kt = await state(c);
  check("  a shot whose length follows another (match_duration) is not trimmed by the beats: the direction applies and it still follows", mk.ok && one(kt, "k1").match_duration === "k2" && Math.abs(one(kt, "k1").duration - one(kt, "k2").duration) < 1e-6,
    { code: mk.code, message: mk.message, k1: one(kt, "k1"), k2: one(kt, "k2") });
  const sound = clips(kt).find((x: any) => x.attach_to === "k1");
  check("  detached sound follows the computed shot", !!sound && sound.duration === one(kt, "k1").duration && sound.in === one(kt, "k1").in, { sound, picture: one(kt, "k1").duration });
  check("  a computed cut is not a shortage of beats", mk.ok && /k1/.test(mk.results[0].beats) && !/beats end/.test(mk.results[0].beats), mk.results?.[0].beats);
  // A duration can also follow the sound itself, outside the chosen shots.
  await applyLatest(c, [{ op: "remove_clip", id: "bed" }, { op: "update_clip", id: "k3", set: { match_duration: sound.id } }, { op: "detach_audio", id: "k3" }]);
  await applyLatest(c, [{ op: "apply_direction", name: "tender", ids: ["k2"] }]);
  const chain = await state(c), last = clips(chain).find((x: any) => x.attach_to === "k3");
  check("  a trim propagates through picture and sound followers outside the selection", last.duration === one(chain, "k2").duration && last.duration === one(chain, "k3").duration && last.duration > 3, last);
  await applyLatest(c, [{ op: "update_clip", id: sound.id, set: { duration: 0.5 } }, { op: "update_clip", id: "k3", set: { match_duration: "k2" } }, { op: "update_clip", id: last.id, set: { match_duration: sound.id } }]);
  const skipped = await applyLatest(c, [{ op: "apply_direction", name: "playful", ids: ["k2"] }]);
  check("  reports and preserves a detached sound that would become empty", skipped.results[0].warnings?.some((w: string) => w.includes(sound.id)) && one(await state(c), sound.id).duration === 0.5, skipped.results[0]);
  check("  reports computed sound it cannot trim and keeps the rule", skipped.results[0].warnings?.some((w: string) => w.includes(last.id)) && one(await state(c), last.id).match_duration === sound.id, skipped.results[0]);
}

console.log("detached sound stays in step with the shots through every layout the direction reads");
{
  const proj = async (name: string) => {
    const rp = join(tmp, name), rm = join(rp, "media");
    api.create(rp, { preset: "square" });
    ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=8", "-f", "lavfi", "-i", "sine=d=8", "-pix_fmt", "yuv420p", join(rm, "v.mp4"));
    ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=2.5", "-f", "lavfi", "-i", "sine=d=2.5", "-pix_fmt", "yuv420p", join(rm, "w.mp4"));
    ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=30", "-ac", "2", join(rm, "m.wav"));
    await applyLatest(rp, ["v", "w"].map((id) => ({ op: "import_media", path: join(rm, id + ".mp4"), id })).concat([{ op: "import_media", path: join(rm, "m.wav"), id: "m" }]));
    return rp;
  };
  const state = async (rp: string) => (await api.info(rp, "json")).timeline as any;
  const soundOf = (t: any, id: string) => clips(t).find((c: any) => c.type === "audio" && c.attach_to === id);
  const total = async (rp: string) => (await api.info(rp) as any).duration;
  const near = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) < 2e-3;
  const v1Sound = async (rp: string, d: number) => { await applyLatest(rp, [{ op: "add_clip", track: "main", asset: "v", duration: d, id: "v1" }, { op: "detach_audio", id: "v1" }]); return soundOf(await state(rp), "v1").id as string; };

  const p1 = await proj("sound-until-end");
  await v1Sound(p1, 5);
  await applyLatest(p1, [{ op: "add_clip", track: "main", asset: "v", until_end: true, id: "v2" }, { op: "add_clip", track: "music", asset: "m", at: 0, duration: 3, id: "bed" }, { op: "detach_audio", id: "v2" }]);
  await applyLatest(p1, [{ op: "apply_direction", name: "playful" }]);
  { const t = await state(p1);
    check("an until_end shot with detached sound after a cut shot with detached sound: the cut ends with the 3 s bed, the shot and its sound stretch to it together", near(await total(p1), 3) && near(one(t, "v2").duration, 1.999) && near(soundOf(t, "v2")?.duration, 1.999),
      { total: await total(p1), v2: one(t, "v2"), sound: soundOf(t, "v2") }); }

  const p2 = await proj("sound-overrun-false");
  await v1Sound(p2, 5);
  await applyLatest(p2, [{ op: "add_clip", track: "main", asset: "w", until_end: true, id: "v2" }, { op: "add_clip", track: "music", asset: "m", at: 0, duration: 3, id: "bed" }]);
  const r2 = await applyLatest(p2, [{ op: "apply_direction", name: "playful" }]);
  check("  the old length of a cut shot's sound does not hold the until_end shot after it past its 2.5 s file: the cut snaps", /^cuts on every 1 beat/.test(r2.results[0].beats) && near(one(await state(p2), "v2").duration, 1.999), r2.results[0].beats);

  const p3 = await proj("sound-overrun-missed");
  const a3 = await v1Sound(p3, 1);
  await applyLatest(p3, [{ op: "add_clip", track: "main", asset: "w", match_duration: a3, id: "v2" }, { op: "add_clip", track: "main", asset: "v", in: 3, duration: 1, id: "v3" }, { op: "add_clip", track: "music", asset: "m", at: 0, duration: 20, id: "bed" }]);
  const r3 = await applyLatest(p3, [{ op: "apply_direction", name: "tender" }]);
  { const t = await state(p3);
    check("  a shot whose length follows a sound the beats would lengthen past its 2.5 s file is caught: the cut is not snapped, and the picture is not frozen",
      /past the end of its file/.test(r3.results[0].beats) && one(t, "v2").duration <= one(t, "v1").duration + 1e-6 && near(soundOf(t, "v1")?.duration, one(t, "v1").duration), { beats: r3.results[0].beats, v1: one(t, "v1").duration, v2: one(t, "v2").duration }); }

  const p4 = await proj("sound-title");
  const a4 = await v1Sound(p4, 5);
  await applyLatest(p4, [{ op: "add_clip", track: "main", asset: "v", match_duration: a4, id: "v2" }, { op: "add_clip", track: "text", text: "Twenty eight characters here", attach_to: "v2", match_duration: true, id: "ti" },
    { op: "add_clip", track: "main", asset: "v", in: 3, duration: 1.5, id: "v3" }, { op: "add_clip", track: "music", asset: "m", at: 0, duration: 15, id: "bed" }]);
  const r4 = await applyLatest(p4, [{ op: "apply_direction", name: "playful" }]);
  const rv4: any = await api.review(p4, { black: false });
  check("  a title on a shot whose length follows a sound gets its reading time: the beats widen and review finds no text_too_short",
    /wider than the direction's/.test(r4.results[0].beats) && !rv4.findings.some((f: any) => f.type === "text_too_short"), { beats: r4.results[0].beats, short: rv4.findings.filter((f: any) => f.type === "text_too_short") });

  const p5 = await proj("sound-origin");
  const a5 = await v1Sound(p5, 5.1);
  await applyLatest(p5, [{ op: "add_clip", track: "main", asset: "v", match_duration: a5, id: "v2" }, { op: "add_clip", track: "main", asset: "v", in: 2, duration: 1.55, id: "v3" },
    { op: "add_clip", track: "main", asset: "v", in: 4, duration: 1.55, id: "v4" }, { op: "add_clip", track: "music", asset: "m", in: 0.1, at: 0, duration: 15, id: "bed" }]); // in 0.1: the beat after v3's start is longer away than its transition
  const r5 = await applyLatest(p5, [{ op: "apply_direction", name: "playful", ids: ["v1", "v3"] }]);
  // the cut into v3 follows v2, a computed length the direction did not choose; the cut the run places, into v4, is on the beat
  const v4at = one(await state(p5), "v4").start, off5 = ((await api.review(p5, { black: false, beats: "music" })) as any).findings.filter((f: any) => f.type === "cut_off_beat" && Math.abs(f.t - v4at) < 1e-3);
  check("  a later run snaps from where its first shot starts once the sound before it is trimmed: it snaps, and the cut it places is on the beat", /^cuts on every/.test(r5.results[0].beats) && off5.length === 0, { beats: r5.results[0].beats, v4: v4at, off: off5 });

// a later run that starts on the frame a little before its beat does not count that beat a second time
  const p7 = await proj("sound-frame");
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.51))':s=44100:d=30", "-ac", "2", join(p7, "media", "slow.wav"));
  await applyLatest(p7, [{ op: "import_media", path: join(p7, "media", "slow.wav"), id: "slow" }, ...[["v1", 0, 5], ["v2", 1, 0.69], ["v3", 2, 1.55], ["v4", 4, 1.55]].map(([id, at, d]) => ({ op: "add_clip", track: "main", asset: "v", in: at, duration: d, id })),
    { op: "add_clip", track: "music", asset: "slow", at: 0, duration: 15, id: "bed" }]);
  const r7 = await applyLatest(p7, [{ op: "apply_direction", name: "playful", ids: ["v1", "v3"] }]), t7 = await state(p7);
  const beats7: number[] = (await api.analyze.beats(join(p7, "media", "slow.wav"))).beats, v3start = one(t7, "v3").start, v4start = one(t7, "v4").start;
  const after = beats7.find((b) => b > v3start - 1e-6 && b - v3start < 1 / 60);
  check("  a run that starts on the frame just before a beat snaps, and its cut shows on the frame nearest to a beat", after !== undefined && /^cuts on every 1 beat/.test(r7.results[0].beats) && beats7.some((b) => Math.round(b * 30) === Math.ceil(v4start * 30 - 1e-6)), { beats: r7.results[0].beats, v3: v3start, v4: v4start, after, near: beats7.slice(0, 8) });

  const p6 = await proj("sound-overlay");
  await applyLatest(p6, [{ op: "add_clip", track: "main", asset: "v", duration: 5, id: "v1" }, { op: "add_clip", track: "overlay", asset: "v", attach_to: "v1", match_duration: true, id: "ov1" }, { op: "detach_audio", id: "ov1" }]);
  await applyLatest(p6, [{ op: "apply_direction", name: "playful" }]);
  { const t = await state(p6);
    check("  an overlay video that follows a cut shot keeps its detached sound as long as its picture", one(t, "ov1").duration < 5 && near(soundOf(t, "ov1")?.duration, one(t, "ov1").duration) && near(await total(p6), one(t, "v1").duration),
      { ov1: one(t, "ov1").duration, sound: soundOf(t, "ov1"), total: await total(p6) }); }
}

console.log("no catalog, no bed, a subset");
const bare = join(tmp, "bare"), BM = join(bare, "media");
api.create(bare, { preset: "reels" });
ff("-f", "lavfi", "-i", "testsrc2=" + S + ":duration=10", "-pix_fmt", "yuv420p", join(BM, "x.mp4"));
await applyLatest(bare, [{ op: "import_media", path: join(BM, "x.mp4"), id: "x" }]);
await applyLatest(bare, [{ op: "add_clip", track: "main", asset: "x", in: 2, duration: 6, id: "u1" }, { op: "add_clip", track: "main", asset: "x", in: 0, duration: 1, id: "u2" }]);
const nb = await applyLatest(bare, [{ op: "apply_direction", name: "playful", ids: ["u1"] }]);
const bt = (await api.info(bare, "json")).timeline as any, u1 = bt.tracks.find((x: any) => x.id === "main").clips;
check("without a catalog a cut shot keeps its head, says so and names index_moments; without music the beats are said unused; ids limits the shots", u1[0].in === 2 && u1[0].duration <= 1.6 && /not indexed/.test(nb.results[0].shots[0].length) && /index_moments/.test(nb.results[0].hint) && /no music bed/.test(nb.results[0].beats) && !u1[1].color && u1[1].duration === 1, [u1, nb.results[0]]);

console.log("history: why");
{
  const was = digest(await tl());
  await applyLatest(P, [{ op: "apply_direction", name: "tender" }]);
  const auto = (api.history(P).undo.at(-1) as any).why;
  check("apply_direction records why when none is given: the direction and what the beats did", typeof auto === "string" && auto.includes("tender") && auto.length <= 500, auto);
  await applyLatest(P, [{ op: "apply_direction", name: "playful" }], { why: "the client wants it lively" });
  check("an explicit why replaces the automatic one", (api.history(P).undo.at(-1) as any).why === "the client wants it lively", api.history(P).undo.at(-1));
  await applyLatest(P, [{ op: "add_marker", t: 1 }]);
  check("a plain edit records no why", (api.history(P).undo.at(-1) as any).why === undefined, api.history(P).undo.at(-1));
  { // a clip id with a bell and a joined emoji reaches the automatic why: it is cleaned, never a refusal of a valid direction
    const odd = "nhạc❤️‍🔥\u0007";
    await applyLatest(P, [{ op: "add_clip", track: "music", asset: "bed", at: 0, until_end: true, id: odd }]);
    const ok = await applyLatest(P, [{ op: "apply_direction", name: "cinematic" }]).then(() => true, (e: any) => e);
    const w = (api.history(P).undo.at(-1) as any).why;
    check("an id with a control character and a joined emoji does not make apply_direction fail: its why drops the control character and keeps the emoji", ok === true && typeof w === "string" && w.includes("cinematic") && w.includes("❤️‍🔥") && !/\p{Cc}/u.test(w), [ok, w]);
    await undoLatest(P, 2);
  }
  await undoLatest(P, 3);
  check("  guard: the three steps undone leave the cut as it was", digest(await tl()) === was);
}

const failed = failures();
console.log(failed ? "FAILED - " + failed + " check(s) failed" : "OK - all checks passed in " + ((performance.now() - t0) / 1000).toFixed(1) + "s  (" + tmp + ")");
if (!process.argv.includes("--keep") && !failed) await removeTmp(tmp);
process.exit(failed ? 1 : 0);
