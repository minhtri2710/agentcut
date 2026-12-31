// The rough cut over real sound: suggest_cuts, op rough_cut and restore_range, and the labelled lines of rough-cases.ts. Part of edit-ops.ts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { applyLatest, check, ff } from "./harness.ts";
import { fakeBin } from "./fake-bin.ts";
import { DEV, HELD } from "./rough-cases.ts";
import { score, SEED } from "./rough-score.ts";

/** one stretch of sound and its words, spread evenly over it */
type Burst = [number, number, string];
const TALK: Burst[] = [[0.3, 1.5, "Xin chào các bạn."], [2.1, 2.5, "ờm"], [3.1, 4.1, "Sản phẩm này có"], [6.7, 8.7, "sản phẩm này có pin dùng hai ngày."], [11.7, 12.9, "Cảm ơn các bạn."]];
/** a filler between two pauses inside a take said again, with the take's pauses around it */
const INSIDE: Burst[] = [[0.3, 1.1, "Hôm nay mình"], [1.7, 2.1, "ờ"], [2.7, 3.3, "sẽ nói"], [3.9, 5.9, "hôm nay mình sẽ nói về cà phê."]];
/** a long pause beside a filler */
const BESIDE_LONG: Burst[] = [[0.3, 1.5, "Mở nắp hộp ra."], [3.9, 4.3, "um"], [4.9, 6.1, "Bên trong có dây."]];
const CLEAN: Burst[] = [[0.3, 1.5, "Xin chào các bạn."], [2.1, 3.3, "Hẹn gặp lại nhé."]];

export async function roughRows(tmp: string) {
  console.log("rough cut: the labelled lines");
  // the labels are the author's (rough-cases.ts). The held-out lines were first run after the rule was committed (seed below): every label found, the two
  // false cuts both pauses meant for effect. These figures are that run's, held so a change to the rules shows.
  for (const [name, cases, planted] of [["development", DEV, [12, 14, 10]], ["held-out", HELD, [12, 14, 12]]] as const) {
    const s = score(cases, false, SEED), kinds = [s.filler, s.silence, s.take];
    check(`the ${name} lines: every labelled filler, long pause and take is found`, kinds.every((k, i) => k.planted === planted[i] && k.found === planted[i]), s);
    check("  the only false cuts are two pauses meant for effect, no kept word is cut and no two cuts take the same stretch", !s.filler.false.length && !s.take.false.length && s.silence.false.length === 2 && s.silence.false.every((l) => /\|1\.\d/.test(l)) && !s.clipped.length && !s.clashes.length, s);
  }
  const worst = score(HELD, true, SEED);
  check("with every word before a pause timed after it, only takes marked approximate reach into kept words", worst.clipped.length === 2 && worst.silence.found === 14 && !worst.take.false.length && !worst.clashes.length, worst);

  console.log("rough cut: suggest_cuts, rough_cut and restore_range");
  const api = await import("./author-api.ts");
  const { asrIdentity } = await import("../src/analyze.ts"), { transcriptFile } = await import("../src/catalog.ts");
  const dir = join(tmp, "rough"), bin = join(dir, "bin"), model = join(dir, "asr.model");
  mkdirSync(bin, { recursive: true });
  writeFileSync(model, "");
  fakeBin(bin, "whisper-cli", "process.exit(1);"); // every transcript here is already saved
  const was = { path: process.env.PATH, model: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = `${bin}${delimiter}${was.path}`;
  process.env.AGENTCUT_WHISPER_MODEL = model;
  try {
    const movie = (name: string, bursts: Burst[], seconds: number, freq = 440) => {
      const out = join(dir, name + ".mov");
      ff("-f", "lavfi", "-i", `testsrc2=size=160x90:rate=30:duration=${seconds}`, "-f", "lavfi", "-i", `aevalsrc='0.3*sin(2*PI*${freq}*t)*(${bursts.map(([a, z]) => `between(t,${a},${z})`).join("+")})':s=48000:d=${seconds}`, "-shortest", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", out);
      return out;
    };
    const talk = movie("talk", TALK, 13.5), inside = movie("inside", INSIDE, 6.5), beside = movie("beside", BESIDE_LONG, 6.5), clean = movie("clean", CLEAN, 3.6);
    const wordsOf = (bursts: Burst[]) => bursts.flatMap(([a, z, text]) => text.split(" ").map((w, i, all) => ({ text: w, start: a + ((z - a) * i) / all.length, end: a + ((z - a) * (i + 1)) / all.length })));
    const save = (F: string, src: string, bursts: Burst[]) => { const at = transcriptFile(F, src); mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, JSON.stringify({ language: "vi", words: wordsOf(bursts), ...asrIdentity() })); };
    let n = 0;
    const project = async (src = talk, bursts = TALK, ops?: any[]) => { const F = join(dir, "p" + ++n); api.create(F, { preset: "720p" }); await applyLatest(F, ops ?? [{ op: "add_clip", track: "main", src, id: "talk" }]); save(F, src, bursts); return F; };
    const tracks = async (F: string) => (await api.info(F, "json")).timeline.tracks as any[];
    const state = async (F: string) => JSON.stringify(await tracks(F), (k, v) => (k === "in" && v === 0 ? undefined : v));
    const clips = async (F: string, track = "main") => (await tracks(F)).find((t) => t.id === track)!.clips as any[];
    const played = async (F: string, track = "main") => (await clips(F, track)).map((c) => [+(c.in ?? 0).toFixed(2), +((c.in ?? 0) + c.duration * (c.speed ?? 1)).toFixed(2)]);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    /** every stretch within 30 ms of the one expected: the measured sound's edges are not exact to the millisecond */
    const about = (got: number[][], want: number[][]) => got.length === want.length && got.every((g, i) => Math.abs(g[0] - want[i][0]) <= 0.03 && Math.abs(g[1] - want[i][1]) <= 0.03);
    const one = async (F: string, op: any) => (await applyLatest(F, [op])).results[0] as any;
    const read = async (F: string, args = {}, id = "talk") => (await api.suggestCuts(F, id, args)) as any;
    const cut = async (F: string, cuts: number[], id = "talk", args = {}) => one(F, { op: "rough_cut", id, list: (await read(F, args, id)).list, cuts, ...args });
    const restoreAll = async (F: string, r: any) => { for (const op of r.restore) await one(F, op); };
    const kinds = (l: any) => l.cuts.map((c: any) => [c.cut, c.kind, c.within ?? 0]);
    const of = (l: any, kind: string) => l.cuts.filter((c: any) => c.kind === kind).map((c: any) => c.cut);
    const refused = async (name: string, F: string, op: any, code: string) => {
      const before = await state(F);
      try { await one(F, op); check(name, false, "no error"); }
      catch (e: any) { check(name, e.code === code && !!e.hint && (await state(F)) === before, { code: e.code, message: e.message, hint: e.hint }); }
    };

    const A = await project(), original = await state(A), revision = (await api.info(A, "json")).timeline.revision;
    const list = await read(A);
    check("suggest_cuts changes nothing: not the timeline, not the revision", (await state(A)) === original && (await api.info(A, "json")).timeline.revision === revision && list.revision === revision);
    check("  and lists each cut once, in time order: a filler, the take with the long pause it takes along, a long pause", same(kinds(list), [[1, "filler", 0], [2, "take", 0], [3, "silence", 2], [4, "silence", 0]]), list.cuts);
    check("  with what each removes, why, how sure and how much it saves", list.cuts[0].text === "ờm" && list.cuts[0].confidence === "high" && list.cuts[1].text === "Sản phẩm này có" && list.cuts[1].reason === "restart" && list.cuts[1].confidence === "medium"
      && !list.cuts[1].approximate && list.cuts[2].pause_seconds > 2.5 && !list.cuts[2].text && list.cuts.every((c: any) => c.why && c.saves_seconds > 0 && c.end > c.start), list.cuts);
    check("  the total counts a cut inside another once", Math.abs(list.saves_seconds - (list.cuts[0].saves_seconds + list.cuts[1].saves_seconds + list.cuts[3].saves_seconds)) < 0.01, list);

    // each kind alone
    const F1 = await project(), r1 = await cut(F1, [1]);
    check("a filler between two pauses goes with what would leave a pause over a second behind it: half a second stays", about(await played(F1), [[0, 1.75], [2.85, 13.5]]) && r1.cut.length === 1, await played(F1));
    const F2 = await project(), r2 = await cut(F2, [2]);
    check("a take goes with the pause after it, the pause before it stays", about(await played(F2), [[0, 3], [6.6, 13.5]]), await played(F2));
    const F3 = await project(), r3 = await cut(F3, [4]);
    check("a long pause is shortened to half a second, and the ordinary pauses stay", about(await played(F3), [[0, 8.95], [11.45, 13.5]]) && Math.abs(r3.removed_seconds - 2.5) < 0.05, await played(F3));
    const F4 = await project(), r4 = await cut(F4, [3]);
    check("the long pause after a take can be shortened while the take stays", about(await played(F4), [[0, 4.35], [6.45, 13.5]]), await played(F4));
    for (const [F, r] of [[F1, r1], [F2, r2], [F3, r3], [F4, r4]] as const) {
      await restoreAll(F, r);
      check(`  restore gives the clip back (${r.cut[0].kind} ${r.cut[0].cut})`, (await state(F)) === original, await clips(F));
    }

    // pairs that overlap or touch
    const F5 = await project(), F6 = await project();
    await cut(F5, [2, 3]); await cut(F6, [2]);
    check("a take and the pause inside it cut together take what the take alone takes", (await state(F5)) === (await state(F6)));
    const B = await project(inside, INSIDE), listB = await read(B), originalB = await state(B);
    check("a filler inside a take that goes is listed within it", same(kinds(listB), [[1, "take", 0], [2, "filler", 1]]), listB.cuts);
    const B1 = await project(inside, INSIDE), B2 = await project(inside, INSIDE), B3 = await project(inside, INSIDE);
    await cut(B1, [1]); await cut(B2, [1, 2]); const rb = await cut(B3, [2]);
    check("  both cut what the take alone cuts", (await state(B1)) === (await state(B2)), [await played(B1), await played(B2)]);
    check("  and with the take rejected the filler goes by itself, the rest of the take untouched", about(await played(B3), [[0, 1.35], [2.45, 6.5]]), await played(B3));
    await restoreAll(B3, rb);
    check("  and comes back", (await state(B3)) === originalB, await clips(B3));
    const C = await project(beside, BESIDE_LONG), listC = await read(C);
    check("a filler after a long pause and the pause are two cuts that touch no common stretch", same(kinds(listC), [[1, "silence", 0], [2, "filler", 0]]) && listC.cuts[0].end <= listC.cuts[1].start + 1e-6, listC.cuts);
    const C1 = await project(beside, BESIDE_LONG), C2 = await project(beside, BESIDE_LONG), C3 = await project(beside, BESIDE_LONG);
    await cut(C1, [1]); await cut(C2, [2]); await cut(C3, [1, 2]);
    check("  the pause alone leaves the filler and its pause after it", about(await played(C1), [[0, 1.75], [3.65, 6.5]]), await played(C1));
    check("  the filler alone leaves the long pause whole", about(await played(C2), [[0, 3.9], [4.8, 6.5]]), await played(C2));
    check("  both leave one natural pause, with no sliver between them", about(await played(C3), [[0, 1.75], [4.8, 6.5]]), await played(C3));

    // a chosen subset: one undo step, any order
    const D = await project(), E = await project(), before = api.history(D).undo.length;
    const rd = await cut(D, [1, 4]);
    await cut(E, [4, 1]);
    check("a chosen subset is one undo step, and naming it in another order gives the same timeline", api.history(D).undo.length === before + 1 && (await state(D)) === (await state(E)), [await played(D), await played(E)]);
    check("  the take that was not chosen is played as it was, down to the pauses beside it", (await played(D)).some(([a, z]) => a <= 2.9 && z >= 8.9), await played(D));
    const after = await state(D);
    await api.undo(D, 1, (await api.info(D, "json")).timeline.revision);
    check("  undo gives the clip back", (await state(D)) === original);
    await api.redo(D, 1, (await api.info(D, "json")).timeline.revision);
    await restoreAll(D, rd);
    check("  redone, the restore it returned gives the clip back too", (await state(D)) === original && after !== original, await clips(D));
    const Z = await project(), rz = await cut(Z, [1, 2, 3, 4]);
    check("all of them: nothing but the speech and natural pauses is left", about(await played(Z), [[0, 1.75], [6.6, 8.95], [11.45, 13.5]]), await played(Z));
    await restoreAll(Z, rz);
    check("  and restored", (await state(Z)) === original, await clips(Z));

    // what is refused
    const R = await project(), token = (await read(R)).list, op = (extra: object) => ({ op: "rough_cut", id: "talk", list: token, cuts: [1], ...extra });
    await refused("a list name that is not this list's is refused", R, op({ list: "0".repeat(16) }), "stale_list");
    await refused("  as is one read with other settings", R, op({ min_silence: 2 }), "stale_list");
    await refused("  and a number the list has not got", R, op({ cuts: [9] }), "bad_value");
    await refused("  and cuts that are not numbers", R, op({ cuts: ["1"] }), "bad_value");
    await refused("  and none at all", R, op({ cuts: [] }), "bad_value");
    await refused("  and a kept pause longer than the pause that is long", R, op({ min_silence: 1, keep_silence: 2 }), "bad_value");
    await one(R, { op: "trim_clip", id: "talk", trim_end: 0.5 });
    await refused("a list read before the clip was trimmed is refused", R, op({}), "stale_list");

    // a clip already cut in pieces: the list reads the pieces as one, pauses across a join included
    const P = await project(), first = await cut(P, [2]), again = await read(P);
    check("read again after a cut, the clip's pieces are one list with what is left", same(kinds(again), [[1, "filler", 0], [2, "silence", 0]]), again.cuts);
    check("  the same from either piece", same(kinds(await read(P, {}, first.segments[1])), kinds(again)));
    const rp = await cut(P, [1, 2]);
    check("  and they cut in the piece that plays each", about(await played(P), [[0, 1.75], [6.6, 8.95], [11.45, 13.5]]), await played(P));
    await restoreAll(P, rp); await restoreAll(P, first);
    check("  restored in turn, the clip is whole again", (await state(P)) === original, await clips(P));
    const J = await project();
    await one(J, { op: "remove_range", id: "talk", start: 9.5, end: 10.9 });
    const joined = await read(J), pause = joined.cuts.filter((c: any) => c.kind === "silence").pop();
    check("a pause that runs over an earlier cut is one pause, as it sounds", Math.abs(pause.pause_seconds - 1.6) < 0.05, joined.cuts);
    await cut(J, [pause.cut]);
    check("  and is shortened on both sides of the join", about(await played(J), [[0, 8.95], [11.45, 13.5]]), await played(J));

    const H = await project(talk, TALK, [{ op: "add_clip", track: "main", src: talk, id: "talk", speed: 2 }]), originalH = await state(H), listH = await read(H);
    check("at twice the speed the pauses are measured as they are heard: 1.3 s is not long, 1.5 s is", same(of(listH, "silence").length, 2) && Math.abs(listH.cuts.find((c: any) => c.kind === "silence" && !c.within).saves_seconds - 1) < 0.05, listH.cuts);
    const rh = await cut(H, [1, 2]);
    await restoreAll(H, rh);
    check("  and a cut of a sped-up clip comes back", (await state(H)) === originalH, await clips(H));

    const I = await project(talk, TALK, [{ op: "add_clip", track: "overlay", src: talk, id: "talk", at: 0 }]), originalI = await state(I), ri = await cut(I, [1, 4]);
    const placed = (await clips(I, "overlay")).map((c) => [+(c.start ?? 0).toFixed(2), +c.duration.toFixed(2)]);
    check("on a free track the pieces close up", placed.length === 3 && placed.every(([s], i) => !i || Math.abs(s - placed[i - 1][0] - placed[i - 1][1]) < 0.01), placed);
    await restoreAll(I, ri);
    check("  and are restored", (await state(I)) === originalI, await clips(I, "overlay"));

    const G = await project(talk, TALK, [{ op: "add_clip", track: "main", src: talk, id: "talk" }, { op: "detach_audio", id: "talk" }]), originalG = await state(G), rg = await cut(G, [1, 2, 4]);
    const sound = async (F: string) => (await tracks(F)).filter((t) => t.id !== "main").flatMap((t) => t.clips).map((c: any) => [+(c.in ?? 0).toFixed(2), +((c.in ?? 0) + c.duration).toFixed(2)]);
    check("detached audio is cut as its picture is", same(await sound(G), await played(G)), [await sound(G), await played(G)]);
    await restoreAll(G, rg);
    check("  and restored with it", (await state(G)) === originalG, await tracks(G));

    // an engine can time a short word with no length, at the very time the next one starts (whisper.cpp did)
    const Y = await project(), at = transcriptFile(Y, talk), saved = JSON.parse(readFileSync(at, "utf8"));
    saved.words[6].start = saved.words[6].end = saved.words[7].start;
    writeFileSync(at, JSON.stringify(saved));
    check("a word with no length of its own does not drop the take it is in", of(await read(Y), "take").length === 1, (await read(Y)).cuts);

    const Q = await project(clean, CLEAN), none = await read(Q);
    check("a clip with nothing to cut says so with an empty list", none.cuts.length === 0 && none.not_proposed.length === 0 && none.saves_seconds === 0, none);
    const S = await project(clean, CLEAN, [{ op: "add_clip", track: "main", src: clean, id: "talk" }]);
    try { await api.suggestCuts(S, "talk", { fillers: "um" }); check("fillers must be a list of words", false, "no error"); } catch (e: any) { check("fillers must be a list of words, with a hint", e.code === "bad_value" && !!e.hint, e.message); }
    check("a word named as a filler is proposed as one", (await read(Q, { fillers: ["nhé"] })).not_proposed.some((x: any) => x.kind === "filler" && x.text === "nhé."), await read(Q, { fillers: ["nhé"] }));

    // a picture that runs on after its sound has ended: that stretch is heard as silence, so it is a pause at the end
    const bare = movie("bare", CLEAN, 3.6), tailed = join(dir, "tailed.mov");
    ff("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=6", "-i", bare, "-map", "0:v", "-map", "1:a", "-pix_fmt", "yuv420p", "-c:a", "copy", tailed);
    const T = await project(tailed, CLEAN), originalT = await state(T), listT = await read(T), end = listT.cuts.at(-1);
    check("suggest_cuts offers the end where the sound has stopped before the picture", same(kinds(listT), [[1, "silence", 0]]) && end.end === 6 && end.saves_seconds > 2, listT.cuts);
    const rt = await cut(T, [1]);
    check("  cutting it leaves half a kept pause after the last word", about(await played(T), [[0, CLEAN.at(-1)![1] + 0.25]]), await played(T));
    await restoreAll(T, rt);
    check("  and the end comes back", (await state(T)) === originalT, { restore: rt.restore, clips: await clips(T) });

    const old = (await read(A)).list;
    movie("talk", TALK, 13.5, 500);
    await refused("after the source file was replaced, the old list cuts nothing", A, { op: "rough_cut", id: "talk", list: old, cuts: [1] }, "stale_list");
  } finally {
    process.env.PATH = was.path;
    if (was.model === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was.model;
  }
}
