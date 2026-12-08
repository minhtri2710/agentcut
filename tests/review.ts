// Regression checks for the review of the colour/audio/vision/ui/verify round: one block per fixed bug.
// Run: bun tests/review.ts [--keep]          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, removeTmp } from "./harness.ts";

const tmp = mkdtempSync(join(tmpdir(), "agentcut-review-"));
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root (fonts/vision read it at load)
for (const k of ["AGENTCUT_TTS_PROVIDER", "AGENTCUT_TTS_URL", "AGENTCUT_TTS_KEY"]) delete process.env[k];
const api = await import("./author-api.ts");
// most rows here are about review, history files and error codes, not concurrency: a call reads the project's revision (info) and uses it.
// The rows about revisions, and the bad_version rows that must reach the write itself, pass theirs by hand.
const undoLatest = async (project: string, steps = 1) => api.undo(project, steps, (await api.info(project)).revision);
const redoLatest = async (project: string, steps = 1) => api.redo(project, steps, (await api.info(project)).revision);
const AN = await import("../src/analyze.ts");
const { gradeChain } = await import("../src/color.ts");
const { kfValue } = await import("../src/anim.ts");
const { startUi } = await import("../src/ui.ts");

const code = async (f: () => unknown) => { try { await f(); return "ok"; } catch (e: any) { return e.code ?? e.message; } };
const caught = async (f: () => unknown): Promise<any> => { try { await f(); return null; } catch (e) { return e; } };
/** every entry under dir with its content (a symlink with its target) and every directory's mtime, dir itself included: names and
 *  contents alone would miss a file created and removed again behind a link */
const tree = (dir: string): string => [".", ...readdirSync(dir, { recursive: true }).map(String).sort()].map((n) => {
  const f = join(dir, n), st = lstatSync(f);
  return `${n}:${st.isSymbolicLink() ? "->" + readlinkSync(f) : st.isDirectory() ? "/" + st.mtimeMs : readFileSync(f, "utf8")}`;
}).join("\n");

/** a hint about a history entry that cannot be read advises moving it out, never deleting it (it may be the only copy of a timeline) */
const moves = (hint = "") => /\bmove\b/.test(hint) && !/delete/.test(hint);

const m = join(tmp, "media"); mkdirSync(m);
ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=4", "-f", "lavfi", "-i", "sine=f=440:duration=4", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", join(m, "av.mp4"));
ff("-f", "lavfi", "-i", "sine=f=300:duration=2", join(m, "reply.wav"));
{
  const multi = join(m, "scenes-two-stream.mp4");
  ff("-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=1,drawbox=color=white:t=fill:enable='gte(t,0.5)'", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10:d=1", "-map", "0:v", "-map", "1:v", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-disposition:v:0", "0", "-disposition:v:1", "default", multi);
  const scenes = await AN.scenes(multi);
  check("scene analysis reads the first video stream, not the default stream", scenes.cuts.length === 1 && Math.abs(scenes.cuts[0] - 0.5) < 0.01, scenes.cuts);
}
{
  const scenes = await AN.scenes(join(m, "av.mp4")), silence = await AN.silence(join(m, "reply.wav"));
  check("analysis succeeds with no scene cuts or silence", scenes.cuts.length === 0 && scenes.shots.length === 1 && silence.silences.length === 0 && silence.speech.length === 1, { scenes, silence });
  for (const [name, run] of [
    ["scenes without video", () => AN.scenes(join(m, "reply.wav"))],
    ["silence with a rejected filter", () => AN.silence(join(m, "reply.wav"), -35, -1)],
  ] as const) {
    let error: any;
    try { await run(); } catch (e) { error = e; }
    check(`${name}: failed ffmpeg is decode_failed with its stderr tail`, error?.code === "decode_failed" && /Error|Invalid|stream/.test(error.message) && !!error.hint, error);
  }
}
const P = join(tmp, "proj");
api.create(P, { preset: "reels" });
const tl = async () => (await api.info(P, "json")).timeline as any;
const clip = async (id: string) => (await tl()).tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === id);

console.log("tts: script text never reaches argv");
{
  // a fake OS engine records its argv; a script starting with '-' used to be parsed as an option
  const bin = join(tmp, "bin");
  // say and espeak-ng read the script from the file after -f and write after -o / -w; the PowerShell (SAPI) script reads stdin and writes to AGENTCUT_SAPI_OUT
  const [exe, outFlag] = process.platform === "darwin" ? ["say", "-o"] : process.platform === "win32" ? ["powershell", ""] : ["espeak-ng", "-w"];
  fakeBin(bin, exe, `${ARGS}fs.writeFileSync(${JSON.stringify(join(tmp, "tts.args"))}, args.map((a) => a + "\\n").join(""));
fs.writeFileSync(${JSON.stringify(join(tmp, "tts.text"))}, after("-f") ? fs.readFileSync(after("-f")) : fs.readFileSync(0));
fs.copyFileSync(${JSON.stringify(join(m, "reply.wav"))}, process.env.AGENTCUT_SAPI_OUT || after(${JSON.stringify(outFlag)}));`);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  try {
    const r = await AN.tts("-5% off today", join(tmp, "vo.wav"));
    const args = readFileSync(join(tmp, "tts.args"), "utf8").split("\n");
    check("dash-leading script is passed as a file or on stdin, never as an argument", r.duration > 1 && !args.includes("-5% off today") && readFileSync(join(tmp, "tts.text"), "utf8") === "-5% off today", args);
  } finally { process.env.PATH = PATH; }
  if (process.platform === "darwin") {
    const r = await AN.tts("-5% off today", join(tmp, "say.wav"));
    check("real macOS say speaks a dash-leading script", r.duration > 0.5, r);
  }
}

console.log("colour: tint + gamma stay inside colorbalance's range");
{
  const g = gradeChain({ gamma: [1, 0, 1], tint: 1 }).join(",");
  const vals = [...g.matchAll(/[rgb][smh]=(-?[\d.]+)/g)].map((x) => Math.abs(+x[1]));
  const run = spawnSync("ffmpeg", ["-v", "error", "-i", join(m, "av.mp4"), "-frames:v", "1", "-vf", g, "-f", "null", "-"], { encoding: "utf8" });
  check("values clamped and ffmpeg accepts the chain", vals.every((v) => v <= 1) && run.status === 0, { g, err: run.stderr });
}

console.log("scopes: full-range luma");
{
  await applyLatest(P, [{ op: "add_clip", track: "main", type: "color", color: "#FFFFFF", duration: 1 }]);
  const s = await api.scopes(P, 0.5, { out: join(tmp, "white-scopes.jpg") });
  check("pure white reads as luma 1.0 (was 0.92 = limited range)", s.stats.luma.max > 0.98 && s.stats.luma.avg > 0.98, s.stats);
  await applyLatest(P, [{ op: "remove_clip", id: "col1" }]);
}

const add = await applyLatest(P, [{ op: "add_clip", track: "main", src: join(m, "av.mp4"), fit: "contain" }]);
const vid = add.results[0].id as string;

console.log("remove_background.model is validated with the timeline");
check("unknown model in update_clip -> validation_failed", await code(() => applyLatest(P, [{ op: "update_clip", id: vid, set: { remove_background: { model: "bogus" } } }])) === "validation_failed");
check("known model passes validation", (await api.validate(P)).valid && (await code(() => applyLatest(P, [{ op: "update_clip", id: vid, set: { remove_background: { model: "u2netp" } } }], { dryRun: true }))) === "ok");

console.log("detach_audio carries the audio processing");
{
  await applyLatest(P, [{ op: "update_clip", id: vid, set: { eq: "voice_clarity", pan: -0.5, normalize: true } }]);
  const r = await applyLatest(P, [{ op: "detach_audio", id: vid }]);
  const aud = (await clip(r.results[0].audio ?? r.results[0].id));
  const v = (await clip(vid));
  check("eq/pan/normalize moved to the audio clip", aud?.eq === "voice_clarity" && aud.pan === -0.5 && aud.normalize === true, aud);
  check("muted video keeps no audio fields", v.muted && v.eq === undefined && v.pan === undefined && v.normalize === undefined, v);
}

console.log("split keeps keyframes on the right half");
{
  await applyLatest(P, [
    { op: "set_keyframes", id: vid, prop: "opacity", keyframes: [[0, 0], [4, 1]] },
    { op: "set_keyframes", id: vid, prop: "speed", keyframes: [[0, 1], [4, 1]] },
  ], { allowInvalid: true });
  await applyLatest(P, [{ op: "set_keyframes", id: vid, prop: "speed", keyframes: null }]);
  const audId = (await tl()).tracks.flatMap((t: any) => t.clips).find((c: any) => c.attach_to === vid).id;
  await applyLatest(P, [{ op: "set_keyframes", id: audId, prop: "volume", keyframes: [[0, 1], [4, 0]] }]);
  const s = await applyLatest(P, [{ op: "split_clip", id: vid, at: 1 }]);
  const right = (await clip(s.results[0].right)), left = (await clip(vid));
  check("left half keeps its curve", kfValue(left.keyframes.opacity, 0.5) === 0.125, left.keyframes);
  check("right half continues the curve (was reset to static)", Math.abs(kfValue(right.keyframes.opacity, 0) - 0.25) < 1e-9 && Math.abs(kfValue(right.keyframes.opacity, 3) - 1) < 1e-9, right.keyframes);
  const ar = (await tl()).tracks.flatMap((t: any) => t.clips).find((c: any) => c.attach_to === right.id);
  check("detached audio's right half continues its volume curve", ar && Math.abs(kfValue(ar.keyframes.volume, 0) - 0.75) < 1e-9, ar?.keyframes);
}

console.log("revision must be an integer");
check("fractional revision -> bad_revision", await code(() => api.apply(P, [{ op: "add_marker", t: 1 }], { revision: 1.5 })) === "bad_revision");
check("NaN revision -> bad_revision", await code(() => api.apply(P, [{ op: "add_marker", t: 1 }], { revision: Number("abc") })) === "bad_revision");
check("undo with NaN revision -> bad_revision", await code(() => api.undo(P, 1, NaN)) === "bad_revision");

console.log("a project.json with no valid revision: the number its hint gives is safe to follow");
{
  const fresh = async (name: string, saves: number) => {
    const d = join(tmp, name);
    api.create(d, { preset: "reels" });
    for (let i = 0; i < saves; i++) await applyLatest(d, [{ op: "add_marker", t: i + 1 }]);
    return d;
  };
  const setRevision = (d: string, rev?: number) => { const t = JSON.parse(readFileSync(join(d, "project.json"), "utf8")); if (rev === undefined) delete t.revision; else t.revision = rev; writeFileSync(join(d, "project.json"), JSON.stringify(t)); };
  const d = await fresh("rev-hint", 3); // an agent that read revision 0, 1 or 2 may still hold it
  const lost = (await api.info(d)).revision; // the revision the file loses: the hint must give exactly this one
  setRevision(d);
  const err: any = await api.info(d).catch((x: any) => x), n = /"revision" to (\d+)/.exec(err.hint ?? "")?.[1];
  check("no revision: bad_revision, the hint keeps undo and gives the revision the file lost", err.code === "bad_revision" && /undo/.test(err.hint) && Number(n) === lost, { code: err.code, hint: err.hint, lost });
  setRevision(d, Number(n));
  check("after the number is set, a write at the newest revision an agent may still hold is a conflict", (await code(() => api.apply(d, [{ op: "add_marker", t: 9 }], { revision: lost - 1 }))) === "conflict");
  check("and a write at the number itself lands", (await code(() => api.apply(d, [{ op: "add_marker", t: 9 }], { revision: Number(n) }))) === "ok");
  const none = await fresh("rev-hint-empty", 0);
  setRevision(none);
  const e0: any = await api.info(none).catch((x: any) => x);
  check("a project with no history gets bad_revision and a hint with no number", e0.code === "bad_revision" && /undo/.test(e0.hint) && !/"revision" to \d/.test(e0.hint), { code: e0.code, hint: e0.hint });
  rmSync(join(none, ".agentcut"), { recursive: true, force: true }); // a deleted history looks the same as an empty one
  const e1: any = await api.info(none).catch((x: any) => x);
  check("a deleted history gets no number either, and reading the error creates no history", e1.code === "bad_revision" && !/"revision" to \d/.test(e1.hint) && !existsSync(join(none, ".agentcut")), { code: e1.code, hint: e1.hint });

  // undo is the way out of such a file: it lands above the number the file lost, so no state shares a number with another
  const marks = (dir: string) => JSON.parse(readFileSync(join(dir, "project.json"), "utf8")).markers.length;
  const u = await fresh("rev-undo", 3), held = (await api.info(u)).revision; // an agent that read the file before the damage holds this
  setRevision(u);
  const undone: any = await api.undo(u, 1, undefined);
  check("undo over a project.json with no valid revision lands above the number the file lost", undone.revision === held + 1 && (await api.info(u)).revision === undone.revision, { held, undone: undone.revision });
  check("an agent that holds the lost number gets a conflict, and the undone state stays", (await code(() => api.apply(u, [{ op: "add_marker", t: 9 }], { revision: held }))) === "conflict" && marks(u) === held - 1);
  setRevision(u);
  const again: any = await api.info(u).catch((x: any) => x);
  check("damaged again before any save: the hint gives the number the file had", Number(/"revision" to (\d+)/.exec(again.hint ?? "")?.[1]) === undone.revision, { hint: again.hint, had: undone.revision });
  const r = await fresh("rev-redo", 3), had = (await api.info(r)).revision, hadMarks = marks(r);
  setRevision(r);
  const back: any = await api.redo(r, 1, (await api.undo(r, 1, undefined) as any).revision);
  check("redo after it restores the damaged file's content at a fresh number", back.revision === had + 2 && marks(r) === hadMarks, { had, back: back.revision });

  // an entry is read only with its revision: one without is refused by name, over a readable file or a damaged one, and nothing is written
  const tree = (dir: string) => { const h = join(dir, ".agentcut", "history"); return JSON.stringify([readFileSync(join(dir, "project.json"), "utf8"), (readdirSync(h, { recursive: true }) as string[]).sort().map((f) => [f, lstatSync(join(h, f)).isFile() ? readFileSync(join(h, f), "utf8") : null])]); };
  // the hint of a refusal over a damaged file names the entry's path and does not call project.json fine
  const undoHint = (hint = "", file: string) => hint.startsWith(`move .agentcut/history/undo/${basename(file)} `) && /undo again/.test(hint) && moves(hint) && !hint.includes("is fine");
  // listed: the history act runs for this case (history lists every entry the same way, so one sound and one damaged case hold the rest; an entry that only holds bad timeline text reads, and history never opens that text)
  for (const [what, damaged, pick, text, listed] of [
    ["has no revision: the one undo restores", false, -1, (en: any) => { delete en.revision; return JSON.stringify(en); }, true],
    ["has no revision: one undo does not restore, over a project.json with no valid revision", true, 0, (en: any) => { delete en.revision; return JSON.stringify(en); }, false],
    ["is not an object: one undo does not restore, over a project.json with no valid revision", true, 0, () => "null", false],
    ["has no revision: the one undo restores, over a project.json with no valid revision", true, -1, (en: any) => { delete en.revision; return JSON.stringify(en); }, true],
    ["holds text that is not JSON: the one undo restores, over a project.json with no valid revision", true, -1, (en: any) => JSON.stringify({ ...en, timeline: "{ not json" }), false],
  ] as const) {
    const d = await fresh(`rev-entry-${what.replace(/\W+/g, "-")}`, 3), dir = join(d, ".agentcut", "history", "undo"), file = join(dir, readdirSync(dir).sort().at(pick)!);
    writeFileSync(file, text(JSON.parse(readFileSync(file, "utf8"))));
    if (damaged) setRevision(d);
    const before = tree(d), e: any = await Promise.resolve().then(async () => api.undo(d, 1, damaged ? undefined : (await api.info(d)).revision)).catch((x: any) => x);
    check(`an entry that ${what} is refused by name and nothing is written`, e.code === "bad_json" && !!e.hint && e.message.includes(basename(file)) && tree(d) === before, { code: e.code, message: e.message });
    if (damaged) check("  and its hint starts with the entry's path to move out, not a file that is fine, and says to undo again", undoHint(e.hint, file), { hint: e.hint });
    // history reads the same entries: it says the file is fine only when its own read of the file passed
    if (!listed) continue;
    const h: any = await Promise.resolve().then(() => api.history(d)).catch((x: any) => x);
    check(`history over an entry that ${what} is refused by name, and its hint ${damaged ? "does not call project.json fine" : "says project.json itself is fine"}, and says to move the entry out`,
      h.code === "bad_json" && h.message.includes(basename(file)) && (h.hint ?? "").includes(`.agentcut/history/undo/${basename(file)}`) && (/project\.json itself is fine/.test(h.hint ?? "") === !damaged) && moves(h.hint) && tree(d) === before, { code: h.code, hint: h.hint });
  }
  // a project.json that is not JSON at all has no revision to read either: the undo reads the entry it would restore, and the same hint follows
  {
    const d = await fresh("rev-entry-notjson", 3), dir = join(d, ".agentcut", "history", "undo"), file = join(dir, readdirSync(dir).sort().at(-1)!);
    const en = JSON.parse(readFileSync(file, "utf8")); delete en.revision; writeFileSync(file, JSON.stringify(en));
    writeFileSync(join(d, "project.json"), "{ not json");
    const before = tree(d), e: any = await Promise.resolve().then(() => api.undo(d, 1, undefined)).catch((x: any) => x);
    check("an entry without a revision is refused by name over a project.json that is not JSON, with the same hint, and nothing is written",
      e.code === "bad_json" && e.message.includes(basename(file)) && undoHint(e.hint, file) && tree(d) === before, { code: e.code, message: e.message, hint: e.hint });
  }
  // a project.json of another schema version fails its read too: history over an unreadable entry does not call it fine
  {
    const d = await fresh("rev-entry-version", 3), dir = join(d, ".agentcut", "history", "undo"), file = join(dir, readdirSync(dir).sort().at(-1)!);
    writeFileSync(file, "{ not json");
    const t = JSON.parse(readFileSync(join(d, "project.json"), "utf8")); t.version = 2; writeFileSync(join(d, "project.json"), JSON.stringify(t));
    const h: any = await Promise.resolve().then(() => api.history(d)).catch((x: any) => x);
    check("history over a project.json of another schema version and an unreadable entry: named by path, not called fine, no undo prescribed (an undo cannot run over that file), and the entry is to be moved, not deleted (it may still hold a timeline)",
      h.code === "bad_json" && (h.hint ?? "").includes(basename(file)) && !(h.hint ?? "").includes("is fine") && !/undo again/.test(h.hint ?? "") && moves(h.hint), { code: h.code, hint: h.hint });
  }
  // a damaged project.json alone refuses nothing: history still lists entries that all read
  {
    const d = await fresh("rev-entry-all-read", 3);
    setRevision(d);
    const h: any = await Promise.resolve().then(() => api.history(d)).catch((x: any) => x);
    check("history over a project.json with no valid revision lists entries that all read", h.undo?.length === 3 && h.redo?.length === 0, h);
  }
}

console.log("info prints a project that has a clip with no id (validate names it)");
{
  const d = join(tmp, "no-id");
  api.create(d, { preset: "reels" });
  await applyLatest(d, [{ op: "add_clip", track: "text", type: "text", text: "hello", at: 0, duration: 2 }]);
  const t = JSON.parse(readFileSync(join(d, "project.json"), "utf8"));
  for (const tr of t.tracks) for (const c of tr.clips) delete c.id;
  writeFileSync(join(d, "project.json"), JSON.stringify(t));
  const r: any = await api.info(d).catch((x: any) => x);
  check("info resolves with a summary of the clip and the validation error", typeof r.summary === "string" && r.summary.includes("hello") && r.errors >= 1, { code: r.code, message: r.message });
}

console.log("render -o subs.srt writes captions (CLI and MCP agree)");
{
  await applyLatest(P, [{ op: "add_captions", words: [{ text: "Hello", start: 0.2, end: 0.6 }, { text: "world", start: 0.6, end: 1 }] }]);
  const r: any = await api.render(P, { out: join(tmp, "subs.srt") });
  check("api.render .srt -> subtitle file", r.format === "srt" && r.cues === 1 && /hello world/i.test(readFileSync(join(tmp, "subs.srt"), "utf8")), r);
}

console.log("schema version: any version but SCHEMA_VERSION fails closed, nothing is rewritten");
{
  const { SCHEMA_VERSION } = await import("../src/model.ts");
  check("SCHEMA_VERSION is 1", SCHEMA_VERSION === 1, SCHEMA_VERSION);
  check("a new project and timeline_schema report SCHEMA_VERSION", (await tl()).version === SCHEMA_VERSION && (api.schema() as any).timeline.version === SCHEMA_VERSION, [(await tl()).version, (api.schema() as any).timeline.version]);
  const setVersion = (dir: string, v: unknown) => {
    const t = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
    if (v === undefined) delete t.version; else t.version = v;
    writeFileSync(join(dir, "project.json"), JSON.stringify(t, null, 2));
  };
  const everyPath: [string, (d: string) => unknown][] = [
    ["info", (d) => api.info(d, "json")],
    ["validate", (d) => api.validate(d)],
    ["apply", (d) => api.apply(d, [{ op: "add_marker", t: 1 }], { revision: 1 })], // 1: the revision d had when its version was changed (a create and one apply)
    ["apply --dry-run", (d) => api.apply(d, [{ op: "add_marker", t: 1 }], { dryRun: true })],
    ["undo", (d) => api.undo(d, 1, 1)],
    ["redo", (d) => api.redo(d, 1, 1)],
    ["frame", (d) => api.frame(d, 0)],
    ["sheet", (d) => api.sheet(d, {})],
    ["scopes", (d) => api.scopes(d, 0)],
    ["motion", (d) => api.motion(d, {})],
    ["audio_check", (d) => api.audioCheck(d, {})],
    ["review", (d) => api.review(d)],
    ["render", (d) => api.render(d, { out: join(d, "renders", "x.mp4") })],
    ["export otio", (d) => api.exportTimeline(d, { format: "otio", out: join(d, "x.otio") })],
    ["export fcpxml", (d) => api.exportTimeline(d, { format: "fcpxml", out: join(d, "x.fcpxml") })],
    ["export captions", (d) => api.exportCaptions(d, { out: join(d, "x.srt") })],
    ["prepare", (d) => api.prepare(d)],
    ["cache info", (d) => api.cache.info(d)],
    ["ui", async (d) => { const ui = await startUi(d, { port: 0 }); ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }],
  ];
  for (const [label, v] of [["version+1", SCHEMA_VERSION + 1], ["no version", undefined]] as const) {
    const d = join(tmp, `ver-${label.replace(/\W/g, "")}`);
    api.create(d, { preset: "reels" });
    await applyLatest(d, [{ op: "add_marker", t: 0.5 }]);
    setVersion(d, v);
    const before = readFileSync(join(d, "project.json"), "utf8");
    const hist = () => tree(join(d, ".agentcut", "history"));
    const h0 = hist();
    for (const [name, f] of everyPath) {
      const e = await caught(() => f(d));
      check(`${label}: ${name} -> bad_version`, e?.code === "bad_version", e ? { code: e.code, message: e.message } : "ok");
    }
    const e = await caught(() => api.info(d));
    check(`${label}: the hint names the value found, the one supported, and that there is no upgrade`,
      e?.hint?.includes(String(SCHEMA_VERSION)) && (v === undefined ? /missing/.test(e.hint) : e.hint.includes(String(v))) && /create a new project/.test(e.hint) && /no upgrade/.test(e.hint) && e.message.startsWith("project.json "), e);
    check(`${label}: project.json is byte-identical, history untouched`, readFileSync(join(d, "project.json"), "utf8") === before && hist() === h0);
  }
  for (const stack of ["undo", "redo"] as const) {
    const d = join(tmp, `ver-snap-${stack}`);
    api.create(d, { preset: "reels" });
    await applyLatest(d, [{ op: "add_marker", t: 0.5 }]);
    if (stack === "redo") await undoLatest(d);
    const dir = join(d, ".agentcut", "history", stack), f = join(dir, readdirSync(dir).filter((n) => n.endsWith(".json")).sort().pop()!);
    const snap = JSON.parse(readFileSync(f, "utf8")), inner = JSON.parse(snap.timeline);
    inner.version = SCHEMA_VERSION + 1; snap.timeline = JSON.stringify(inner);
    writeFileSync(f, JSON.stringify(snap));
    const before = readFileSync(join(d, "project.json"), "utf8"), snapBefore = readFileSync(f, "utf8");
    const e = await caught(() => (stack === "undo" ? undoLatest(d) : redoLatest(d)));
    check(`${stack}: a snapshot of another version -> bad_version`, e?.code === "bad_version", e ? { code: e.code, message: e.message } : "ok");
    check(`${stack}: the message names the snapshot, not project.json`, e?.message.includes(basename(f)) && /history snapshot/.test(e.message) && !e.message.startsWith("project.json"), e?.message);
    check(`${stack}: the hint says to move that entry out and that project.json is fine, not to recreate the project`,
      e?.hint?.includes(basename(f)) && /project\.json itself is fine/.test(e.hint) && moves(e.hint) && !/agentcut init/.test(e.hint), e?.hint);
    check(`${stack}: project.json and the snapshot are untouched`, readFileSync(join(d, "project.json"), "utf8") === before && existsSync(f) && readFileSync(f, "utf8") === snapBefore);
  }
}

console.log("undo/redo act only on history entries, never on a path named inside a snapshot");
{
  const { SCHEMA_VERSION } = await import("../src/model.ts");
  /** a project with `n` entries on `stack`; returns its dir */
  const make = async (name: string, stack: "undo" | "redo", n = 1) => {
    const d = join(tmp, name);
    api.create(d, { preset: "reels" });
    for (let i = 0; i < n; i++) await applyLatest(d, [{ op: "add_marker", t: 0.5 + i }]);
    if (stack === "redo") await undoLatest(d, n);
    return d;
  };
  const entries = (d: string, stack: string) => readdirSync(join(d, ".agentcut", "history", stack)).filter((x) => x.endsWith(".json")).sort();
  const run = (d: string, stack: string, steps = 1) => (stack === "undo" ? undoLatest(d, steps) : redoLatest(d, steps));
  for (const stack of ["undo", "redo"] as const) {
    // (a) a "file" key naming a file outside the project, (b) one naming a sibling inside the project but outside history
    for (const [label, where] of [["outside the project", join(tmp, "outside-victim.txt")], ["a sibling inside the project", "keep.txt"]] as const) {
      const d = await make(`path-${stack}-${label.replace(/\W/g, "")}`, stack);
      const victim = isAbsolute(where) ? where : join(d, where);
      writeFileSync(victim, "keep me");
      const f = join(d, ".agentcut", "history", stack, entries(d, stack).pop()!);
      const snap = JSON.parse(readFileSync(f, "utf8")); snap.file = victim; writeFileSync(f, JSON.stringify(snap));
      const e = await caught(() => run(d, stack));
      check(`${stack}: a snapshot naming a file ${label} does not delete it`, existsSync(victim) && readFileSync(victim, "utf8") === "keep me", e ? { code: e.code } : "ok");
      const e2 = await caught(() => (stack === "undo" ? redoLatest(d) : undoLatest(d)));
      check(`${stack}: ... nor does the opposite step (${label})`, existsSync(victim) && readFileSync(victim, "utf8") === "keep me", e2 ? { code: e2.code } : "ok");
    }
    // (c) an entry that is a symlink to a snapshot outside history, (d) the stack directory itself a symlink
    for (const kind of ["entry symlink", "stack dir symlink"] as const) {
      const d = await make(`link-${stack}-${kind.replace(/\W/g, "")}`, stack);
      const out = join(tmp, `elsewhere-${stack}-${kind.replace(/\W/g, "")}`); mkdirSync(out);
      const dir = join(d, ".agentcut", "history", stack);
      if (kind === "entry symlink") {
        const f = join(dir, entries(d, stack).pop()!);
        renameSync(f, join(out, "snap.json")); symlinkSync(join(out, "snap.json"), f);
      } else {
        for (const n of readdirSync(dir)) renameSync(join(dir, n), join(out, n));
        rmSync(dir, { recursive: true }); symlinkSync(out, dir);
      }
      const proj = readFileSync(join(d, "project.json"), "utf8"), hist = tree(join(d, ".agentcut", "history")), outside = tree(out);
      const e = await caught(() => run(d, stack));
      check(`${stack}: ${kind} -> unsafe_path`, e?.code === "unsafe_path", e ? { code: e.code, message: e.message } : "ok");
      check(`${stack}: ${kind}: project.json, the history dir and the target are byte-identical`,
        readFileSync(join(d, "project.json"), "utf8") === proj && tree(join(d, ".agentcut", "history")) === hist && tree(out) === outside);
    }
    // multi-step is all-or-nothing: a bad snapshot at the second step leaves everything as it was
    {
      const d = await make(`multi-${stack}`, stack, 2);
      const dir = join(d, ".agentcut", "history", stack), f = join(dir, entries(d, stack)[0]);
      const snap = JSON.parse(readFileSync(f, "utf8")), inner = JSON.parse(snap.timeline);
      inner.version = SCHEMA_VERSION + 1; snap.timeline = JSON.stringify(inner); writeFileSync(f, JSON.stringify(snap));
      const proj = readFileSync(join(d, "project.json"), "utf8"), hist = tree(join(d, ".agentcut", "history"));
      const e = await caught(() => run(d, stack, 2));
      check(`${stack} x2: the bad snapshot at the second step -> bad_version`, e?.code === "bad_version", e ? { code: e.code, message: e.message } : "ok");
      check(`${stack} x2: nothing was applied: project.json and both stacks are byte-identical`, readFileSync(join(d, "project.json"), "utf8") === proj && tree(join(d, ".agentcut", "history")) === hist);
    }
  }
}

console.log("history writes never follow a symlink, and nothing is written before a refusal");
{
  const make = async (name: string, stack: "undo" | "redo") => {
    const d = join(tmp, name);
    api.create(d, { preset: "reels" });
    await applyLatest(d, [{ op: "add_marker", t: 0.5 }]);
    if (stack === "redo") await undoLatest(d);
    return d;
  };
  const acts: [string, (d: string) => unknown][] = [
    ["undo", (d) => undoLatest(d)], ["redo", (d) => redoLatest(d)],
    ["apply", (d) => applyLatest(d, [{ op: "add_marker", t: 1 }])], ["history", (d) => api.history(d)],
  ];

  // DP-10: project.json as a link is replaced by a regular file; the file it pointed to is left alone
  {
    const d = await make("json-link", "undo"), target = join(tmp, "json-link-target.json");
    for (const [name, f] of [["apply", () => applyLatest(d, [{ op: "add_marker", t: 2 }])], ["undo", () => undoLatest(d)], ["redo", () => redoLatest(d)]] as const) {
      writeFileSync(target, readFileSync(join(d, "project.json"), "utf8"));
      const keep = readFileSync(target, "utf8");
      rmSync(join(d, "project.json")); symlinkSync(target, join(d, "project.json"));
      const e = await caught(f);
      check(`project.json as a link: ${name} leaves the target alone and writes a regular file`, readFileSync(target, "utf8") === keep && lstatSync(join(d, "project.json")).isFile(), e ? { code: e.code } : "ok");
    }
  }
  // a dangling project.json symlink is not a free slot for init
  {
    const d = join(tmp, "init-link"), target = join(tmp, "init-link-target.json");
    mkdirSync(d); symlinkSync(target, join(d, "project.json"));
    const e = await caught(() => api.create(d, { preset: "reels" }));
    check("create over a dangling project.json symlink -> exists, nothing written through it", e?.code === "exists" && !existsSync(target), e ? { code: e.code } : "created");
  }
  // DP-08: a bad entry in the stack a call would write to is refused before the call writes anything
  for (const stack of ["undo", "redo"] as const) for (const kind of ["symlink", "directory"] as const) {
    const d = await make(`opposite-${stack}-${kind}`, stack), other = stack === "undo" ? "redo" : "undo";
    const outside = join(tmp, `opposite-${stack}-${kind}-target.json`); writeFileSync(outside, "{}");
    mkdirSync(join(d, ".agentcut", "history", other), { recursive: true });
    const bad = join(d, ".agentcut", "history", other, "1.json");
    if (kind === "symlink") symlinkSync(outside, bad); else mkdirSync(bad);
    for (const [name, f] of [[stack, () => (stack === "undo" ? undoLatest(d) : redoLatest(d))], ["apply", () => applyLatest(d, [{ op: "add_marker", t: 1 }])]] as const) {
      const proj = readFileSync(join(d, "project.json"), "utf8"), hist = tree(join(d, ".agentcut", "history"));
      const e = await caught(f);
      check(`${name} with a ${kind} entry in ${other}/ -> unsafe_path, history and project.json byte-identical`,
        e?.code === "unsafe_path" && readFileSync(join(d, "project.json"), "utf8") === proj && tree(join(d, ".agentcut", "history")) === hist, e ? { code: e.code } : "ok");
    }
  }
  // DP-09: a symlinked .agentcut or history dir: refused before anything is created, written or removed there
  for (const kind of [".agentcut to a populated dir", ".agentcut to an empty dir", "history to a dir"] as const) {
    for (const stack of ["undo", "redo"] as const) {
      const d = await make(`dirlink-${kind.replace(/\W/g, "")}-${stack}`, stack), out = join(tmp, `dirlink-out-${kind.replace(/\W/g, "")}-${stack}`);
      if (kind === "history to a dir") { renameSync(join(d, ".agentcut", "history"), out); symlinkSync(out, join(d, ".agentcut", "history")); }
      else { if (kind === ".agentcut to a populated dir") renameSync(join(d, ".agentcut"), out); else { rmSync(join(d, ".agentcut"), { recursive: true }); mkdirSync(out); } symlinkSync(out, join(d, ".agentcut")); }
      for (const [name, f] of acts) {
        const proj = readFileSync(join(d, "project.json"), "utf8"), before = tree(out);
        const e = await caught(f.bind(null, d));
        check(`${kind} (${stack}): ${name} -> unsafe_path, nothing changed behind the link`,
          e?.code === "unsafe_path" && tree(out) === before && readFileSync(join(d, "project.json"), "utf8") === proj, e ? { code: e.code, message: e.message } : "ok");
      }
    }
  }
}

console.log("replace_timeline rejects a wrong or missing version itself (dry run and real apply agree)");
{
  const { SCHEMA_VERSION } = await import("../src/model.ts");
  const caught = async (f: () => unknown): Promise<any> => { try { await f(); return null; } catch (e) { return e; } };
  const d = join(tmp, "replace-version");
  api.create(d, { preset: "reels" });
  const before = readFileSync(join(d, "project.json"), "utf8");
  for (const [label, v] of [["version+1", SCHEMA_VERSION + 1], ["no version", undefined]] as const) for (const dryRun of [true, false]) {
    const t = JSON.parse(before); if (v === undefined) delete t.version; else t.version = v;
    const e = await caught(() => applyLatest(d, [{ op: "replace_timeline", timeline: t }], { dryRun }));
    check(`replace_timeline ${label}${dryRun ? " (dry run)" : ""} -> bad_version about the op input`,
      e?.code === "bad_version" && /op input/.test(e.message) && !e.message.startsWith("project.json") && e.hint.includes(`"version": ${SCHEMA_VERSION}`) && !/init/.test(e.hint), e ? { code: e.code, message: e.message, hint: e.hint } : "ok");
  }
  check("replace_timeline: project.json is byte-identical", readFileSync(join(d, "project.json"), "utf8") === before);
  const good = JSON.parse(before); good.name = "replaced";
  check("replace_timeline with the supported version is applied", (await caught(() => applyLatest(d, [{ op: "replace_timeline", timeline: good }]))) === null && (await api.info(d, "json")).timeline.name === "replaced");
}

console.log("ui: concurrent play renders share one job, the cache never sees a partial file");
{
  const ui = await startUi(P, { port: 0 });
  try {
    const post = (body: unknown) => fetch(`${ui.url}api/render`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as any);
    const T = Math.min(4, (await api.info(P)).duration as number); // a long range keeps the draft alive while it is polled and pruned
    const [a, b] = await Promise.all([post({ play: true, start: 0, end: T }), post({ play: true, start: 0, end: T })]);
    const rev = (await api.info(P)).revision;
    const final = join(P, "previews", "ui", `play-r${rev}-f0-${Math.round(T * (await tl()).settings.fps)}.mp4`);
    check("second request joins the running job", a.id === b.id, [a.id, b.id]);
    check("final path absent while rendering", a.status !== "running" || !existsSync(final));
    const uiDir = join(P, "previews", "ui"), parts = () => existsSync(uiDir) ? readdirSync(uiDir).filter((f) => f.includes(".part")) : [];
    let part: string[] = [];
    for (let i = 0; i < 3000 && !part.length; i++) { part = parts(); if (!part.length) await new Promise((ok) => setTimeout(ok, 5)); }
    const seen = part.length ? join(uiDir, part[0]) : "";
    if (seen) api.cache.prune(P); // a prune while the render runs must not take its draft
    check("draft is named .part-<pid>- (protected as in flight) and survives a prune", !!seen && part.every((f) => f.includes(`.part-${process.pid}-`)) && existsSync(seen), { part, now: parts() });
    let done: any = null;
    for (let i = 0; i < 300 && !done; i++) { const s: any = await fetch(`${ui.url}api/jobs/${a.id}`).then((r) => r.json()); if (s.status !== "running") done = s; else await new Promise((ok) => setTimeout(ok, 100)); }
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", final], { encoding: "utf8" });
    check("finished preview is complete and renamed into place", done?.status === "done" && Math.abs(Number(probe.stdout) - T) < 0.1 && parts().length === 0, { done, d: probe.stdout, left: parts() });
    const again = await post({ play: true, start: 0, end: T });
    check("next request is a cache hit", again.status === "done" && again.url === done.url);
  } finally { ui.server.closeAllConnections?.(); await new Promise((ok) => ui.server.close(ok)); }
}

console.log("review: a cancelled review stops, progress is reported, findings do not change");
{
  const { EditError } = await import("../src/model.ts");
  const RP = join(tmp, "rv-run");
  api.create(RP, { width: 320, height: 240, fps: 24 });
  await applyLatest(RP, [{ op: "add_clip", track: "main", src: join(m, "av.mp4"), duration: 2 }, { op: "add_clip", track: "main", type: "gap", duration: 1.5 }, { op: "add_clip", track: "main", src: join(m, "av.mp4"), duration: 2 }]);
  const ticks: [number, number][] = [];
  const plain: any = await api.review(RP);
  const reported: any = await api.review(RP, { progress: (d, n) => ticks.push([d, n]) });
  check("review reports each black-frame sample, 1..total", ticks.length === 28 && ticks.every(([d, n], i) => d === i + 1 && n === 28), { n: ticks.length, last: ticks.at(-1) });
  const black = plain.findings.filter((f: any) => f.type === "black_frames");
  check("the black gap is found at its time, and the findings are the same with a progress callback", black.length === 1 && black[0].t >= 1.9 && black[0].t <= 2.2 && black[0].end >= 3.3 && black[0].end <= 3.7 && JSON.stringify(plain.findings) === JSON.stringify(reported.findings), plain.findings);
  const ac = new AbortController();
  let seen = 0;
  const e: any = await api.review(RP, { signal: ac.signal, progress: () => { if (++seen === 3) ac.abort(new EditError("the review was cancelled", "aborted")); } }).catch((x) => x);
  check("a cancelled review stops at the next sample with code aborted", e?.code === "aborted" && seen === 3, { code: e?.code, seen });
  const pre = new AbortController();
  pre.abort(new EditError("the review was cancelled", "aborted"));
  await applyLatest(RP, [{ op: "add_clip", track: "text", text: "Hello", at: 0, duration: 2 }]);
  check("a review cancelled before it starts, with a text layer to measure, fails with aborted", (await api.review(RP, { signal: pre.signal }).catch((x) => x))?.code === "aborted");
}

console.log("review: history, rendered text contrast and speech pacing");
{
  const d = join(tmp, "review-memory");
  api.create(d, { width: 640, height: 360, fps: 30 });
  await applyLatest(d, [
    { op: "add_clip", track: "main", type: "color", color: "#ffffff", duration: 8 },
    { op: "add_clip", track: "text", text: "White on white", id: "title", duration: 7, y: "35%" },
    { op: "add_clip", track: "text", text: "B", id: "blink-review", at: 7, duration: 0.2 },
    { op: "add_captions", id: "spoken", style: "line", color: "#ffffff", background: "#000000", words: [
      { text: "one", start: 0.5, end: 1.2 }, { text: "two", start: 3.2, end: 4 }, { text: "three", start: 5, end: 6 },
    ] },
  ]);
  const a = await api.review(d, { black: false });
  const contrast = a.findings.find((f) => f.type === "low_text_contrast" && f.id === "title");
  check("first review returns crop evidence and marks findings new, without a timeline write",
    !!contrast?.evidence?.path && contrast.evidence.kind === "crop" && contrast.evidence.clip_id === "title"
    && readFileSync(contrast.evidence.path).subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))
    && a.diff.previous_revision === null && a.diff.new.length === a.findings.length && a.revision === (await api.info(d)).revision, a);
  const evidence = new Set(a.findings.flatMap((f) => f.evidence?.path ? [basename(f.evidence.path)] : []));
  const images = readdirSync(join(d, "previews", "review"));
  check("review writes only evidence it returns, not superseded crops or unflagged samples", images.length === evidence.size && images.every((f) => evidence.has(f)), images);
  check("caption box protects glyph contrast and their word timing reports slow speech and pauses",
    !a.findings.some((f) => f.type === "low_text_contrast" && f.id === "spoken")
    && a.pacing.some((p) => p.source === "captions" && p.windows.some((w) => w.wpm < 100))
    && a.findings.some((f) => f.type === "long_pause" && f.t === 1.2 && f.end === 3.2), a);
  const suggestion = a.suggestions.find((s) => s.finding === "low_text_contrast");
  check("contrast fix is an applicable project- and revision-scoped op", suggestion?.tool === "apply_ops" &&
    (suggestion.args as any).project === d && (suggestion.args as any).revision === a.revision, suggestion);
  if (suggestion) await applyLatest(d, (suggestion.args as any).ops);
  const b = await api.review(d, { black: false });
  check("review persists the previous revision and resolves a contrast issue without forgetting existing findings",
    b.revision === a.revision + 1 && b.diff.previous_revision === a.revision && b.diff.resolved.some((f) => f.id === "title" && f.type === "low_text_contrast")
    && b.diff.unchanged.some((f) => f.id === "blink-review" && f.type === "text_too_short")
    && !b.findings.some((f) => f.id === "title" && f.type === "low_text_contrast"), b);
  const disabled = await api.review(d, { black: false, contrast: false });
  check("different review coverage is not used as a comparison baseline", disabled.diff.previous_revision === null && !disabled.checked.contrast.enabled, disabled.diff);
}
{
  const d = join(tmp, "review-caption-pages");
  api.create(d, { width: 640, height: 360, fps: 30 });
  const words = [{ text: "Repeat", start: 0.5, end: 1 }, { text: "Repeat", start: 2.5, end: 3 }];
  await applyLatest(d, [
    { op: "add_clip", track: "main", type: "color", color: "#b0b0b0", duration: 2 },
    { op: "add_clip", track: "main", type: "color", color: "#000000", duration: 2, id: "second" },
    { op: "add_captions", id: "repeat", words, duration: 4, max_words: 1, style: "line", color: "#ffffff",
      stroke: { color: "#ffffff", width: 1 }, font_size: 64, y: "50%" },
  ]);
  const opts = { black: false };
  const low = (f: { type: string; id?: string }) => f.type === "low_text_contrast" && f.id === "repeat";
  const first = await api.review(d, opts);
  await applyLatest(d, [{ op: "update_clip", id: "second", set: { color: "#ffffff" } }]);
  const second = await api.review(d, opts);
  check("a worse second caption page does not resolve the first failing page, even with identical text",
    first.findings.filter(low).length === 1 && second.findings.filter(low).length === 2 &&
      second.diff.unchanged.filter(low).length === 1 && second.diff.new.filter(low).length === 1 && !second.diff.resolved.some(low),
    { first: first.findings.filter(low), second: second.findings.filter(low), resolved: second.diff.resolved.filter(low) });
  await applyLatest(d, [{ op: "update_clip", id: "repeat", set: { words: words.map((w) => ({ ...w, start: w.start + 0.3, end: w.end + 0.3 })) } }]);
  const retimed = await api.review(d, opts);
  check("retiming every word keeps both same-text caption page failures unchanged",
    retimed.diff.unchanged.filter(low).length === 2 && !retimed.diff.new.some(low) && !retimed.diff.resolved.some(low),
    { unchanged: retimed.diff.unchanged.filter(low), resolved: retimed.diff.resolved.filter(low) });
}
{
  const d = join(tmp, "review-caption-budget");
  api.create(d, { width: 640, height: 360, fps: 30 });
  const word = (i: number) => ({ text: "Word", start: i, end: i + 0.5 });
  await applyLatest(d, [
    { op: "add_clip", track: "main", type: "color", id: "backdrop", color: "#ffffff", duration: 81 },
    { op: "add_captions", id: "pages", style: "line", color: "#ffffff", stroke: { color: "#ffffff", width: 1 },
      font_size: 64, y: "50%", duration: 81, max_words: 1, words: [word(80)] },
  ]);
  const opts = { black: false };
  const a = await api.review(d, opts);
  await applyLatest(d, [{ op: "update_clip", id: "backdrop", set: { color: "#000000" } },
    { op: "update_clip", id: "pages", set: { words: Array.from({ length: 81 }, (_, i) => word(i)) } }]);
  const b = await api.review(d, opts);
  const low = (f: { type: string; id?: string; t: number }) => f.type === "low_text_contrast" && f.id === "pages" && f.t >= 80;
  const warm = await api.review(d, opts);
  check("an unsampled caption page is not resolved by checking other pages, including on a warm review",
    a.findings.some(low) && b.checked.contrast.clips.includes("pages") && b.checked.contrast.samples === 80
      && b.diff.not_compared.some(low) && !b.diff.resolved.some(low) && warm.diff.not_compared.some(low),
    { initial: a.findings.filter(low), coverage: b.checked.contrast, deferred: b.diff.not_compared.filter(low), warm: warm.diff.not_compared.filter(low) });
  await applyLatest(d, [{ op: "move_clip", id: "pages", at: 100 }]);
  const moved = await api.review(d, opts);
  check("moving the captions leaves the unsampled page deferred even when none of its old timeline position is visible",
    moved.checked.contrast.samples === 80 && moved.diff.not_compared.some(low) && !moved.diff.resolved.some(low),
    { coverage: moved.checked.contrast, deferred: moved.diff.not_compared.filter(low), resolved: moved.diff.resolved.filter(low) });
  await applyLatest(d, [{ op: "trim_clip", id: "pages", trim_start: 2 },
    { op: "add_clip", track: "text", text: "Other samples", at: 102, duration: 2, y: "25%" }]);
  const head = await api.review(d, opts);
  check("head trimming keeps the moved unsampled page deferred after its word times are shifted",
    head.checked.contrast.samples === 80 && head.diff.not_compared.some(low) && !head.diff.resolved.some(low),
    { coverage: head.checked.contrast, deferred: head.diff.not_compared.filter(low), resolved: head.diff.resolved.filter(low) });
  await applyLatest(d, [{ op: "trim_clip", id: "pages", trim_end: 1 }]);
  const trimmed = await api.review(d, opts);
  check("tail trimming off the previously flagged caption page resolves its deferred contrast finding",
    trimmed.diff.resolved.some(low) && !trimmed.diff.not_compared.some(low), trimmed.diff.resolved.filter(low));
}
{
  const d = join(tmp, "review-transcript");
  api.create(d, { width: 320, height: 240, fps: 30 });
  await applyLatest(d, [{ op: "add_clip", track: "main", src: join(m, "av.mp4"), id: "speech", in: 0.5, speed: 0.5, duration: 6 }]);
  const files = await import("../src/transcript-cache.ts");
  const paths = files.transcriptFiles(d, join(m, "av.mp4"), "en")!;
  files.saveTranscript(d, paths, { language: "en", words: [
    { text: "one", start: 0.75, end: 1.0 }, { text: "two", start: 2.3, end: 2.55 }, { text: "three", start: 2.75, end: 3.0 },
  ] });
  const r = await api.review(d, { black: false });
  const pause = r.findings.find((f) => f.type === "long_pause");
  check("pacing uses a cached transcript without an ASR run and maps media trim and speed to timeline time",
    r.pacing.some((p) => p.clip_id === "speech" && p.source === "transcript")
    && pause?.id === "speech" && pause.t === 1 && pause.end === 3.6 && pause.fix?.op === "remove_range" && !!pause.evidence?.path, r);
  const setMuted = (muted: boolean) => applyLatest(d, [{ op: "update_clip", id: "speech", set: { muted } }]);
  const hasPause = (issues: typeof r.findings) => issues.some((f) => f.type === "long_pause" && f.id === "speech");
  await setMuted(true);
  const muted = await api.review(d, { black: false });
  await applyLatest(d, [{ op: "add_marker", t: 1 }]);
  const stillMuted = await api.review(d, { black: false });
  await setMuted(false);
  const unmuted = await api.review(d, { black: false });
  check("unchecked pacing stays in the baseline across revisions and is unchanged when checked again",
    hasPause(muted.diff.not_compared) && hasPause(stillMuted.diff.not_compared) && hasPause(unmuted.diff.unchanged)
      && !hasPause(unmuted.diff.new), { muted: muted.diff, stillMuted: stillMuted.diff, unmuted: unmuted.diff });
  await applyLatest(d, [{ op: "add_captions", id: "partly-covered", words: [
    { text: "one", start: 1, end: 1.2 }, { text: "two", start: 3.6, end: 4 },
    { text: "three", start: 6.2, end: 6.4 }, { text: "four", start: 8, end: 8.4 },
  ] }]);
  const partial = await api.review(d, { black: false });
  const captionPauses = partial.findings.filter((f) => f.type === "long_pause" && f.id === "partly-covered");
  check("caption pacing reports the pause after the transcript-backed clip but neither duplicates nor bridges its coverage",
    partial.pacing.some((p) => p.clip_id === "partly-covered" && p.source === "captions") &&
    captionPauses.length === 1 && captionPauses[0].t === 6.4 && captionPauses[0].end === 8, captionPauses);
  await applyLatest(d, [{ op: "trim_clip", id: "partly-covered", duration: 8.1 }]);
  const clipped = await api.review(d, { black: false });
  const clippedPauses = clipped.findings.filter((f) => f.type === "long_pause" && f.id === "partly-covered");
  check("a caption word still counts for pacing when its visible tail trim falls before its midpoint",
    clippedPauses.length === 1 && clippedPauses[0].t === 6.4 && clippedPauses[0].end === 8, clippedPauses);
}

console.log("review: the black-frame scan remembers each source frame and reads each source once, in order");
{
  const { Project } = await import("../src/project.ts");
  const { Renderer } = await import("../src/render.ts");
  const { allClips, resolve, totalDuration, clipStart, normAnim, TEXTY } = await import("../src/model.ts");
  const A = join(m, "av.mp4"), dark = join(m, "dark.mp4"), edge = join(m, "edge25.mp4"), long = join(m, "long.mp4"), swap = join(m, "swap.mp4");
  ff("-f", "lavfi", "-i", "color=c=0x050505:s=320x240:r=24:d=6", "-pix_fmt", "yuv420p", dark);
  // 25 fps (the timelines run at 24): bright until 2.0 s, then dark
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=5,format=yuv420p,geq=lum='if(gte(T,2),5,lum(X,Y))':cb='if(gte(T,2),128,cb(X,Y))':cr='if(gte(T,2),128,cr(X,Y))'", "-pix_fmt", "yuv420p", edge);
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=12", "-pix_fmt", "yuv420p", long);
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=4", "-pix_fmt", "yuv420p", swap);
  const build = async (name: string, ops: object[]) => {
    const d = join(tmp, `bm-${name}`);
    api.create(d, { width: 320, height: 240, fps: 24 });
    const r: any = await applyLatest(d, ops);
    return { d, ids: r.results.map((x: any) => x.id as string) };
  };
  const vid = (extra: object = {}, src = A) => ({ op: "add_clip", track: "main", src, ...extra });
  const gap = (duration: number) => ({ op: "add_clip", track: "main", type: "gap", duration });
  // the scan as it was before the memo: the renderer draws every sample, runs are two or more dark samples in a row
  const renderOnly = async (d: string) => {
    const pj = new Project(d), t = pj.absolutized(resolve(pj.load())), T = totalDuration(t), step = 0.2, fps = Number(t.settings.fps);
    for (const c of allClips(t.tracks)) if (TEXTY.has(c.type)) c.type = "gap"; // the scan judges the picture under text: a gap keeps the clip's place and ends its track's run, as a skipped layer does
    const R = new Renderer(structuredClone(t), pj.root, Math.min(1, 64 / t.settings.width));
    const dips: [number, number][] = [], low: number[] = [];
    for (const tr of t.tracks) if (!tr.hidden && (tr.kind ?? "video") !== "audio") tr.clips.forEach((c: any, i: number) => {
      const s = i > 0 ? normAnim(c.transition, 0.5) : null;
      if (s?.type === "dip_black") dips.push([clipStart(c), clipStart(c) + s.duration]);
    });
    try {
      for (let x = 0; x < T - 1e-6; x += step) {
        const tt = Math.min(x, T - 1 / fps);
        await R.frame(tt);
        const px = R.pixels();
        let bright = 0;
        for (let i = 0; i < px.length; i += 4) if (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] > 24) bright++;
        if (bright / (px.length / 4) < 0.03 && !dips.some(([a, b]) => tt >= a - 1e-6 && tt <= b + 1e-6)) low.push(tt);
      }
    } finally { R.close(); }
    const runs: number[][] = [];
    for (let i = 0; i < low.length; i++) {
      let j = i;
      while (j + 1 < low.length && low[j + 1] - low[j] < step * 1.5) j++;
      if (j > i) runs.push([+low[i].toFixed(3), +Math.min(T, low[j] + step).toFixed(3)]);
      i = j;
    }
    return runs;
  };
  const scan = async (d: string) => {
    const stats: any = {}, rv: any = await api.review(d, { stats } as any), found = rv.findings.filter((f: any) => f.type === "black_frames") as any[];
    return { stats, found, black: found.map((f) => [f.t, f.end]) as number[][] };
  };
  const same = (...x: unknown[]) => x.every((v) => JSON.stringify(v) === JSON.stringify(x[0]));

  // guards: the six cases keep the findings the scan gave before the memo
  const truth: [string, object[], number[][], object[]?][] = [
    ["tr_clean", [vid(), vid(), vid()], [], [{ op: "add_transition", to: "vid2", type: "crossfade", duration: 0.5 }]],
    ["tr_gap", [vid({ duration: 3 }), gap(2), vid({ duration: 3 })], [[3, 5]]],
    ["tr_gap_short", [vid({ duration: 3 }), gap(0.3), vid({ duration: 3 })], [[3, 3.4]]],
    ["tr_dark", [vid({ duration: 3 }), vid({}, dark), vid({ duration: 3 })], [[3, 9]]],
    ["tr_fade", [vid({ exit: { type: "fade", duration: 1.5 } }), vid({ enter: { type: "fade", duration: 1.5 } })], []],
    ["tr_dip", [vid(), vid()], [], [{ op: "add_transition", to: "vid2", type: "dip_black", duration: 1.2 }]],
  ];
  for (const [name, ops, want, after] of truth) {
    const { d } = await build(name, ops);
    if (after) await applyLatest(d, after);
    const fresh = await scan(d), again = await scan(d);
    check(`${name}: black ${want.map(([a, b]) => `${a}-${b}`).join(", ") || "none"} on a first scan, from the memo, and as the renderer alone draws it`,
      same(fresh.black, want, again.black, await renderOnly(d)) && again.stats.frames === 0, { fresh: fresh.black, again: again.black, stats: again.stats });
  }

  // new rows
  const reuse = await build("reuse", [1, 2, 3, 4].map(() => vid({ in: 0, duration: 2 })));
  const rs = await scan(reuse.d);
  check("four clips over the same two seconds of source: each frame is decoded once and every sample comes from the plain path",
    rs.stats.frames > 0 && rs.stats.frames <= 2 * 24 && rs.stats.rendered === 0 && rs.stats.memo + rs.stats.read === 40 && !rs.black.length, rs.stats);

  const off = await build("offgrid", [vid({ in: 1.013, duration: 2 }, edge), vid({ in: 0.5, duration: 2.5 }, edge)]);
  const os = await scan(off.d), ref = await renderOnly(off.d);
  check("two clips with different in-point phases over a 25 fps source at a bright-to-dark edge: each is read on its own and the black runs are the renderer's",
    ref.length === 2 && same(os.black, ref) && os.stats.rendered === 0, { memo: os.black, renderer: ref, stats: os.stats });

  const edgeA = join(m, "edge25a.mp4"); // the same picture with an AAC track, as camera files have
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=5,format=yuv420p,geq=lum='if(gte(T,2),5,lum(X,Y))':cb='if(gte(T,2),128,cb(X,Y))':cr='if(gte(T,2),128,cr(X,Y))'",
    "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:a", "aac", "-shortest", "-pix_fmt", "yuv420p", edgeA);

  // one key, one stream: clip B (in 47.1/24 s) starts at the edge, between source frame 49 (1.96 s, bright) and 50 (2.00 s, dark), in the run that clip A (in 0.1/24 s) opened
  for (const [what, src, tag] of [["a video-only", edge, "video"], ["an AAC-carrying", edgeA, "aac"]] as const) {
    const mid = await build(`midrun-${tag}`, [vid({ in: 0.1 / 24, duration: 2 }, src), vid({ in: 47.1 / 24, duration: 2 }, src)]);
    const ms = await scan(mid.d), mref = await renderOnly(mid.d);
    check(`a clip that starts mid-run of another clip with the same key, at a bright-to-dark edge of ${what} 25 fps source: the black runs are the renderer's`,
      mref.length === 1 && same(ms.black, mref) && ms.stats.rendered === 0 && ms.stats.frames > 0, { memo: ms.black, renderer: mref, stats: ms.stats });
  }

  // a plain clip behind a leading transition: its stream starts after the transition's window, which the renderer draws
  const lead = await build("leading", [vid({ in: 0.1 / 24, duration: 2 }, edgeA), vid({ in: 40.1 / 24, duration: 2.5 }, edgeA)]);
  await applyLatest(lead.d, [{ op: "add_transition", to: lead.ids[1], type: "crossfade", duration: 0.5 }]);
  const ls = await scan(lead.d), lref = await renderOnly(lead.d);
  check("a plain clip behind a leading transition: the transition's samples are drawn, the rest come from the memo, and the black runs are the renderer's",
    lref.length === 1 && ls.stats.rendered > 0 && ls.stats.memo + ls.stats.read > 0 && same(ls.black, lref), { memo: ls.black, renderer: lref, stats: ls.stats });

  const ed = await build("edit", [0, 3, 6, 9].map((s) => vid({ in: s, duration: 1 }, long)));
  const e1 = await scan(ed.d);
  await applyLatest(ed.d, [{ op: "update_clip", id: ed.ids[3], set: { in: 11 } }]);
  const e2 = await scan(ed.d);
  check("a second review after one clip changed decodes only that clip's frames and takes the other three clips' samples from the memo",
    e1.stats.read === 20 && e2.stats.frames > 0 && e2.stats.frames <= 24 && e2.stats.read === 5 && e2.stats.memo === 15 && e2.stats.rendered === 0 && !e2.black.length, { first: e1.stats, second: e2.stats });

  const sw = await build("swap", [vid({ duration: 3 }, swap)]);
  const s1 = await scan(sw.d);
  ff("-f", "lavfi", "-i", "color=c=0x050505:s=320x240:r=24:d=4", "-pix_fmt", "yuv420p", swap);
  const s2 = await scan(sw.d);
  check("the memo is not used for a source file that changed: the new file is read and its black stretch found",
    !s1.black.length && same(s2.black, [[0, 3]], await renderOnly(sw.d)) && s2.stats.memo === 0 && s2.stats.frames > 0, { before: s1.black, after: s2.black, stats: s2.stats });

  const names = () => readdirSync(join(reuse.d, ".agentcut", "cache")).filter((f) => /^dark-.*\.json$/.test(f));
  const had = names(), counted = (api.cache.info(reuse.d) as any).cache.files;
  const pruned: any = api.cache.prune(reuse.d);
  const rebuilt = await scan(reuse.d);
  check("the memo is a cache file: cache info counts it, prune removes it, the next review rebuilds it",
    had.length === 1 && counted >= 1 && pruned.files.some((f: string) => f.includes(had[0])) && rebuilt.stats.memo === 0 && rebuilt.stats.frames > 0 && names().length === 1, { had, counted, pruned: pruned.files, stats: rebuilt.stats });

  const canBlock = process.platform !== "win32" && process.getuid?.() !== 0; // mode 0 stops no read on Windows or for root
  if (canBlock) chmodSync(join(reuse.d, ".agentcut", "cache", names()[0]), 0);
  const unreadable = await scan(reuse.d), rewritten = await scan(reuse.d);
  check("a memo file that cannot be read is a miss: the review still runs and writes the memo again, which the next review uses",
    !canBlock || unreadable.stats.memo === 0 && unreadable.stats.frames > 0 && !unreadable.black.length && rewritten.stats.memo > 0 && rewritten.stats.frames === 0, { unreadable: unreadable.stats, rewritten: rewritten.stats });
  {
    const { saveDarkMemo } = await import("../src/cache.ts");
    const memoFile = join(reuse.d, ".agentcut", "cache", names()[0]), memo = JSON.parse(readFileSync(memoFile, "utf8")), key = JSON.parse(memo.key), pixels = JSON.parse(key[3]);
    check("brightness cache keys include the explicit video stream mapping", JSON.stringify(pixels[9]) === JSON.stringify(["-map", "0:V:0"]), pixels);
    key[3] = JSON.stringify(pixels.slice(0, 9));
    saveDarkMemo(reuse.d, JSON.stringify(key), new Map(memo.runs.flatMap(([start, counts]: [number, number[]]) => counts.map((_, i) => [start + i, 0]))));
    rmSync(memoFile);
    const fresh = await scan(reuse.d);
    check("brightness samples cached before explicit stream selection are ignored", fresh.stats.memo === 0 && fresh.stats.frames > 0 && !fresh.black.length, fresh);
  }

  const mixed = await build("mixed", [vid({ in: 0, duration: 2 }), vid({ speed: 2, duration: 2 }), { op: "add_clip", track: "text", text: "Hi", at: 0.5, duration: 1 }]);
  const mx = await scan(mixed.d);
  check("clips off the fast path (a speed change) are drawn by the renderer, the rest from the memo even under a title, and the findings are the renderer's",
    mx.stats.memo + mx.stats.read === 10 && mx.stats.rendered === 10 && same(mx.black, await renderOnly(mixed.d)), mx.stats);
  const mx2 = await scan(mixed.d);
  check("an unchanged mixed scan also reuses all of the composited samples",
    mx2.stats.frames === 0 && mx2.stats.rendered === 0 && mx2.stats.memo === 20 && same(mx2.black, mx.black), mx2);

  const changed = await build("changed_composite", [gap(2)]);
  const beforeChange = await scan(changed.d), memoHit = await scan(changed.d);
  await applyLatest(changed.d, [{ op: "set_settings", background: "#ffffff" }]);
  const afterChange = await scan(changed.d);
  check("a canvas setting invalidates cached composite brightness",
    same(beforeChange.black, memoHit.black, [[0, 2]]) && memoHit.stats.rendered === 0 &&
    afterChange.stats.rendered === 10 && !afterChange.black.length, { beforeChange, memoHit, afterChange });

  const compositeSrc = join(m, "swap-composite.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=4", "-pix_fmt", "yuv420p", compositeSrc);
  const cs = await build("source_composite", [vid({ duration: 2, speed: 2 }, compositeSrc)]);
  const cs1 = await scan(cs.d), cs2 = await scan(cs.d);
  ff("-f", "lavfi", "-i", "color=c=0x050505:s=320x240:r=24:d=4", "-pix_fmt", "yuv420p", compositeSrc);
  const cs3 = await scan(cs.d);
  check("replacing a media file invalidates cached composite brightness without an edit",
    !cs1.black.length && cs2.stats.memo === 10 && cs3.stats.memo === 0 && cs3.stats.rendered === 10 &&
    same(cs3.black, [[0, 2]], await renderOnly(cs.d)), { cs1, cs2, cs3 });

  const manifest = join(m, "source.ffconcat");
  writeFileSync(manifest, "ffconcat version 1.0\nfile swap-composite.mp4\nduration 4\n");
  const concat = await build("concat_composite", [vid({ duration: 2, speed: 2 }, manifest)]);
  const concatDark = await scan(concat.d);
  ff("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=4", "-pix_fmt", "yuv420p", compositeSrc);
  const concatBright = await scan(concat.d);
  check("concat brightness is rescanned when a segment changes but the manifest doesn't",
    same(concatDark.black, [[0, 2]]) && concatBright.stats.memo === 0 && concatBright.stats.rendered === 10 && !concatBright.black.length,
    { concatDark, concatBright });

  // the black check judges the picture under text and captions: their layers are left out of the scan
  const txt = (extra: object = {}) => ({ op: "add_clip", track: "text", text: "TITLE", font_size: 150, at: 0, duration: 3, ...extra });
  const under = (f: any) => /^the footage under the text is black from ~/.test(f.message) && /title card on black/.test(f.hint);

  const cap = await build("cap_dark", [vid({ in: 0, duration: 6 }, dark), { op: "add_captions", preset: "tiktok", at: 0, words: Array.from({ length: 10 }, (_, i) => ({ text: "HELLO", start: i * 0.5, end: i * 0.5 + 0.5 })) }]);
  const cb = await scan(cap.d), cb2 = await scan(cap.d);
  check("black footage under big captions is reported whole, with the footage wording and the captions id",
    same(cb.found.map((f: any) => [f.t, f.end]), [[0, 6]], await renderOnly(cap.d)) && under(cb.found[0]) && same(cb.found[0].text_ids, [cap.ids[1]]), cb.found);
  check("footage under captions comes from the memo and the read: no sample is drawn, and a second review decodes nothing",
    cb.stats.memo + cb.stats.read === 30 && cb.stats.rendered === 0 && cb2.stats.frames === 0 && cb2.stats.memo === 30 && cb2.stats.rendered === 0, { first: cb.stats, again: cb2.stats });

  const card = await build("title_card", [{ op: "add_clip", track: "main", color: "#000000", duration: 4 }, txt({ duration: 4 })]);
  const cd = await scan(card.d);
  check("a title card of text on black is reported, with the footage wording and the text id",
    same(cd.found.map((f: any) => [f.t, f.end]), [[0, 4]]) && under(cd.found[0]) && same(cd.found[0].text_ids, [card.ids[1]]), cd.found);

  const past = await build("text_past", [vid({ duration: 2 }), txt({ duration: 4 })]);
  const ps = await scan(past.d);
  check("text running past the end of the footage: the stretch after the footage is reported as black, with the text id",
    ps.found.length === 1 && ps.found[0].t >= 1.9 && ps.found[0].end === 4 && under(ps.found[0]) && same(ps.found[0].text_ids, [past.ids[1]]), ps.found);

  const boxed = await build("dark_box", [vid({ duration: 3 }), txt({ duration: 3, text: "x", font_size: 40, color: "white", background: { color: "#000000", padding: 2000, radius: 0 } })]);
  const bx = await scan(boxed.d);
  check("a dark text box that fills the frame over bright footage is not black", !bx.found.length, bx.found);

  const lay = await build("layout", [vid({ duration: 2 }), { op: "add_clip", track: "main", text: "T", duration: 1 }, vid({ in: 0, duration: 5 }, edge)]);
  const ly = await scan(lay.d);
  check("a text clip on a magnetic track keeps the layout: the later clip's dark stretch is found at its real time, and the text's own slot is black",
    same(ly.found.map((f: any) => [f.t, f.end]), [[2, 3], [5, 8]], await renderOnly(lay.d)) && under(ly.found[0]) && same(ly.found[0].text_ids, [lay.ids[1]]) && !ly.found[1].text_ids, ly.found);

  const nest = await build("nested", [vid({ in: 0, duration: 4 }, dark), txt({ duration: 3 })]);
  await applyLatest(nest.d, [{ op: "make_compound", ids: nest.ids }]);
  const ns = await scan(nest.d);
  check("a compound holding text over black footage reports black, with the nested text id",
    same(ns.found.map((f: any) => [f.t, f.end]), [[0, 4]], await renderOnly(nest.d)) && under(ns.found[0]) && same(ns.found[0].text_ids, [nest.ids[1]]), ns.found);

  const tx = await build("after_text", [vid({ duration: 3 }), { op: "add_clip", track: "main", text: "T", duration: 1 }, vid({ duration: 3, transition: "crossfade" })]);
  const tr = await scan(tx.d);
  check("a clip after a text clip on its track shows alone through its transition: only the 3 samples before it starts (nothing below the text) are drawn, the rest come from the memo and the read, and the findings are the renderer's with the text left out",
    tr.stats.rendered === 3 && tr.black.length === 1 && same(tr.black, await renderOnly(tx.d)), { black: tr.black, stats: tr.stats });

  const plainTl = await build("no_text", [vid({ duration: 3 }), gap(2), vid({ duration: 3 })]);
  const pt = (await scan(plainTl.d)).found;
  check("guard: without text the finding keeps its wording and has no text_ids", pt.length === 1 && /^the picture is black from ~3\.0s to ~5\.0s$/.test(pt[0].message) && !("text_ids" in pt[0]), pt);
}

console.log("templates: the text of every template stays inside the safe area at every preset size");
{
  const { TEMPLATES } = await import("../src/presets.ts");
  const { PRESETS } = await import("../src/model.ts");
  ff("-f", "lavfi", "-i", "gradients=size=800x800:n=4", "-frames:v", "1", join(m, "p.png"));
  ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=12", "-ac", "2", join(m, "beat.wav"));
  const png = join(m, "p.png"), media = [png, png, png];
  const args: Record<string, object> = {
    slideshow: { media, title: "Our summer trip" },
    promo: { media, hook: "Meet the new Model X", points: ["Fast", "Simple"], cta: "Buy now", brand_color: "#FFD60A" },
    beat_montage: { media, music: join(m, "beat.wav"), title: "BEST OF THE SUMMER" },
    quote: { text: "Stay hungry, stay foolish", author: "Steve" },
    listicle: { title: "Top picks", items: [{ text: "First pick", media: png }, { text: "Noise-cancelling wireless earbuds with a charging case", media: png }] },
  };
  check("every template has arguments here", JSON.stringify(Object.keys(args).sort()) === JSON.stringify(Object.keys(TEMPLATES).sort()), Object.keys(TEMPLATES));
  for (const name of Object.keys(TEMPLATES)) {
    const bad: Record<string, string> = {};
    for (const [preset, [w, h]] of Object.entries(PRESETS)) {
      const d = join(tmp, `tpl-${name}-${preset}`);
      api.create(d, { width: w, height: h });
      await applyLatest(d, [{ op: "apply_template", name, ...args[name] }]);
      const unsafe = ((await api.review(d, { black: false })) as any).findings.filter((f: any) => f.type === "text_unsafe");
      if (unsafe.length) bad[preset] = unsafe.map((f: any) => f.message).join("; ");
    }
    check(`${name}: no text_unsafe at any preset size`, !Object.keys(bad).length, bad);
  }
  for (const name of ["promo", "quote"]) {
    const d = join(tmp, `tpl-${name}-portrait`), text = (await api.info(d, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "text");
    check(`${name}: portrait text has an explicit button-safe width`, parseFloat(text.max_width) < 75, text.max_width);
  }
  const { CAPTION_PRESETS } = await import("../src/presets.ts"), d = join(tmp, "captions-default-9x16");
  const words = "Welcome back everybody, today we cut a short video together".split(" ").map((text, i) => ({ text, start: i * 0.4, end: (i + 1) * 0.4 }));
  words.push({ text: "responsibilities", start: 4.8, end: 5.4 }); // its own last page, wider than the safe width: that page may be flagged
  api.create(d, { preset: "reels" });
  await applyLatest(d, [{ op: "add_clip", track: "main", type: "color", color: "#334455", duration: 6 },
    ...[...Object.keys(CAPTION_PRESETS), undefined].map((preset, i) => ({ op: "add_captions", words, track: `subs${i}`, ...(preset ? { preset } : {}) }))]);
  const all = ((await api.review(d, { black: false })) as any).findings.filter((f: any) => f.type === "text_unsafe"), unsafe = all.filter((f: any) => f.t < 4.8);
  const tiktok = (await api.info(d, "json")).timeline.tracks.find((t: any) => t.id === `subs${Object.keys(CAPTION_PRESETS).indexOf("tiktok")}`).clips[0].id;
  const longFlagged = all.some((f: any) => f.id === tiktok && f.t >= 4.8); // the word is wider than the safe width on this host's font, or the row proves nothing
  check("captions at their default placement on 9:16: no caption preset is flagged text_unsafe, a long word's page leaves the others narrowed", longFlagged && !unsafe.length, { longFlagged, unsafe: unsafe.map((f: any) => f.message) });
  const c9 = join(tmp, "centred-9x16"), short = "we go to the sea and we swim in it as the sun is up and we sit on the sand to eat";
  api.create(c9, { preset: "reels" });
  await applyLatest(c9, [{ op: "add_clip", track: "main", type: "color", color: "#334455", duration: 3 },
    { op: "add_clip", track: "text", id: "mid", text: "A long centred line of text that fills the frame", position: "center", at: 0, duration: 3 },
    { op: "add_clip", track: "text2", id: "wide", text: short, font_size: 60, shadow: { blur: 40, y: 0 }, max_width: "95%", at: 0, duration: 3 }]);
  const flagged = async () => ((await api.review(c9, { black: false })) as any).findings.filter((f: any) => f.type === "text_unsafe");
  const first = await flagged(), px = Number(/(\d+)px/.exec(first.find((f: any) => f.id === "wide")?.hint ?? "")?.[1]);
  check("a full-line text at position center on 9:16 is narrowed like the default: no text_unsafe", !first.some((f: any) => f.id === "mid"), first);
  await applyLatest(c9, [{ op: "update_clip", id: "wide", set: { max_width: px } }]);
  const after = (await flagged()).filter((f: any) => f.id === "wide");
  check(`a centred box that is only too wide: the max_width its hint gives (${px}) clears the finding`, px > 0 && !after.length, after);
}

console.log("templates: placement is kept where it was safe, a preset's own placement is kept, margin takes x and y");
{
  const { Project } = await import("../src/project.ts");
  const { Renderer } = await import("../src/render.ts");
  const { resolve } = await import("../src/model.ts");
  const MP = join(tmp, "margin-xy");
  api.create(MP, { preset: "reels" });
  await applyLatest(MP, [{ op: "add_clip", track: "text", text: "Label", at: 0, duration: 2, font_size: 60, position: "bottom_left", margin: "5% 20%" }]);
  const pj = new Project(MP), R = new Renderer(pj.absolutized(resolve(pj.load())), pj.root, 1);
  const b = await R.layoutBox(R.layers.find((l) => l.type === "text")!, 1);
  R.close();
  check("a margin 'x y' sets the left distance and the bottom distance apart (5% and 20% of 1080 px)", !!b && Math.abs(b[0] - 54) < 2 && Math.abs(1920 - (b[1] + b[3]) - 216) < 2, b);
  const marginIn = async (margin: unknown) => code(() => applyLatest(MP, [{ op: "add_clip", track: "text", text: "M", at: 3, duration: 1, position: "top", margin }]));
  const refused = [await marginIn("5% 20% 30%"), await marginIn("5% x"), await marginIn("abc"), await marginIn("")];
  check("a margin with three parts, a part that is not a length, or no value is refused at validation", refused.every((c) => c === "validation_failed"), refused);
  const accepted = [await marginIn("5% 12%"), await marginIn("40px 12%"), await marginIn("8%"), await marginIn(40)];
  check("one length or 'x y' (number, px or %) is accepted", accepted.every((c) => c === "ok"), accepted);
  const titleOf = async (preset: string, extra: object = {}) => {
    const d = join(tmp, `ttl-${preset}-${Object.keys(extra).length}`);
    api.create(d, { preset });
    await applyLatest(d, [{ op: "apply_template", name: "slideshow", media: [join(m, "p.png")], title: "Hi", ...extra }]);
    return ((await api.info(d, "json")).timeline as any).tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "text");
  };
  const land = await titleOf("youtube"), vert = await titleOf("reels"), own = await titleOf("youtube", { title_preset: "lower_third" }), ownV = await titleOf("reels", { title_preset: "lower_third" });
  check("slideshow title: centred where the canvas has no UI zones, at the top where it has", land.position === undefined && vert.position === "top", [land.position, vert.position]);
  check("slideshow title_preset keeps its own position (bottom-left) at both sizes, with a margin inside the safe area", own.position === "bottom_left" && ownV.position === "bottom_left" && /^[\d.]+% [\d.]+%$/.test(ownV.margin), [own, ownV]);
}

console.log("a transition on a free track plays from the clip it starts over, whatever the list order");
{
  const { Project } = await import("../src/project.ts");
  const { Renderer } = await import("../src/render.ts");
  const { resolve } = await import("../src/model.ts");
  const P = join(tmp, "pair-by-time");
  api.create(P, { preset: "square" });
  // red is drawn below blue (it is first in the list) but starts after it ends: the dip_black into green at 2 s plays from blue, the clip it starts over
  // red is added first at 0 s, then moved to 3 s: a start edit keeps its layer, so it stays first in the list
  await applyLatest(P, [{ op: "add_clip", track: "overlay", type: "color", color: "red", id: "red", at: 0, duration: 2 },
    { op: "add_clip", track: "overlay", type: "color", color: "blue", id: "blue", at: 0, duration: 2.5 },
    { op: "add_clip", track: "overlay", type: "color", color: "#00ff00", id: "grn", at: 2, duration: 1, transition: { type: "dip_black", duration: 0.5, ease: "linear" } },
    { op: "update_clip", id: "red", set: { start: 3 } }]);
  const pj = new Project(P), tl = pj.absolutized(resolve(pj.load()));
  const order = tl.tracks.find((t: any) => t.id === "overlay")!.clips.map((c: any) => c.id).join();
  const R = new Renderer(tl, pj.root, 0.1);
  const g = R.layers.find((L) => L.c.id === "grn")!;
  const px = async (t: number) => { const c = await R.frame(t); const d = c.getContext("2d").getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data; return [d[0], d[1], d[2]]; };
  const mid = await px(2.125); // a quarter in: blue dipping to black
  R.close();
  check("the list puts red first, green after blue", order === "red,blue,grn", order);
  check("  green's transition plays from blue (by time), not from red before it in the list", g.prev?.c.id === "blue", g.prev?.c.id);
  check("  and the frame a quarter into it is blue dipping to black", mid[2] > 40 && mid[2] < 200 && mid[0] < 20 && mid[1] < 20, mid);
  // a clip drawn above the incoming one is not where it fades from: the fade-in would be hidden under it, so it has no partner (and validate says so)
  const Q = join(tmp, "pair-below");
  api.create(Q, { preset: "square" });
  await applyLatest(Q, [{ op: "add_clip", track: "overlay", type: "color", color: "red", id: "inc", at: 0, duration: 2, transition: { type: "crossfade", duration: 0.5 } },
    { op: "add_clip", track: "overlay", type: "color", color: "blue", id: "top", at: 3, duration: 1 }, { op: "update_clip", id: "inc", set: { start: 3.5 } }], { allowInvalid: true });
  const pq = new Project(Q), tq = pq.absolutized(resolve(pq.load())), RQ = new Renderer(tq, pq.root, 0.1);
  const inc = RQ.layers.find((L) => L.c.id === "inc")!;
  RQ.close();
  check("  an incoming clip below the clip playing where it starts has no partner (the renderer would fade it in under that clip)", inc.prev === null, inc.prev?.c.id);
  check("  and validate warns that the transition plays from no clip", (await api.validate(Q)).issues.some((i: any) => i.level === "warning" && /<inc>\.transition$/.test(i.path)), (await api.validate(Q)).issues);
}

if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log(failures() ? `\n${failures()} check(s) failed` : "\nall review checks passed");
process.exit(failures() ? 1 : 0);
