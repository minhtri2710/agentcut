// Repeated takes and cutting by words: the take rule on labelled transcripts, then words / cut_words / restore_range over real sound. Part of edit-ops.ts.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { findTakes } from "../src/takes.ts";
import { applyLatest, check, ff } from "./harness.ts";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { DEV, ENGINE, HELD, type TakeCase } from "./take-cases.ts";

const WORD = 0.28, PAUSE = 0.7, FAR = 15;
/** the words and speech runs a labelled line stands for; rough: the word before a pause is timed after it, as whisper.cpp does */
function build(line: string, rough: boolean) {
  const words: { text: string; start: number; end: number }[] = [], truth: number[][] = [], speech: number[][] = [], want: number[][] = [];
  let t = 0.3, open = 0, run = t;
  for (const tok of line.replace(/([{}])/g, " $1 ").replace(/\|\|/g, " ‖ ").split(/\s+/).filter(Boolean)) {
    if (tok === "{") { open = words.length; continue; }
    if (tok === "}") { want.push([open, words.length]); continue; }
    if (tok === "|" || tok === "‖") { speech.push([run, t]); t += tok === "|" ? PAUSE : FAR; run = t; continue; }
    words.push({ text: tok, start: t, end: t + WORD }); truth.push([t, t + WORD]); t += WORD;
  }
  speech.push([run, t]);
  if (rough) for (let k = 1; k < speech.length; k++) {
    const i = truth.findIndex((w) => w[0] >= speech[k][0] - 1e-6) - 1;
    if (i > 0) { words[i] = { ...words[i], start: speech[k][0] + 0.02, end: speech[k][0] + 0.14 }; words[i + 1] = { ...words[i + 1], start: speech[k][0] + 0.14 }; }
  }
  return { words, truth, speech, want };
}
const share = (a: number[], b: number[]) => Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0])) / (Math.max(a[1], b[1]) - Math.min(a[0], b[0]));

function score(cases: TakeCase[], rough: boolean) {
  let planted = 0, found = 0;
  const missed: string[] = [], falses: string[] = [], clipped: string[] = [];
  for (const [, language, line] of cases) {
    const c = build(line, rough), got = findTakes(c.words, c.speech, language), used = new Set<number>();
    for (const w of c.want) {
      planted++;
      const i = got.findIndex((g, k) => !used.has(k) && share([g.from, g.to], w) >= 0.8);
      if (i < 0) { missed.push(line); continue; }
      used.add(i); found++;
      const g = got[i];
      if (g.clean && c.truth.some(([s, e], x) => (x < g.from || x >= g.to) && Math.min(e, g.cut[1]) - Math.max(s, g.cut[0]) > 0.01)) clipped.push(line);
    }
    if (got.length > used.size) falses.push(line);
  }
  return { planted, found, missed, falses, clipped };
}

/** the held-out lines the rule misses: each is stated in the pull request */
const HELD_MISSES = [
  "{Today we are going to,} | today we are talking about sleep.",
  "{Hôm nay mình sẽ,} | hôm nay mình muốn kể một chuyện.",
  "{we can} we can do this together.",
  "{Của mình} của mình thì khác.",
  "Chiếc ví này làm bằng da bò thật. | {Chiếc ví này làm}",
];

export async function takesRows(tmp: string) {
  console.log("repeated takes: the rule on labelled transcripts");
  for (const rough of [false, true]) {
    const how = rough ? "word times moved past pauses" : "exact word times";
    const d = score(DEV, rough), h = score(HELD, rough), g = score(ENGINE, rough);
    check(`engine transcripts the rule once shifted (${how}): each take is the one between the pauses`, g.planted === 2 && g.found === 2 && !g.falses.length && !g.clipped.length
      && ENGINE.every(([, language, line]) => { const c = build(line, rough); return JSON.stringify(findTakes(c.words, c.speech, language).map((t) => [t.from, t.to])) === JSON.stringify(c.want); }), g);
    check(`the development set (${how}): every take found, nothing else marked, no clean cut clips a kept word`, d.planted === 30 && d.found === 30 && !d.falses.length && !d.clipped.length, d);
    check(`the held-out set (${how}): only the stated misses, nothing else marked, no clean cut clips a kept word`, h.planted === 24 && JSON.stringify(h.missed) === JSON.stringify(HELD_MISSES) && !h.falses.length && !h.clipped.length, h);
  }

  console.log("repeated takes: words, cut_words and restore_range");
  const api = await import("./author-api.ts");
  const { asrIdentity } = await import("../src/analyze.ts"), { transcriptFile } = await import("../src/catalog.ts");
  const near = (a: unknown, b: number, eps = 0.02) => typeof a === "number" && Math.abs(a - b) <= eps;
  const dir = join(tmp, "takes"), bin = join(dir, "bin"), heard = join(dir, "asr.json"), model = join(dir, "asr.model"), talk = join(dir, "talk.mov");
  mkdirSync(bin, { recursive: true });
  writeFileSync(model, "");
  fakeBin(bin, "whisper-cli", `${ARGS}fs.copyFileSync(${JSON.stringify(heard)}, after("-of") + ".json");`);
  // three stretches of sound with 0.7 s of silence between: a greeting, a false start, the sentence said again
  const bursts = [[0.3, 1.5], [2.2, 3.2], [3.9, 5.9]];
  const movie = (out: string, freq: number) => ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=7", "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*${freq}*t)*(${bursts.map(([a, b]) => `between(t,${a},${b})`).join("+")})':s=48000:d=7`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
  movie(talk, 440);
  const spread = (text: string, [a, b]: number[]) => text.split(" ").map((w, i, all) => [w, a + ((b - a) * i) / all.length, a + ((b - a) * (i + 1)) / all.length] as [string, number, number]);
  const said = [...spread("Xin chào các bạn.", bursts[0]), ...spread("Sản phẩm này có", bursts[1]), ...spread("sản phẩm này có pin dùng hai ngày.", bursts[2])];
  said[7][2] = 4.15; // the engine ends the false start's last word inside the next take
  // the transcript as AgentCut keeps it (the stand-in below answers only when nothing is kept: its times would be moved past the silences left out)
  const save = (F: string) => { const at = transcriptFile(F, talk); mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, JSON.stringify({ language: "vi", words: said.map(([text, start, end]) => ({ text, start, end })), ...asrIdentity() })); };
  const say = (ws: [string, number, number][]) => writeFileSync(heard, JSON.stringify({ result: { language: "vi" }, transcription: ws.map(([t, a, b]) => ({ text: " " + t, offsets: { from: Math.round(a * 1000), to: Math.round(b * 1000) } })) }));
  const was = { path: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = `${bin}${delimiter}${was.path}`;
  process.env.AGENTCUT_WHISPER_MODEL = model;
  try {
    say(said);
    let n = 0;
    const project = async (ops: any[] = [{ op: "add_clip", track: "main", src: talk, id: "talk" }]) => { const F = join(dir, "p" + ++n); api.create(F, { preset: "720p" }); await applyLatest(F, ops); save(F); return F; };
    const tracks = async (F: string) => (await api.info(F, "json")).timeline.tracks as any[];
    const state = async (F: string) => JSON.stringify(await tracks(F), (k, v) => (k === "in" && v === 0 ? undefined : v)); // a cut writes the default in-point out
    const clips = async (F: string, track = "main") => (await tracks(F)).find((t) => t.id === track)!.clips as any[];
    const played = async (F: string, track = "main") => (await clips(F, track)).map((c) => [+(c.in ?? 0).toFixed(2), +((c.in ?? 0) + c.duration * (c.speed ?? 1)).toFixed(2)]);
    const places = async (F: string, track = "main") => (await clips(F, track)).map((c) => +(c.start ?? 0).toFixed(2));
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const one = async (F: string, op: any) => (await applyLatest(F, [op])).results[0] as any;
    const read = (F: string, id = "talk") => api.words(F, id);
    const cut = async (F: string, ranges: number[][], id = "talk", token?: string) => one(F, { op: "cut_words", id, transcript: token ?? (await read(F, id)).transcript, ranges });
    const refused = async (name: string, F: string, op: any, code: string) => {
      const before = await state(F);
      try { await one(F, op); check(name, false, "no error"); }
      catch (e: any) { check(name, e.code === code && !!e.hint && (await state(F)) === before, { code: e.code, message: e.message, hint: e.hint }); }
    };
    const restoreAll = async (F: string, r: any) => { for (const op of r.restore) await one(F, op); };

    const A = await project(), original = await state(A), got: any = await read(A);
    check("words lists every word with its place in the transcript and on the timeline", got.words.length === 16 && got.words.every((w: any, i: number) => w.i === i && w.played) && near(got.words[4].start, 2.2) && got.words[4].text === "Sản" && typeof got.transcript === "string" && got.language === "vi", got.words?.slice(3, 6));
    const group = got.takes?.[0];
    check("  and the repeated takes: what each says, where it is, which stays and why", got.takes.length === 1 && same(group.takes.map((t: any) => t.words), [[4, 7], [8, 15]]) && group.takes[0].text === "Sản phẩm này có" && group.takes[1].text === "sản phẩm này có pin dùng hai ngày."
      && group.stays === 1 && group.takes[0].reason === "restart" && group.takes[0].confidence === "medium" && near(group.takes[0].start, 2.2) && same(group.cut, [[4, 7]]), got.takes);
    const undo0 = api.history(A).undo.length, r = await cut(A, group.cut);
    check("cut_words cuts at the pauses, not at the engine's word times: 0.1 s before the next sound", same(await played(A), [[0, 2.1], [3.8, 7]]) && same(await places(A), [0, 2.1]) && near(r.removed_seconds, 1.7) && r.cut[0].text === "Sản phẩm này có" && !r.cut[0].approximate, { r, played: await played(A) });
    check("  in one undo step, with the restore_range that puts it back", api.history(A).undo.length === undo0 + 1 && same(r.restore, [{ op: "restore_range", id: "talk" }]), r.restore);
    const after = await state(A);
    await api.undo(A, 1, (await api.info(A, "json")).timeline.revision);
    check("  undo gives the clip back", (await state(A)) === original);
    await api.redo(A, 1, (await api.info(A, "json")).timeline.revision);
    check("  redo cuts it again", (await state(A)) === after);
    await restoreAll(A, r);
    check("  and the restore it returned gives the clip back too", (await state(A)) === original, await clips(A));
    check("  after which the takes are listed again", (await read(A)).takes.length === 1);

    // head and tail of a clip: no join is left, so restore_range takes the media time to grow back to
    const B = await project(), r2 = await cut(B, [[0, 3], [8, 15]]);
    check("a cut at the head drops the silence before it; one range per take in one call", same(await played(B), [[2.1, 3.8], [6, 7]]) && same(r2.cut.map((c: any) => c.words), [[0, 3], [8, 15]]), { played: await played(B), r2 });
    check("  the head cut is restored by the time it began at, the cut in the middle by its join", same(r2.restore, [{ op: "restore_range", id: "talk" }, { op: "restore_range", id: "talk", from: 0 }]), r2.restore);
    await restoreAll(B, r2);
    check("  restoring both gives the clip back", (await state(B)) === original, await clips(B));

    const C = await project([{ op: "add_clip", track: "main", src: talk, id: "talk", duration: 6 }]), originalC = await state(C);
    const r3 = await cut(C, [[8, 15]]);
    check("a cut at the tail of the clip is restored with 'to'", same(await played(C), [[0, 3.8]]) && same(r3.restore, [{ op: "restore_range", id: "talk", to: 6 }]), { played: await played(C), restore: r3.restore });
    await restoreAll(C, r3);
    check("  which gives the clip back", (await state(C)) === originalC, await clips(C));
    await refused("restore_range refuses a time the clip already plays", C, { op: "restore_range", id: "talk", to: 5 }, "bad_value");
    await refused("  and one past the end of the file", C, { op: "restore_range", id: "talk", to: 9 }, "bad_value");

    // several pieces: the words are found in whichever piece of the clip's run plays them
    const E = await project(), r4 = await cut(E, [[4, 7]]);
    const [first, second] = r4.segments as string[];
    const r5 = await cut(E, [[14, 15]], first);
    check("words of a later piece are cut through the id of the first", same(await played(E), [[0, 2.1], [3.8, 5.4], [6, 7]]) && r5.cut[0].words[0] === 14, { played: await played(E), r5 });
    check("  and read from the second piece they are the same words, those cut marked not played", same((await read(E, second)).words.filter((w: any) => !w.played).map((w: any) => w.i), [4, 5, 6, 7, 14, 15]) && (await read(E, second)).takes.length === 0);
    const token = (await read(E, first)).transcript;
    await refused("words that are already cut are refused", E, { op: "cut_words", id: first, transcript: token, ranges: [[4, 7]] }, "not_played");
    await refused("  as is a range that reaches over two pieces", E, { op: "cut_words", id: first, transcript: token, ranges: [[3, 8]] }, "not_played");
    await refused("  and a word the transcript has not got", E, { op: "cut_words", id: first, transcript: token, ranges: [[16, 16]] }, "bad_value");
    await refused("  and ranges that are not pairs", E, { op: "cut_words", id: first, transcript: token, ranges: [4, 7] }, "bad_value");
    const F = await project([{ op: "add_clip", track: "main", src: talk, id: "talk", duration: 6 }]);
    await refused("cutting all the clip plays is refused", F, { op: "cut_words", id: "talk", transcript: (await read(F)).transcript, ranges: [[0, 15]] }, "bad_value");
    await refused("a transcript token that is not the saved transcript's is refused", F, { op: "cut_words", id: "talk", transcript: "0000000000000000", ranges: [[4, 7]] }, "stale_transcript");

    // both pieces in one call, one at its tail and one at its head: each comes back though the other piece stands beside it
    const M = await project();
    await cut(M, [[4, 7]]);
    const twoPieces = await state(M), r9 = await cut(M, [[3, 3], [8, 8]]);
    check("a tail cut of one piece and a head cut of the next, in one call, are restored by 'to' and 'from'", same(r9.restore.map((o: any) => Object.keys(o).filter((k) => k !== "op" && k !== "id")), [["from"], ["to"]]) && r9.cut.every((c: any) => c.approximate), r9);
    await restoreAll(M, r9);
    check("  which gives both pieces back", (await state(M)) === twoPieces, await clips(M));

    // detached audio is cut and restored with its picture
    const G = await project([{ op: "add_clip", track: "main", src: talk, id: "talk" }, { op: "detach_audio", id: "talk" }]), originalG = await state(G);
    const r6 = await cut(G, [[0, 3], [8, 15]]);
    const sound = async (F: string) => (await tracks(F)).filter((t) => t.id !== "main").flatMap((t) => t.clips).map((c: any) => [+(c.in ?? 0).toFixed(2), +((c.in ?? 0) + c.duration).toFixed(2)]);
    check("detached audio is cut as its picture is", same(await sound(G), await played(G)), [await sound(G), await played(G)]);
    await restoreAll(G, r6);
    check("  and restored with it, head included", (await state(G)) === originalG, await tracks(G));

    // another use of the same file beside the clip is not a later piece of it, and limits nothing
    for (const track of ["main", "overlay"]) {
      const twice = await project([{ op: "add_clip", track, src: talk, id: "talk", ...(track === "overlay" && { at: 0 }), duration: 6 }, { op: "add_clip", track, src: talk, id: "again", ...(track === "overlay" && { at: 6 }), duration: 6 }]);
      const whole = await state(twice);
      for (const [id, ranges, end] of [["talk", [[8, 15]], "tail"], ["again", [[0, 3]], "head"]] as const) {
        const c = await cut(twice, ranges.map((r) => [...r]), id);
        let error = "";
        try { await restoreAll(twice, c); } catch (e: any) { error = e.message; }
        check(`a ${end} cut beside another use of the same file (${track}) is restored by what it returned`, !error && (await state(twice)) === whole, { error, restore: c.restore, clips: await clips(twice, track) });
      }
    }

    // what stands in the way of growing a head or tail back
    const N = await project([{ op: "add_clip", track: "overlay", src: talk, id: "talk", at: 0 }]);
    await cut(N, [[0, 3]]);
    await refused("restore_range takes from or to, not both", N, { op: "restore_range", id: "talk", from: 0, to: 7 }, "bad_value");
    await one(N, { op: "add_clip", track: "overlay", src: talk, id: "in-the-way", at: 5, duration: 1 });
    await refused("growing a head back is refused when the clip would run into another", N, { op: "restore_range", id: "talk", from: 0 }, "restore_overlap");
    const O = await project([{ op: "add_clip", track: "main", src: talk, id: "talk" }, { op: "detach_audio", id: "talk" }]);
    await cut(O, [[0, 3]]);
    await one(O, { op: "trim_clip", id: (await tracks(O)).filter((t) => t.id !== "main").flatMap((t) => t.clips)[0].id, trim_start: 0.5 });
    await refused("  and when its detached audio no longer starts with it", O, { op: "restore_range", id: "talk", from: 0 }, "audio_misaligned");
    const still = await project([{ op: "add_clip", track: "main", type: "color", color: "#000000", duration: 1, id: "talk" }]);
    await refused("cut_words refuses a clip with no words, with a hint", still, { op: "cut_words", id: "talk", transcript: "0000000000000000", ranges: [[0, 0]] }, "bad_type");

    const mute = join(dir, "mute.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=1", "-pix_fmt", "yuv420p", mute);
    const quiet = await project([{ op: "add_clip", track: "main", src: mute, id: "talk" }]);
    try { await read(quiet); check("words refuses a video with no sound", false, "no error"); } catch (e: any) { check("words refuses a video with no sound, with a hint", e.code === "no_audio" && !!e.hint, { code: e.code, message: e.message }); }

    // another speed: the same media stretches, half as long on the timeline
    const H = await project([{ op: "add_clip", track: "main", src: talk, id: "talk", speed: 2 }]), originalH = await state(H);
    const gotH: any = await read(H), r7 = await cut(H, [[0, 3]]);
    check("at twice the speed the words sit at half the times and the cut takes the same stretch of the file", near(gotH.words[4].start, 1.1) && same(await played(H), [[2.1, 7]]) && near(r7.removed_seconds, 1.05), { word: gotH.words[4], played: await played(H), r7 });
    await restoreAll(H, r7);
    check("  and its head comes back", (await state(H)) === originalH, await clips(H));

    // a free track: the clip sits at 0 s, where trim_clip cannot lengthen its head
    const I = await project([{ op: "add_clip", track: "overlay", src: talk, id: "talk", at: 0 }]), originalI = await state(I);
    const r8 = await cut(I, [[0, 3], [8, 9]]);
    check("on a free track the pieces close up", same(await places(I, "overlay"), [0, +((await clips(I, "overlay"))[0].duration).toFixed(2)]), await clips(I, "overlay"));
    await restoreAll(I, r8);
    check("  and both cuts are restored, the head of a clip at 0 s included", (await state(I)) === originalI, await clips(I, "overlay"));

    // a clip the cut cannot work on
    const J = await project([{ op: "add_clip", track: "main", src: talk, id: "talk", reverse: true }]);
    try { await read(J); check("words refuses a reversed clip", false, "no error"); } catch (e: any) { check("words refuses a reversed clip, with a hint", e.code === "unsupported" && !!e.hint, e.message); }

    // the file or its transcript changed since the words were read
    const unsaved = join(dir, "unsaved");
    api.create(unsaved, { preset: "720p" });
    await applyLatest(unsaved, [{ op: "add_clip", track: "main", src: talk, id: "talk" }]);
    check("with nothing saved, words transcribes and keeps it", (await read(unsaved)).words.length === 16 && existsSync(transcriptFile(unsaved, talk)));

    const K = await project(), old = (await read(K)).transcript;
    movie(talk, 500);
    await refused("after the source file was replaced, the old words cut nothing", K, { op: "cut_words", id: "talk", transcript: old, ranges: [[4, 7]] }, "stale_transcript");
    const fresh = (save(K), await read(K)).transcript;
    check("  reading again gives a new token, which cuts", fresh !== old && (await cut(K, [[4, 7]], "talk", fresh)).cut.length === 1);
  } finally {
    process.env.PATH = was.path;
    if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model;
  }
}
