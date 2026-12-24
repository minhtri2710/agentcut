// The moment catalog (src/moments.ts): independent synthetic fixtures with known contents. Cuts at known times, a sharp and a blurred copy of one
// picture, a dark shot, a flat shot, a shot repeated in another file (a duplicate), a tone and a silence; labels by an author; EN/VI search; the
// catalog follows the file's version (a source replaced in place is not served, then indexed again); cancel leaves no catalog; a second index and a
// search are fast; insert and timeline jump; the CLI. Run: bun tests/moments.ts [--keep]          (needs ffmpeg on PATH)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli } from "./harness.ts";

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
