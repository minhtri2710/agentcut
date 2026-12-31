// The moment catalog (src/moments.ts): independent synthetic fixtures with known contents. Cuts at known times, a sharp and a blurred copy of one
// picture, a dark shot, a flat shot, a shot repeated in another file (a duplicate), a tone and a silence; labels by an author; EN/VI search; the
// catalog follows the file's version (a source replaced in place is not served, then indexed again); cancel leaves no catalog; a second index and a
// search are fast; insert and timeline jump; the CLI. Run: bun tests/moments.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli } from "./harness.ts";
import { passageRows } from "./passage-rows.ts";

const tmp = makeTmp("moments");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { catalogName } = await import("../src/preview-names.ts");
const t0 = performance.now();

const P = join(tmp, "proj"), M = join(P, "media");
api.create(P, { width: 640, height: 360, fps: 24 });
const S = "size=640x360:rate=24";
// a: test pattern 2 s | red 2 s | the pattern again, blurred, 2 s; sound: 440 Hz for 2 s, then silence
ff("-f", "lavfi", "-i", `testsrc2=${S}:duration=2`, "-f", "lavfi", "-i", `color=c=0xc02020:${S}:d=2,format=yuv420p`, "-f", "lavfi", "-i", `testsrc2=${S}:duration=2,gblur=sigma=8`,
  "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=4",
  "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0,format=yuv420p[v];[3][4]concat=n=2:v=0:a=1[a]", "-map", "[v]", "-map", "[a]", "-c:a", "aac", join(M, "a.mp4"));
// b: a near-black shot 2 s | the test pattern of a's first shot again 2 s (a duplicate of it); no sound
ff("-f", "lavfi", "-i", `color=c=0x060606:${S}:d=2`, "-f", "lavfi", "-i", `testsrc2=${S}:duration=2`, "-filter_complex", "[0][1]concat=n=2:v=1:a=0,format=yuv420p[v]", "-map", "[v]", join(M, "b.mp4"));
ff("-f", "lavfi", "-i", "sine=frequency=880:duration=3", join(M, "c.wav"));
ff("-f", "lavfi", "-i", `testsrc2=${S}:duration=1`, "-frames:v", "1", join(M, "d.png"));
await applyLatest(P, ["a.mp4", "b.mp4", "c.wav", "d.png"].map((f, i) => ({ op: "import_media", path: join(M, f), id: "abcd"[i] })));
await applyLatest(P, [{ op: "add_clip", track: "main", asset: "a", in: 0, duration: 4, id: "v1" }]);

console.log("index");
const cold = performance.now(), r1 = await api.moments.index(P), coldMs = performance.now() - cold;
check("index measures every video, image and audio asset once", JSON.stringify(r1.indexed) === '["a","b","c","d"]' && !r1.failed.length && !r1.missing.length, r1);
const w = performance.now(), r2 = await api.moments.index(P), warmMs = performance.now() - w;
check(`a second index measures nothing again (${warmMs.toFixed(1)} ms; cold ${coldMs.toFixed(0)} ms)`, r2.already.length === 4 && !r2.indexed.length && warmMs < 50, { r2, warmMs });

const all = (o: Record<string, unknown> = {}) => api.moments.find(P, { limit: 200, includeExcluded: true, ...o });
const of = (asset: string) => all({ asset }).results.sort((x: any, y: any) => x.start - y.start);
const A = of("a");
check("the shots of a start at its cuts (0, 2, 4 s) within one frame", A.length === 3 && [0, 2, 4].every((t, i) => Math.abs(A[i].start - t) <= 1 / 24 + 1e-3) && Math.abs(A[2].end - 6) < 0.05, A.map((m: any) => [m.start, m.end]));
check("  each shot has a frame inside it, its boundary confidence and what measured it", A.every((m: any) => m.thumb_t >= m.start && m.thumb_t < m.end && m.confidence > 0 && m.confidence <= 1 && /scdet/.test(m.provenance.measures)), A.map((m: any) => [m.thumb_t, m.confidence]));
check("the blurred copy is blurry and the sharp one sharp (sharpness well apart)", A[2].tags.includes("blurry") && A[2].exclusions.some((e: any) => e.reason === "blurry") && A[0].tags.includes("sharp") && A[0].signals.sharpness > 3 * A[2].signals.sharpness, A.map((m: any) => m.signals.sharpness));
check("the solid red shot is flat (no texture), and excluded for it", A[1].exclusions.some((e: any) => e.reason === "flat") && !A[1].tags.includes("sharp"), A[1]);
check("the test pattern moves, the solid shot is static", A[0].tags.some((t: string) => t === "moving" || t === "fast") && A[1].tags.includes("static"), A.map((m: any) => m.tags));
check("the tone is loud enough to measure and the silence is quiet", A[0].signals.rms_db > -30 && A[2].tags.includes("quiet") && A[2].signals.rms_db < -60, A.map((m: any) => m.signals.rms_db));
const B = of("b");
check("the near-black shot is dark and excluded for it", B[0].tags.includes("dark") && B[0].exclusions.some((e: any) => e.reason === "dark"), B[0]);
check("b's test pattern is a duplicate of a's first shot (an earlier file), and a's is not", B[1].exclusions.some((e: any) => e.reason === "duplicate") && B[1].dup_of?.asset === "a" && !A[0].exclusions.length, { b: B[1], a: A[0].exclusions });
const C = of("c"), D = of("d");
check("the audio file is measured by its sound only; the image as one still", C.length === 1 && C[0].signals.rms_db > -25 && C[0].signals.luma === undefined && D.length === 1 && D[0].kind === "still" && D[0].insert.duration === 3, { C, D });

console.log("search");
const plain = api.moments.find(P, { limit: 200 });
check("a plain search leaves out the unusable moments and counts them", plain.excluded >= 4 && plain.results.every((m: any) => !m.exclusions.length), { excluded: plain.excluded, n: plain.total });
check("a word nothing holds matches nothing: there is no visual concept model", api.moments.find(P, { query: "dog" }).total === 0 && /no visual concept model/.test(api.moments.find(P, {}).searched));
const vi = api.moments.find(P, { query: "tĩnh", includeExcluded: true }), en = api.moments.find(P, { query: "static", includeExcluded: true });
check("a tag is found by its English or Vietnamese word, accents or not", vi.total > 0 && JSON.stringify(vi.results) === JSON.stringify(en.results) && JSON.stringify(api.moments.find(P, { query: "tinh", includeExcluded: true }).results) === JSON.stringify(en.results), { vi: vi.total, en: en.total });
check("asking for an exclusion by tag finds those moments", api.moments.find(P, { tags: ["dark"] }).results.some((m: any) => m.asset === "b" && m.start === 0));
check("an unknown tag is bad_value", (() => { try { api.moments.find(P, { tags: ["dogs"] }); return false; } catch (e: any) { return e.code === "bad_value"; } })());

console.log("labels");
const lab = await applyLatest(P, [{ op: "annotate_moment", asset: "a", start: 0.5, end: 1.5, label: "Chó nhảy xuống hồ" }], { author: "Linh" });
check("annotate_moment records the label with the call's author", lab.ok && JSON.stringify(api.openProject(P).load().assets.a.moments) === '[{"start":0.5,"end":1.5,"label":"Chó nhảy xuống hồ","by":"Linh"}]', api.openProject(P).load().assets.a);
const dog = api.moments.find(P, { query: "cho nhay" });
check("a label is found by its words (without accents too), with confidence 1 and who said it", dog.total >= 1 && dog.results[0].kind === "label" && dog.results[0].confidence === 1 && dog.results[0].provenance.labels[0] === "annotate_moment by Linh"
  && dog.results[0].start === 0.5 && dog.results[0].matched.every((x: any) => x.field === "label"), dog.results[0]);
check("  it is on the timeline (v1 plays a from 0): the jump goes to 0.5 s on v1", dog.results[0].on_timeline.length === 1 && dog.results[0].on_timeline[0].id === "v1" && dog.results[0].on_timeline[0].t === 0.5, dog.results[0].on_timeline);
await applyLatest(P, [{ op: "update_clip", id: "v1", set: { in: "250ms", duration: "0:03" } }]);
const timed = api.moments.find(P, { query: "cho nhay" }).results[0].on_timeline;
check("  and by the same rule when the clip's in and duration are time strings", timed.length === 1 && timed[0].t === 0.25, timed);
const summary = (await api.info(P)).summary;
check("  the text summary shows a time-string in-point in seconds", summary.includes("a@0.25"), summary);
await applyLatest(P, [{ op: "update_clip", id: "v1", set: { in: 0, duration: 4 } }]);
const ins = await applyLatest(P, [dog.results[0].insert]);
const added = api.openProject(P).load().tracks.find((t: any) => t.id === "main")!.clips.at(-1)!;
check("insert is one add_clip of that range of the source", ins.ok && added.asset === "a" && added.in === 0.5 && added.duration === 1, added);
const bad = await api.apply(P, [{ op: "annotate_moment", asset: "a", start: 5, end: 4, label: "x" }], { dryRun: true }).catch((e: any) => e);
check("a range outside the media is bad_value, an unknown asset not_found", bad.code === "bad_value" && (await api.apply(P, [{ op: "annotate_moment", asset: "zz", start: 0, end: 1, label: "x" }], { dryRun: true }).catch((e: any) => e)).code === "not_found");
const rm = await applyLatest(P, [{ op: "remove_moment", asset: "a", match: "Chó" }]);
check("remove_moment takes it away; undo brings it back", rm.ok && !api.openProject(P).load().assets.a.moments && (await api.undo(P, 1, api.openProject(P).load().revision)).done === 1 && api.openProject(P).load().assets.a.moments?.length === 1);

console.log("freshness");
const cache = join(P, ".agentcut", "cache"), catB = catalogName(join(M, "b.mp4"));
check("each catalog sits in the project cache under its file's version", existsSync(join(cache, catB)));
ff("-f", "lavfi", "-i", `testsrc2=${S}:duration=3`, "-pix_fmt", "yuv420p", join(M, "b.mp4")); // replaced in place
check("a source replaced in place is not served from the old catalog: it is unindexed until indexed again", api.moments.find(P, {}).unindexed.includes("b") && catalogName(join(M, "b.mp4")) !== catB);
const info = await api.cache.info(P);
check("  the old catalog is stale (a cleanup takes it first), the current ones are not", info.cache.kinds.moments?.stale === 1, info.cache.kinds);
const r3 = await api.moments.index(P);
check("  index measures only the changed file again", JSON.stringify(r3.indexed) === '["b"]' && r3.already.length === 3, r3);

console.log("cancel");
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=60", "-pix_fmt", "yuv420p", join(M, "long.mp4"));
await applyLatest(P, [{ op: "import_media", path: join(M, "long.mp4"), id: "long" }]);
const ctl = new AbortController(), job = api.moments.index(P, { assets: ["long"], signal: ctl.signal, progress: (d, n) => { if (d > 0.05 * n) ctl.abort(new Error("stop")); } });
const stopped = await job.then(() => "finished", (e) => (ctl.signal.aborted ? "cancelled" : String(e)));
check("a cancelled index stops its decode and writes no catalog for that file", stopped === "cancelled" && !readdirSync(cache).includes(catalogName(join(M, "long.mp4"))) && !readdirSync(cache).some((n) => n.includes(".part-")), { stopped, files: readdirSync(cache) });

console.log("latency");
await api.moments.index(P);
const lat: number[] = [];
for (let i = 0; i < 100; i++) { const s = performance.now(); api.moments.find(P, { query: i % 2 ? "static" : "cho" }); lat.push(performance.now() - s); }
lat.sort((x, y) => x - y);
check(`a search reads no media: p50 ${lat[50].toFixed(2)} ms, p95 ${lat[95].toFixed(2)} ms (n=100) under 20 ms`, lat[95] < 20, lat.slice(90));

console.log("a container that starts late");
{
  // an MPEG-TS whose timestamps start at 5 s: the moments are in media seconds from its first frame, like every other read of the file
  ff("-f", "lavfi", "-i", `testsrc2=${S}:duration=1.5`, "-f", "lavfi", "-i", `color=c=0xc02020:${S}:d=1.5`, "-filter_complex", "[0][1]concat=n=2:v=1:a=0,format=yuv420p[v]", "-map", "[v]",
    "-output_ts_offset", "5", "-c:v", "mpeg2video", "-q:v", "2", join(M, "late.ts"));
  await applyLatest(P, [{ op: "import_media", path: join(M, "late.ts"), id: "late" }]);
  const late = api.openProject(P).load().assets.late as any, r = await api.moments.index(P, { assets: ["late"] }), L = of("late");
  check("a file whose container starts late (" + late.container_start + " s) is indexed from its first frame: its shots start at 0 and at its cut (1.5 s)", late.container_start > 4 && JSON.stringify(r.indexed) === '["late"]'
    && L.length === 2 && Math.abs(L[0].start) < 1e-6 && Math.abs(L[1].start - 1.5) <= 1 / 24 + 1e-3, { r, shots: L.map((m: any) => [m.start, m.end]) });
}

{
  // an mp4 that starts at 5 s whose sound starts 0.7 s after its picture: a tone at 3.2-3.8 s of the file is measured there, as the editor plays it
  ff("-f", "lavfi", "-i", `testsrc2=${S}:duration=4`, "-itsoffset", "0.7", "-f", "lavfi", "-i", "aevalsrc='if(between(t,2.5,3.1),0.9*sin(2*PI*440*t),0)':s=48000:d=3.3",
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-bf", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-output_ts_offset", "5", join(M, "lateav.mp4"));
  await applyLatest(P, [{ op: "import_media", path: join(M, "lateav.mp4"), id: "lateav" }]);
  const r = await api.moments.index(P, { assets: ["lateav"] }), cat = (await import("../src/catalog.ts")).readCatalog(P, join(M, "lateav.mp4")) as any;
  const loud = cat?.audio?.rms?.map((v: number, q: number) => [q * cat.step, v]).filter(([, v]: number[]) => v > -20).map(([t]: number[]) => t) ?? [];
  check("  ...and its sound is on the same clock: a tone at 3.2-3.8 s is loud there and not before (a late sound keeps its lead-in)", JSON.stringify(r.indexed) === '["lateav"]'
    && loud.length > 0 && Math.min(...loud) >= 3.2 - cat.step - 1e-6 && Math.max(...loud) <= 3.8 + 1e-6, { r: r.failed, loud, step: cat?.step });
}

{
  // a catalog read is the reader's own: index_moments adds faces to the one it read before saving it, and a save that fails must not leave them in what the next reader gets
  const { readCatalog, catalogFile } = await import("../src/catalog.ts"), file = join(M, "a.mp4");
  const mine = readCatalog(P, file) as any, onDisk = JSON.parse(readFileSync(catalogFile(P, file), "utf8"));
  try { mine.faces = "changed"; mine.pieces[0].face = { share: 1, score: 1 }; } catch { /* refused: the same outcome for the next reader */ }
  const next = readCatalog(P, file) as any;
  check("a change to a catalog that was read reaches neither the next read nor the file", next.faces === onDisk.faces && JSON.stringify(next.pieces[0]) === JSON.stringify(onDisk.pieces[0]),
    { next: next.faces, disk: onDisk.faces, piece: next.pieces[0].face });
}

console.log("shorts: suggest");
{
  const SH = await import("../src/shorts.ts"), SE = await import("../src/sentences.ts"), { transcriptFile } = await import("../src/catalog.ts");
  /** a warning's readable text, as CLI and MCP show it, matches */
  const told = (warnings: { message: string }[], re: RegExp) => warnings.some((w) => re.test(w.message));
  const { writeFileSync, mkdirSync, copyFileSync } = await import("node:fs"), { dirname } = await import("node:path");
  const Q = join(tmp, "shorts"), QM = join(Q, "media");
  api.create(Q, { width: 320, height: 180, fps: 12 });
  /** one spoken sentence per 3 s of tone with 0.8 s of silence after it; "gain" the tone's amplitude, "noise" the amplitude of a constant white noise */
  const talk = (file: string, n: number, o: { gain?: number; noise?: number; dark?: boolean; cuts?: boolean } = {}) => {
    const len = n * 3.8 + 0.8, on = Array.from({ length: n }, (_, i) => "between(t," + (0.8 + i * 3.8).toFixed(2) + "," + (3.8 + i * 3.8).toFixed(2) + ")").join("+");
    ff("-f", "lavfi", "-i", (o.dark ? "color=c=0x060606:size=320x180:rate=12" : "testsrc2=size=320x180:rate=12") + ":duration=" + len + (o.cuts ? ",negate=enable='gte(t,4)*lt(mod(t-4,7.6),3.8)'" : ""), "-f", "lavfi", "-i",
      "aevalsrc='" + (o.gain ?? 0.3) + "*sin(2*PI*300*t)*(" + on + ")+" + (o.noise ?? 0) + "*(random(0)*2-1)':s=48000:d=" + len, "-pix_fmt", "yuv420p", "-c:a", "aac", join(QM, file));
    return len;
  };
  /** the saved words of a talk(): sentence i spoken in [0.8+3.8i, 3.8+3.8i], every time moved "shift" s late (what an engine's times do) */
  const say = (file: string, texts: string[], shift = 0.25) => {
    const words = texts.flatMap((s, i) => { const w = s.split(" "), d = 3 / w.length; return w.map((text, k) => ({ text, start: +(0.8 + i * 3.8 + k * d + shift).toFixed(3), end: +(0.8 + i * 3.8 + (k + 1) * d + shift).toFixed(3) })); });
    const f = transcriptFile(Q, join(QM, file));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ language: "en", words, engine: "whisper", model: null }));
  };
  const EN = ["Why do plants turn toward light?", "The stem grows faster in shade.", "A hormone collects on that side.", "Cells there stretch and grow longer.",
    "Seven days of this bends it.", "Farmers use the trick for tomatoes."];
  const VI = ["hôm nay mình nói về cà phê", "hạt rang đậm có vị đắng hơn", "nước nóng quá làm cháy bột", "bạn nên đợi ba mươi giây", "sau đó rót thật chậm tay", "ly cà phê sẽ thơm hơn"];
  talk("en.mp4", 6); talk("vi.mp4", 6); talk("quiet.mp4", 6, { gain: 0.006 }); talk("room.mp4", 6, { noise: 0.012 }); talk("loud.mp4", 6, { noise: 0.3 });
  talk("dark.mp4", 6, { dark: true }); talk("again.mp4", 6); talk("mute.mp4", 2); talk("new.mp4", 2);
  const files = ["en", "vi", "quiet", "room", "loud", "dark", "again", "mute", "new"];
  await applyLatest(Q, files.map((id) => ({ op: "import_media", path: join(QM, id + ".mp4"), id })));
  await api.moments.index(Q, { assets: files.filter((f) => f !== "new") });
  say("en.mp4", EN); say("vi.mp4", VI); say("quiet.mp4", EN); say("room.mp4", EN); say("loud.mp4", EN); say("dark.mp4", EN);
  say("again.mp4", [EN[0], EN[1], EN[2], EN[0], EN[1], EN[2]]); say("mute.mp4", []);
  const sug = (o: Record<string, unknown>) => api.shorts.suggest(Q, { min: 6, max: 12, ...o }) as any;
  const code = (o: Record<string, unknown>) => { try { sug(o); return "no error"; } catch (e: any) { return e.code; } };
  /** the tone plays in [0.8+3.8i, 3.8+3.8i]: a cut is inside a pause when no tone is within 60 ms of it */
  const quietAt = (t: number) => Array.from({ length: 6 }, (_, i) => [0.8 + i * 3.8, 3.8 + i * 3.8]).every(([a, b]) => t < a - 0.06 || t > b + 0.06);
  const cutsOk = (r: any) => r.candidates.length > 0 && r.candidates.every((c: any) => quietAt(c.start) && quietAt(c.end) && !told(c.warnings, /pause/));
  const apart = (r: any) => r.candidates.every((c: any, i: number) => r.candidates.every((d: any, k: number) => i === k || c.end <= d.start + 1e-3 || d.end <= c.start + 1e-3));

  await passageRows({ Q, EN, VI, say, quietAt });

  const en = sug({ asset: "en" });
  check("suggest: ranked candidates that do not overlap, each inside the asked lengths, with its opening words, text and measured reasons", en.candidates.length >= 2 && apart(en)
    && en.candidates.every((c: any, i: number) => c.rank === i + 1 && c.duration >= 6 && c.duration <= 12 && Math.abs(c.end - c.start - c.duration) < 2e-3 && c.text.startsWith(c.opening) && c.reasons.length > 1) && /heuristic/.test(en.ranking), en);
  check("  a candidate starts at a sentence start and ends at a sentence end", en.candidates.every((c: any) => EN.some((s) => c.text.startsWith(s)) && /[.?]$/.test(c.text)), en.candidates.map((c: any) => c.text));
  check("  its cuts lie in measured quiet although every word time is 0.25 s late", cutsOk(en), en.candidates.map((c: any) => [c.start, c.end, c.warnings]));
  check("  an opening question ranks its stretch first", en.candidates[0].text.startsWith(EN[0]) && en.candidates[0].reasons.some((r: string) => /question/.test(r)), en.candidates[0]);
  check("  the same input gives the same output", JSON.stringify(sug({ asset: "en" })) === JSON.stringify(en));
  check("  limit bounds the list", sug({ asset: "en", limit: 1 }).candidates.length === 1);
  const vi = sug({ asset: "vi" });
  check("unpunctuated Vietnamese is split into sentences at its measured pauses", cutsOk(vi) && apart(vi) && vi.candidates.every((c: any) => VI.some((s) => c.text.startsWith(s)) && VI.some((s) => c.text.endsWith(s))), vi.candidates);
  check("a quiet recording: the level comes from the file's own sound, and the cuts stay in its pauses", cutsOk(sug({ asset: "quiet" })), sug({ asset: "quiet" }));
  check("a recording with room noise: the cuts stay in its pauses", cutsOk(sug({ asset: "room" })), sug({ asset: "room" }));
  const loud = sug({ asset: "loud" });
  check("noise as loud as the speech: no pause is measurable and the result says so, on every candidate too", told(loud.warnings, /no pause/)
    && loud.candidates.every((c: any) => told(c.warnings, /start is not in a measured pause/) || c.start === 0), loud);
  const dark = sug({ asset: "dark" });
  check("a dark picture is a warning, never a reason to drop a stretch, and ranks by it lower", dark.candidates.length === en.candidates.length && dark.candidates.every((c: any) => told(c.warnings, /dark/))
    && dark.candidates[0].score < en.candidates[0].score, { dark: dark.candidates[0], en: en.candidates[0] });
  const s0 = en.candidates[0].signals, sd = dark.candidates[0].signals, sn = loud.candidates[0].signals;
  check("  the signals say what the reasons and warnings say: the opening, both cuts in a pause, the faults of the picture", s0.opens === "question" && s0.start_in_pause === true && s0.end_in_pause === true && s0.faults.length === 0
    && sd.faults.some((x: any) => x.name === "dark" && x.share >= 0.2 && x.share <= 1) && sn.end_in_pause === false, [s0, sd, sn]);
  const again = sug({ asset: "again" });
  check("the same words said twice appear once", again.candidates.filter((c: any) => c.text.includes(EN[0])).length === 1 && again.candidates.filter((c: any) => c.text.includes(EN[1])).length === 1, again.candidates.map((c: any) => c.text));
  await applyLatest(Q, [{ op: "annotate_moment", asset: "en", start: 1, end: 2, label: "skip this" }], { author: "Linh" });
  const labelled = sug({ asset: "en" });
  check("a candidate lists the labels that overlap it, and they change nothing else", JSON.stringify(labelled.candidates[0].labels) === '[{"start":1,"end":2,"label":"skip this","by":"Linh"}]'
    && JSON.stringify(labelled.candidates.map((c: any) => ({ ...c, labels: [] }))) === JSON.stringify(en.candidates), labelled.candidates);

  check("refusals: several video assets and none named; not indexed; no transcript; no spoken words", code({}) === "ambiguous_asset" && code({ asset: "new" }) === "not_indexed"
    && code({ asset: "zz" }) === "not_found" && code({ asset: "mute" }) === "no_speech", [code({}), code({ asset: "new" }), code({ asset: "zz" }), code({ asset: "mute" })]);
  await api.moments.index(Q, { assets: ["new"] });
  const none = (() => { try { sug({ asset: "new" }); } catch (e: any) { return e; } })() as any;
  check("  without a transcript: no_transcript, naming index_moments words=true (nothing is transcribed)", none?.code === "no_transcript" && /words=true/.test(none.hint), none?.toJSON?.());
  check("  bad ranges are refused, never clamped", [{ min: 0 }, { min: -1 }, { min: 20, max: 10 }, { max: Infinity }, { min: 70, max: undefined }, { limit: 0 }, { limit: 1.5 }, { limit: 1000 }].every((o) => code({ asset: "en", ...o }) === "bad_value"),
    [{ min: 0 }, { min: -1 }, { min: 20, max: 10 }, { max: Infinity }, { min: 70, max: undefined }, { limit: 0 }, { limit: 1.5 }, { limit: 1000 }].map((o) => code({ asset: "en", ...o })));
  const one = join(tmp, "one");
  api.create(one, { width: 320, height: 180, fps: 12 });
  copyFileSync(join(QM, "en.mp4"), join(one, "media", "en.mp4"));
  await applyLatest(one, [{ op: "import_media", path: join(one, "media", "en.mp4"), id: "talk" }]);
  await api.moments.index(one);
  const f = transcriptFile(one, join(one, "media", "en.mp4"));
  writeFileSync(f, readFileSync(transcriptFile(Q, join(QM, "en.mp4"))));
  const only = api.shorts.suggest(one, { min: 6, max: 12 }) as any;
  check("with one video asset it needs no name", only.asset === "talk" && only.candidates.length >= 2, only);
  const c = runCli(["-p", one, "shorts", "suggest", "--min", "6", "--max", "12", "--limit", "2"], { author: "cli" });
  check("CLI shorts suggest returns the same candidates", c.status === 0 && c.json.ok && JSON.stringify(c.json.candidates) === JSON.stringify(only.candidates.slice(0, 2)), c.json ?? c.stderr);
  check("CLI shorts with an unknown subcommand is a usage error", runCli(["-p", one, "shorts", "cut"], { author: "cli" }).status === 2);

  // two hours of words and levels, ranked without any file
  const n = 7200 * 3, env = Array.from({ length: 7200 * 16 }, (_, i) => (i % 64 < 52 ? -18 : -80));
  const words = Array.from({ length: n }, (_, i) => ({ text: "w" + ((i * 7919) % 5003) + (i % 11 === 10 ? "." : ""), start: +((i * 7200) / n).toFixed(3), end: +(((i + 1) * 7200) / n).toFixed(3) }));
  const at = performance.now(), big = SH.rankStretches({ words, env, duration: 7200, min: 15, max: 60, limit: 10 }), ms = performance.now() - at;
  check("2 h synthetic transcript ranked in " + ms.toFixed(0) + " ms", big.candidates.length === 10 && ms < 1000, { ms, n: big.candidates.length });
  // the worst case of the duplicate check: every sentence the same, at the longest length allowed
  const same = Array.from({ length: n }, (_, i) => ({ text: "w" + (i % 8) + (i % 8 === 7 ? "." : ""), start: words[i].start, end: words[i].end }));
  const at2 = performance.now(), rep = SH.rankStretches({ words: same, env, duration: 7200, min: 15, max: SH.SUGGEST.longest, limit: 50 }), ms2 = performance.now() - at2;
  check("2 h of one repeated sentence, at the longest length: one candidate in " + ms2.toFixed(0) + " ms", SH.SUGGEST.longest === 600 && rep.candidates.length === 1 && ms2 < 5000, { ms2, n: rep.candidates.length });
  // two one-word sentences with a short pause between them and a long one after the second: each break takes the pause at its own words
  const spoken = [[0.8, 1.3], [1.5, 1.8], [2.8, 4.8]], level = Array.from({ length: 6 * 16 }, (_, i) => (spoken.some(([a, b]) => i / 16 >= a && i / 16 < b) ? -18 : -80));
  const short = SH.rankStretches({ words: [{ text: "Stop.", start: 0.8, end: 1.3 }, { text: "Go.", start: 1.5, end: 1.8 }, { text: "Wait.", start: 2.8, end: 4.8 }], env: level, duration: 6, min: 0.2, max: 1.2, limit: 10 });
  const cut = Object.fromEntries(short.candidates.map((c) => [c.text, [c.start, c.end]]));
  check("short sentences are cut at their own pauses, in order", cut["Stop."]?.[1] >= 1.3 && cut["Stop."][1] <= 1.5 && cut["Go."]?.[0] >= 1.3 && cut["Go."][0] <= 1.5 && cut["Go."][1] >= 1.8 && cut["Go."][1] <= 2.8, cut);
  const rare = SE.pausesOf(Array.from({ length: 1600 }, (_, i) => (i % 400 >= 200 && i % 400 < 210 ? -80 : -18)), 100);
  check("a speaker who pauses under 3% of the time still has measured pauses", rare.runs.length === 4 && rare.level !== null, rare);
  // a very short sentence between two near pauses: the breaks never take them out of order, so no two candidates overlap
  const spokenAt = [[0.5, 2], [2.1875, 2.25], [2.4375, 4]], ev = Array.from({ length: 5 * 16 }, (_, i) => (spokenAt.some(([a, b]) => i / 16 >= a && i / 16 < b) ? -18 : -80));
  const tight = SH.rankStretches({ words: [{ text: "One.", start: 0.5, end: 2.3 }, { text: "Two.", start: 2.3, end: 2.35 }, { text: "Three.", start: 2.4, end: 4 }], env: ev, duration: 5, min: 0.05, max: 2.2, limit: 10 });
  check("cuts of short sentences stay in the order of the words", tight.candidates.length >= 2 && tight.candidates.every((c, i) => c.end > c.start && tight.candidates.every((d, k) => i === k || c.end <= d.start + 1e-3 || d.end <= c.start + 1e-3)), tight.candidates);
  check("a length over the longest allowed is refused", code({ asset: "en", max: 601 }) === "bad_value");

  // a shot change beside an edge: the stretch leaves the other shot out
  const frame = 1001 / 30000, two = Array.from({ length: 12 * 16 }, (_, i) => (i / 16 >= 1 && i / 16 < 4 || i / 16 >= 6 && i / 16 < 9 ? -18 : -80));
  const said = [{ text: "One.", start: 1, end: 4 }, { text: "Two.", start: 6, end: 9 }];
  const ranked = (cuts: [number, number][], min = 2) => SH.rankStretches({ words: said, env: two, duration: 12, min, max: 4, limit: 10, shots: { cuts, frame } }).candidates.sort((a, b) => a.start - b.start);
  const still = ranked([]), moved = ranked([[4.104, 40], [5.9, 40]]);
  check("an end with a shot change in the quiet after the last word stops half a frame before it; a start with one before the first word starts just after it",
    moved.length === 2 && still[0].end > 4.104 && still[1].start < 5.9 && moved[0].end <= 4.104 - frame / 2 && moved[0].end > 4.104 - frame && moved[1].start >= 5.9 && moved[1].start < 5.91
    && moved.every((c) => !c.warnings.length && c.signals.other_shot.start === null && c.signals.other_shot.end === null), { still, moved });
  const inSpeech = ranked([[3.9, 40], [6.1, 40]]);
  check("  a shot change inside the speech moves nothing (no word is clipped) and the candidate says another shot shows",
    inSpeech.length === 2 && inSpeech[0].end === still[0].end && inSpeech[1].start === still[1].start && told(inSpeech[0].warnings, /before the end: the next shot shows/)
    && told(inSpeech[1].warnings, /after the start: the shot before shows first/) && inSpeech[0].signals.other_shot.end! > 0, inSpeech);
  // a level is measured over a whole step, so a source that cuts sound and picture together can show the shot change up to a step inside the sound
  const codes = (w: { code: string }[]) => w.map((x) => x.code).join(), close = ranked([[3.96, 40], [6.04, 40]]);
  check("  a shot change within a level step inside the sound takes the edge, and the candidate says the word may lose it: not a cut in a measured pause",
    close.length === 2 && close[0].end < 3.96 && close[1].start > 6.04 && codes(close[0].warnings) === "end_into_sound" && codes(close[1].warnings) === "start_into_sound"
    && close[0].signals.end_in_pause === false && close[1].signals.start_in_pause === false && close.every((c) => !c.reasons.includes("both cuts lie in a measured pause")), close);
  const exact = ranked([[4, 40], [6, 40]]);
  check("  a shot change exactly where the sound stops or starts is no warning", exact.length === 2 && exact.every((c) => !c.warnings.length && c.signals.start_in_pause && c.signals.end_in_pause), exact);
  const atLeast = still[0].end - still[0].start - 0.05;
  check("  the lengths hold for the moved edges", ranked([[4.104, 40]], atLeast).every((c) => c.duration >= atLeast && c.duration <= 4) && ranked([[4.104, 40]], atLeast).length < ranked([], atLeast).length, [atLeast, ranked([], atLeast)]);

  check("  a shot change under half a frame inside an edge draws nothing of the other shot: no warning", JSON.stringify(SE.slivers(1, 5, { cuts: [[1.009, 40], [4.991, 40]], frame })) === '{"start":null,"end":null}'
    && JSON.stringify(SE.slivers(1, 5, { cuts: [[1.2, 40], [4.8, 40]], frame })) === '{"start":0.2,"end":0.2}', SE.slivers(1, 5, { cuts: [[1.009, 40], [4.991, 40]], frame }));

  // through the moment catalog of a real file: the picture changes 0.2 s after each sentence
  talk("shots.mp4", 6, { cuts: true });
  await applyLatest(Q, [{ op: "import_media", path: join(QM, "shots.mp4"), id: "shots" }]);
  await api.moments.index(Q, { assets: ["shots"] });
  say("shots.mp4", EN);
  // the first frame of each new picture (12 fps)
  const cutAt = Array.from({ length: 6 }, (_, i) => Math.ceil((4 + i * 3.8) * 12 - 1e-6) / 12), sh = sug({ asset: "shots" });
  check("suggest: no candidate ends in the next shot of the source", sh.candidates.length >= 2 && sh.candidates.every((c: any) => cutAt.every((t) => !(c.end > t - 1 / 24 + 2e-3 && c.end < t + 0.5) && !(c.start < t && c.start > t - 0.5))), sh.candidates.map((c: any) => [c.start, c.end, c.warnings]));
  const hadUv = process.env.AGENTCUT_UV;
  process.env.AGENTCUT_UV = join(tmp, "no-uv");
  const picked = (await api.shorts.make(Q, { asset: "shots", out: join(tmp, "shot-picks"), captions: "off", picks: [sh.candidates[0], { start: 0.5, end: 4.3 }].map((c: any) => ({ start: c.start, end: c.end })) })) as any;
  if (hadUv === undefined) delete process.env.AGENTCUT_UV; else process.env.AGENTCUT_UV = hadUv;
  check("make: a suggested stretch is made at its own times; an own pick that runs into the next shot keeps them too and says so", picked.shorts.every((s: any) => s.used.start === s.asked.start && s.used.end === s.asked.end)
    && !told(picked.shorts[0].warnings, /changes shot/) && told(picked.shorts[1].warnings, /before the end: the next shot shows/), picked.shorts);

  // an own pick that ends at a shot change just inside the sound: made at its times, and it says the word may lose its ending
  const { catalogFile } = await import("../src/catalog.ts"), file = catalogFile(Q, join(QM, "shots.mp4")), cat = JSON.parse(readFileSync(file, "utf8"));
  const pause = SE.pausesOf(cat.audio.env, cat.duration).runs, shot = pause[1].a - 0.04, onset = pause[1].b + 0.04;
  writeFileSync(file, JSON.stringify({ ...cat, cuts: [[shot, 40], [onset, 40]] }));
  process.env.AGENTCUT_UV = join(tmp, "no-uv");
  const clipped = (await api.shorts.make(Q, { asset: "shots", out: join(tmp, "shot-inside"), captions: "off", picks: [{ start: 0.5, end: shot - 1 / 24 }, { start: onset + 0.001, end: 11.8 }] })) as any;
  if (hadUv === undefined) delete process.env.AGENTCUT_UV; else process.env.AGENTCUT_UV = hadUv;
  check("make: an edge at a shot change just inside the sound stays, and the short says a word may lose it", clipped.shorts.every((s: any) => s.used.start === s.asked.start && s.used.end === s.asked.end)
    && told(clipped.shorts[0].warnings, /before the measured sound stops/) && told(clipped.shorts[1].warnings, /into measured sound/), clipped.shorts);
}

console.log("shorts: make");
{
  const { transcriptFile, catalogFile } = await import("../src/catalog.ts"), { FACE_MODEL, modelFile } = await import("../src/vision.ts");
  const { writeFileSync, mkdirSync, copyFileSync, rmSync, statSync, chmodSync } = await import("node:fs"), { dirname } = await import("node:path");
  const { fakePath, writeFake } = await import("./fake-bin.ts");
  const S = join(tmp, "src make"), SM = join(S, "media"), OUT = join(tmp, "made");
  api.create(S, { width: 640, height: 360, fps: 24 });
  /** tone in [0.8+3.8i, 3.8+3.8i], silence between: four sentences */
  const on = Array.from({ length: 4 }, (_, i) => "between(t," + (0.8 + i * 3.8).toFixed(2) + "," + (3.8 + i * 3.8).toFixed(2) + ")").join("+");
  ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=16", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*(" + on + ")':s=48000:d=16", "-pix_fmt", "yuv420p", "-c:a", "aac", join(SM, "talk.mp4"));
  copyFileSync(join(SM, "talk.mp4"), join(SM, "raw.mp4"));
  ff("-f", "lavfi", "-i", "testsrc2=size=360x640:rate=24:duration=4", "-pix_fmt", "yuv420p", join(SM, "tall.mp4"));
  ff("-f", "lavfi", "-i", "testsrc2=size=360x640:rate=24:duration=4", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*between(t,0.8,3.2)':s=48000:d=4", "-pix_fmt", "yuv420p", "-c:a", "aac", join(SM, "upright.mp4"));
  await applyLatest(S, ["talk", "raw", "tall", "upright"].map((id) => ({ op: "import_media", path: join(SM, id + ".mp4"), id })));
  await api.moments.index(S, { assets: ["talk", "tall", "upright"] });
  const abs = join(SM, "talk.mp4"), LINES = ["Why do plants turn?", "Stems grow in shade.", "A hormone collects there.", "Farmers use this trick."];
  const words = LINES.flatMap((s, i) => { const w = s.split(" "), d = 3 / w.length; return w.map((text, k) => ({ text, start: +(0.8 + i * 3.8 + k * d).toFixed(3), end: +(0.8 + i * 3.8 + (k + 1) * d).toFixed(3) })); });
  const tf = transcriptFile(S, abs);
  mkdirSync(dirname(tf), { recursive: true });
  writeFileSync(tf, JSON.stringify({ language: "en", words, engine: "whisper", model: null }));

  // a stand-in whisper that records every start: make_shorts must never run it
  const bin = join(tmp, "asr"), heard = join(tmp, "whisper-ran");
  writeFake(fakePath(join(bin, "whisper")), "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(heard) + ", 'ran'); process.exit(1);");
  const was = { PATH: process.env.PATH, UV: process.env.AGENTCUT_UV, MODEL: process.env.AGENTCUT_WHISPER_MODEL };
  process.env.PATH = bin + delimiter + was.PATH;
  delete process.env.AGENTCUT_WHISPER_MODEL;
  process.env.AGENTCUT_UV = join(tmp, "no-uv");

  const bytes = () => [readFileSync(join(S, "project.json"), "utf8"), readFileSync(tf, "utf8"), readFileSync(catalogFile(S, abs), "utf8")].join("\n");
  const before = bytes();
  const make = (o: Record<string, unknown>) => api.shorts.make(S, { asset: "talk", out: OUT, picks: [{ start: 0.5, end: 7.9 }], ...o } as any) as Promise<any>;
  const refused = async (o: Record<string, unknown>) => { try { await make(o); return "no error"; } catch (e: any) { return e.code; } };
  const entries = (d: string) => (existsSync(d) ? readdirSync(d).sort() : null);

  const bad = [{ picks: [] }, { picks: [{ start: 2, end: 2 }] }, { picks: [{ start: -1, end: 5 }] }, { picks: [{ start: 1, end: 99 }] }, { picks: [{ start: 1, end: 5, at: 1 }] },
    { picks: [{ start: 1, end: 5 }, { start: 3 }] }, { picks: Array.from({ length: 51 }, () => ({ start: 1, end: 5 })) }, { preset: "nope" }, { captions: "nope" }, { out: "" }, { out: join(S, "inside") }, { out: join(SM, "talk.mp4") }];
  const codes: string[] = [];
  for (const o of bad) codes.push(await refused(o));
  check("make: a bad pick, preset, caption preset or output folder is refused before anything is made", codes.every((c) => c !== "no error" && c !== undefined) && !existsSync(OUT) && !existsSync(join(S, "inside")), codes);

  if (process.platform !== "win32" && process.getuid!() !== 0) {
    const locked = join(tmp, "read-only");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    check("  an unwritable folder is refused", (await refused({ out: join(locked, "x") })) === "not_writable" && !readdirSync(locked).length);
    chmodSync(locked, 0o700);
  }

  const r = await make({ picks: [{ start: 0.5, end: 7.9, title: "Cây & ánh sáng: phần 1?" }, { start: 8.3, end: 15.2, title: "Cây & ánh sáng: phần 1?" }] });
  check("  without the vision engine the captions say that faces were not looked at", /uv|face model/.test(r.shorts[0].captions.unchecked.message), r.shorts[0].captions);
  check("make: one ordinary project per pick, named from the title, duplicates numbered", r.shorts.length === 2 && !r.failed.length && r.shorts.map((s: any) => s.title).join("|") === "Cây & ánh sáng: phần 1?|Cây & ánh sáng: phần 1?"
    && JSON.stringify(entries(OUT)) === JSON.stringify(["Cây & ánh sáng_ phần 1_", "Cây & ánh sáng_ phần 1_ 2"]), { r, on: entries(OUT) });
  const [a, b] = r.shorts;
  const open = async (dir: string) => (await api.info(dir, "json")) as any;
  const ia = await open(a.folder), clipsOf = (i: any, type: string) => i.timeline.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === type);
  const [va] = clipsOf(ia, "video"), [ca] = clipsOf(ia, "captions");
  check("  1080x1920 at the source's frame rate, revision 0, no validation error, nothing pending", ia.revision === 0 && ia.timeline.settings.width === 1080 && ia.timeline.settings.height === 1920 && ia.timeline.settings.fps === 24
    && ia.errors === 0 && ia.timeline.name === "Cây & ánh sáng: phần 1?" && !va.pending, ia);
  check("  one clip playing the used stretch of the source where it is (no copy)", clipsOf(ia, "video").length === 1 && va.in === a.used.start && Math.abs(va.in + va.duration - a.used.end) < 2e-3
    && ia.timeline.assets[va.asset].path === abs && !readdirSync(join(a.folder, "media")).length, { va, assets: ia.timeline.assets });
  check("  asked ends already in a pause stay; the report gives asked and used", a.asked.start === 0.5 && a.used.start === 0.5 && a.used.end === 7.9 && !a.warnings.length, a);
  check("  captions follow the clip, timed inside the short", ca && ca.words.map((w: any) => w.text).join(" ") === LINES.slice(0, 2).join(" ") && Math.abs(ca.start + ca.words[0].start - (0.8 - a.used.start)) < 2e-3
    && ca.timed_for?.asset === va.asset && a.captions.words === 8 && a.captions.preset === "tiktok", { ca, c: a.captions });
  check("  without a vision engine a landscape source is fit blur, and the result says why", va.fit === "blur" && a.framing.mode === "blur" && /uv/.test(a.framing.why.message), a.framing);
  check("  the saved words and catalog travel with the short, so nothing is transcribed there", readFileSync(transcriptFile(a.folder, abs), "utf8") === readFileSync(tf, "utf8") && existsSync(catalogFile(a.folder, abs)) && !existsSync(heard));
  const bText = readFileSync(join(b.folder, "project.json"), "utf8");
  await applyLatest(a.folder, [{ op: "trim_clip", id: va.id, trim_start: 0.5 }]);
  check("  editing one short leaves the other and the source unchanged", readFileSync(join(b.folder, "project.json"), "utf8") === bText && bytes() === before);
  const frame = join(tmp, "short.jpg");
  await api.frame(a.folder, 1, { out: frame });
  check("  a short previews", statSync(frame).size > 1000);

  const made = entries(OUT);
  check("make: a name that exists is refused and nothing is created", (await refused({ picks: [{ start: 1, end: 5, title: "new one" }, { start: 1, end: 5, title: "cây & ÁNH sáng: phần 1?" }] })) === "exists" && JSON.stringify(entries(OUT)) === JSON.stringify(made), entries(OUT));
  const names = await make({ out: join(tmp, "names"), captions: "off", picks: [{ start: 1, end: 5, title: "CON" }, { start: 1, end: 5, title: "..." }, { start: 1, end: 5, title: "ố".repeat(200) }, { start: 1, end: 5, title: " a/b. " }] });
  const n = names.shorts.map((s: any) => s.folder.slice(join(tmp, "names").length + 1));
  check("  folder names are safe on every system: a device name, dots, a very long title, separators", n[0] === "_CON" && n[1] === "short 2" && Buffer.byteLength(n[2]) <= 100 && n[2].startsWith("ố") && n[3] === "a_b", { n, failed: names.failed });
  check("  captions off: none are made and the result says so", names.shorts[0].captions.off.code === "captions_off" && !clipsOf(await open(names.shorts[0].folder), "captions").length, names.shorts[0].captions);

  // ends: moved into the nearest measured pause, by the same cuts suggest_shorts uses
  const moved = await make({ out: join(tmp, "moved"), picks: [{ start: 0.9, end: 7.3 }, { start: 5.9, end: 9.9 }] });
  const [m1, m2] = moved.shorts, quietAt = (t: number) => Array.from({ length: 4 }, (_, i) => [0.8 + i * 3.8, 3.8 + i * 3.8]).every(([x, y]) => t <= x || t >= y);
  check("make: an end near a pause moves into it, and asked and used times are both reported", m1.asked.start === 0.9 && m1.asked.end === 7.3 && m1.used.start < 0.8 && quietAt(m1.used.start) && m1.used.end > 7.6 && quietAt(m1.used.end) && !m1.warnings.length, m1);
  check("  an end with no pause near it stays as asked, with a warning", m2.used.start === 5.9 && m2.used.end === 9.9 && m2.warnings.filter((w: any) => /may clip a word/.test(w.message)).length === 2, m2);
  const raw = await make({ out: join(tmp, "raw"), asset: "raw", picks: [{ start: 0.9, end: 7.3 }] });
  check("  a source that is not indexed: times as asked, not checked against sound, no captions, each said", raw.shorts[0].used.start === 0.9 && raw.shorts[0].used.end === 7.3 && raw.shorts[0].warnings.some((w: any) => /not checked against sound/.test(w.message))
    && /no saved words/.test(raw.shorts[0].captions.off.message), raw.shorts[0]);
  const tall = await make({ out: join(tmp, "tall"), asset: "tall", picks: [{ start: 0, end: 3 }] });
  const vt = clipsOf(await open(tall.shorts[0].folder), "video")[0];
  check("  a source already in the target shape is left alone", tall.shorts[0].framing.mode === "source" && vt.fit === undefined && !tall.shorts[0].warnings.length, { f: tall.shorts[0], vt });

  // one failing: a folder that appears while the others are made
  const two = join(tmp, "two");
  const part = await make({ out: two, picks: [{ start: 1, end: 5, title: "a" }, { start: 1, end: 5, title: "b" }, { start: 1, end: 5, title: "c" }],
    progress: (d: number) => { if (d === 1) { mkdirSync(join(two, "b")); writeFileSync(join(two, "b", "mine.txt"), "keep"); } } });
  check("make: one short failing is reported, the others are made, and nothing is overwritten", part.shorts.length === 2 && part.failed.length === 1 && part.failed[0].title === "b" && part.failed[0].error.code === "exists"
    && JSON.stringify(entries(join(two, "b"))) === '["mine.txt"]' && JSON.stringify(entries(two)) === '["a","b","c"]', { part, on: entries(two) });

  const gone = join(tmp, "gone");
  const none2 = await make({ out: gone, picks: [{ start: 1, end: 5, title: "a" }], progress: () => mkdirSync(join(gone, "a"), { recursive: true }) }).then(() => null, (e: any) => e);
  check("  when no short can be made the call fails and lists why", none2?.code === "exists" && none2.details.failed[0].title === "a" && JSON.stringify(entries(gone)) === '["a"]', none2?.toJSON?.() ?? none2);

  const cut = join(tmp, "cancelled"), ctl = new AbortController();
  let midway = null as string[] | null;
  const stopped = await make({ out: cut, signal: ctl.signal, picks: [{ start: 1, end: 5, title: "a" }, { start: 1, end: 5, title: "b" }, { start: 1, end: 5, title: "c" }],
    progress: (d: number) => { if (d > 1 && d < 2 && !ctl.signal.aborted) { midway = entries(cut); ctl.abort(); } } }).then(() => null, (e: any) => e);
  check("make: cancel keeps what is finished, removes the unfinished folder and lists both", midway?.length === 2 && stopped?.code === "aborted" && stopped.details.shorts.map((s: any) => s.title).join() === "a"
    && stopped.details.unfinished.join() === "b,c" && JSON.stringify(entries(cut)) === '["a"]', { midway, stopped: stopped?.toJSON?.(), on: entries(cut) });
  const dead = join(cut, ".b.portable-" + spawnSync(process.execPath, ["-e", "0"]).pid + "-0123456789ab");
  mkdirSync(dead);
  await make({ out: cut, picks: [{ start: 1, end: 5, title: "d" }] });
  check("  the next run removes the hidden folder a killed process left", JSON.stringify(entries(cut)) === '["a","d"]', entries(cut));

  // with a vision engine and the face model: the short follows the subject, computed before it appears
  writeFake(fakePath(join(tmp, "fake-uv")), "if (process.env.UV_OFFLINE !== '1') { process.stderr.write('uv could reach the network'); process.exit(1); } process.stdout.write(JSON.stringify({ samples: [{ t: 0, x: 0.8, y: 0.5, kind: 'face', score: 0.9 }, { t: 3, x: 0.8, y: 0.5, kind: 'face', score: 0.9 }] }));");
  process.env.AGENTCUT_UV = fakePath(join(tmp, "fake-uv"));
  mkdirSync(dirname(modelFile(FACE_MODEL.name)), { recursive: true });
  writeFileSync(modelFile(FACE_MODEL.name), "stand-in");
  delete process.env.UV_OFFLINE; // set by the caller or not, make_shorts runs uv offline
  const f = await make({ out: join(tmp, "follow") });
  const fi = await open(f.shorts[0].folder), vf = clipsOf(fi, "video")[0];
  check("make: with the engine and face model the clip follows the subject, finished, with no pending request", f.shorts[0].framing.mode === "follow" && f.shorts[0].framing.subject === "face" && vf.fit === "cover" && vf.keyframes?.focus_x?.every((k: number[]) => k[1] > 0.6) && !vf.pending && fi.errors === 0, { f: f.shorts[0], vf });
  check("  and prepare in the short has nothing left to do", (await api.prepareStatus(f.shorts[0].folder)).ready === true);
  // the captions of a made short keep off the face below and out from under the app UI
  /** a face at this height of the source (and this tall) all the way through */
  const faceAt = (y: number, h: number) => writeFake(fakePath(join(tmp, "fake-uv")), "process.stdout.write(JSON.stringify({ samples: Array.from({ length: 97 }, (_, i) => ({ t: i / 6, x: 0.5, y: " + y + ", w: 0.3, h: " + h + ", kind: 'face', score: 0.95 })) }));");
  const textFindings = async (dir: string) => ((await api.review(dir)) as any).findings.filter((x: any) => x.type === "text_over_face" || x.type === "text_unsafe").map((x: any) => x.message);
  faceAt(0.7, 0.3);
  const low = await make({ out: join(tmp, "low-face"), picks: [{ start: 1, end: 5 }] });
  check("make: captions that would sit on the face are moved to a clear place, and the short passes review", low.shorts[0].captions.place?.y !== undefined && !low.shorts[0].warnings.some((w: any) => /captions/.test(w.message))
    && (await textFindings(low.shorts[0].folder)).length === 0, { s: low.shorts[0], f: await textFindings(low.shorts[0].folder) });
  faceAt(0.3, 0.2);
  const high = await make({ out: join(tmp, "high-face"), picks: [{ start: 1, end: 5 }] });
  check("  the preset's own place is kept when it is clear", high.shorts[0].captions.place === undefined && (await textFindings(high.shorts[0].folder)).length === 0, high.shorts[0]);
  // a source already in the target shape is analysed too
  const tallTf = transcriptFile(S, join(SM, "upright.mp4"));
  writeFileSync(tallTf, JSON.stringify({ language: "en", words: words.slice(0, 4), engine: "whisper", model: null }));
  faceAt(0.7, 0.3);
  const upright = await make({ asset: "upright", out: join(tmp, "upright"), picks: [{ start: 0, end: 4 }] });
  check("  captions of a source already in shape keep off its face too", upright.shorts[0].framing.mode === "source" && upright.shorts[0].captions.place?.y !== undefined && (await textFindings(upright.shorts[0].folder)).length === 0, upright.shorts[0]);
  faceAt(0.5, 1);
  const full = await make({ out: join(tmp, "full-face"), picks: [{ start: 1, end: 5 }] });
  check("  with no clear place the short is still made and says so", full.shorts.length === 1 && full.shorts[0].warnings.some((w: any) => /no place keeps the captions clear: over the face/.test(w.message)), full.shorts[0]);
  writeFake(fakePath(join(tmp, "fake-uv")), "process.stderr.write('no opencv offline'); process.exit(1);");
  const g = await make({ out: join(tmp, "broken"), picks: [{ start: 1, end: 5 }] });
  check("  a vision helper that fails leaves the short fit blur, with the reason", g.shorts[0]?.framing.mode === "blur" && /no opencv offline/.test(g.shorts[0].framing.why.message) && !clipsOf(await open(g.shorts[0].folder), "video")[0].pending, g);
  rmSync(modelFile(FACE_MODEL.name));

  const cm = runCli(["-p", S, "shorts", "make", "--asset", "talk", "--picks", '[{"start":1,"end":5,"title":"từ CLI"}]', "-o", join(tmp, "cli-out"), "--captions", "clean"], { author: "cli", env: { AGENTCUT_UV: join(tmp, "no-uv") } });
  check("CLI shorts make prints one result and progress on stderr", cm.status === 0 && cm.json.ok && cm.json.shorts[0].captions.preset === "clean" && /"progress"/.test(cm.stderr), cm.json ?? cm.stderr);
  check("make never ran the transcription engine, and the source project is byte for byte what it was", !existsSync(heard) && bytes() === before);
  process.env.PATH = was.PATH;
  for (const [k, v] of [["AGENTCUT_UV", was.UV], ["AGENTCUT_WHISPER_MODEL", was.MODEL]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
}

console.log("cli");
const cli = runCli(["-p", P, "moments", "find", "chó", "--limit", "3"], { author: "cli" });
check("CLI moments find searches the catalog", cli.status === 0 && cli.json.ok && cli.json.results[0]?.asset === "a", cli.json);
const ix = runCli(["-p", P, "moments", "index", "--ids", "a,b"], { author: "cli" });
check("CLI moments index takes asset ids", ix.status === 0 && ix.json.already.length === 2, ix.json);
check("CLI moments with an unknown subcommand is a usage error", runCli(["-p", P, "moments", "rebuild"], { author: "cli" }).status === 2);

const failed = failures();
console.log(failed ? `FAILED - ${failed} check(s) failed` : `OK - all checks passed in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failed) await removeTmp(tmp);
process.exit(failed ? 1 : 0);
