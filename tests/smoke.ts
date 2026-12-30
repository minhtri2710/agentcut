// End-to-end smoke test: generates synthetic media, exercises every op + template + export format through the CLI.
// Run: bun tests/smoke.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { check, cliEnv, failures, ff, makeTmp, removeTmp, runCli, sleep, SRC_CLI } from "./harness.ts";

const CLI = process.env.AGENTCUT_BIN ? [process.env.AGENTCUT_BIN] : SRC_CLI;
const t0 = performance.now();

function cli(args: (string | number)[], o: { ok?: boolean; cwd?: string; env?: Record<string, string>; anon?: boolean } = {}): any {
  const r = runCli(args, { cmd: CLI, cwd: o.cwd, author: o.anon ? undefined : "smoke", env: { AGENTCUT_DEBUG: "1", ...o.env } }), out = r.json;
  if (out === undefined) throw new Error(`non-JSON output for ${args.join(" ")}: ${r.stdout.slice(0, 300)} ${r.stderr.slice(-800)}`);
  if ((o.ok ?? true) && !out.ok) throw new Error(`${args.join(" ")} failed: ${JSON.stringify(out).slice(0, 900)}`);
  return out;
}
// most rows are about edits, not concurrency: a write reads the project's revision (info, in the same folder) and passes it. The rows about revisions pass theirs by hand.
const cliLatest = (args: (string | number)[], o: Parameters<typeof cli>[1] = {}) => cli([...args, "--revision", cli(["info"], { cwd: o.cwd }).revision], o);

const tmp = makeTmp("smoke");
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated feedback store (inherited by every CLI call)
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
const m = join(tmp, "media");
mkdirSync(m);
console.log("media ->", tmp);
ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-shortest", "-pix_fmt", "yuv420p", join(m, "a.mp4"));
ff("-f", "lavfi", "-i", "color=c=0x00ff00:size=640x360:rate=30:duration=3", "-vf", "drawbox=x=200:y=100:w=240:h=160:color=red:t=fill", "-pix_fmt", "yuv420p", join(m, "green.mp4"));
ff("-f", "lavfi", "-i", "gradients=size=800x800:n=4", "-frames:v", "1", join(m, "p.png"));
ff("-f", "lavfi", "-i", "mandelbrot=size=900x600", "-frames:v", "1", join(m, "q.jpg"));
ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=12", "-ac", "2", join(m, "beat.wav"));
ff("-f", "lavfi", "-i", "aevalsrc='sin(2*PI*60*t)*exp(-25*mod(t,0.5))':s=44100:d=40", "-ac", "2", join(m, "beat-long.wav")); // 79 beats: `beats` without --full cuts it at 64
ff("-f", "lavfi", "-i", "sine=f=300:d=1.5", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=1.2", "-f", "lavfi", "-i", "sine=f=300:d=1.5",
  "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1", join(m, "talk.wav"));
ff("-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=4.2", "-i", join(m, "talk.wav"), "-shortest", "-pix_fmt", "yuv420p", join(m, "talk.mp4"));
writeFileSync(join(m, "subs.srt"), "1\n00:00:00,200 --> 00:00:01,500\nXin chào thế giới\n\n2\n00:00:01,600 --> 00:00:03,000\nĐây là phụ đề\n");
writeFileSync(join(m, "spin.json"), JSON.stringify({
  v: "5.7.4", fr: 30, ip: 0, op: 60, w: 200, h: 200, layers: [{
    ty: 4, ip: 0, op: 60, st: 0, ks: { o: { a: 0, k: 100 }, r: { a: 1, k: [{ t: 0, s: [0], i: { x: [0.5], y: [0.5] }, o: { x: [0.5], y: [0.5] } }, { t: 60, s: [360] }] }, p: { a: 0, k: [100, 100] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] } },
    shapes: [{ ty: "rc", p: { a: 0, k: [0, 0] }, s: { a: 0, k: [110, 110] }, r: { a: 0, k: 18 } }, { ty: "fl", c: { a: 0, k: [1, 0.2, 0.45, 1] }, o: { a: 0, k: 100 } }],
  }],
}));

const P = join(tmp, "proj");
console.log("project + analysis");
cli(["init", P, "--preset", "square"]);
const b = cli(["beats", join(m, "beat.wav")]);
check("beat tempo ≈ 120", Math.abs(b.tempo_bpm - 120) < 2, b.tempo_bpm);
check("probe lottie", cli(["probe", join(m, "spin.json")]).kind === "lottie");
check("scenes", Array.isArray(cli(["scenes", join(m, "a.mp4")]).shots));

console.log("edit ops");
const ops = [
  { op: "add_clip", track: "main", src: join(m, "a.mp4"), in: 0.5, duration: 2.5, color: { look: "cinematic" } },
  { op: "add_clip", track: "main", src: join(m, "p.png"), duration: 2, transition: "dip_black", motion: "pan_right" },
  { op: "add_clip", track: "main", type: "color", gradient: { colors: ["#ff0080", "#00e0ff"], angle: 45 }, duration: 2, transition: "wipe_up" },
  { op: "add_clip", track: "main", src: join(m, "talk.mp4"), transition: { type: "zoom_blur", duration: 0.4 }, fit: "blur" },
  { op: "add_clip", track: "main", src: join(m, "a.mp4"), in: 2, duration: 2, reverse: true, transition: "glitch" },
  { op: "add_clip", track: "main", src: join(m, "q.jpg"), duration: 2, transition: "spin", effects: [{ type: "vhs", intensity: 0.8 }] },
  { op: "add_clip", track: "overlay", src: join(m, "green.mp4"), at: 1, duration: 2, size: ["40%", "40%"], fit: "contain", filters: [{ type: "chromakey", color: "#00ff00", similarity: 0.2 }], position: "bottom_left" },
  { op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: ["80%", 12], fill: "#FFD60A", radius: 6, at: 0, until_end: true, y: "92%", keyframes: { scale_x: [[0, 0], [8, 1]] } },
  { op: "add_clip", track: "overlay", type: "shape", shape: "star", size: [200, 200], gradient: { colors: ["#fff", "#f0f"] }, blend: "screen", at: 2, duration: 2, x: "70%", y: "30%", keyframes: { rotation: [[0, 0], [2, 180, "ease_in_out"]] } },
  { op: "add_clip", track: "overlay", src: join(m, "a.mp4"), at: 3, duration: 3, size: [300, 300], mask: { shape: "circle", feather: 8 }, border: { color: "white", width: 6 }, position: "top_right", enter: "pop" },
  { op: "add_clip", track: "overlay", src: join(m, "spin.json"), at: 5, duration: 2, size: [240, 240], position: "bottom_right" },
  { op: "add_clip", track: "text", text: "Typewriter thử nghiệm", at: 0, duration: 3, enter: "typewriter", align: "left", position: "top_left", font_size: 60, letter_spacing: 2 },
  { op: "add_clip", track: "text", text: "words reveal 🔥", at: 3, duration: 2, preset: "neon", enter: "words", exit: "wipe_right" },
  { op: "add_clip", track: "text", text: "SALE", at: 6, duration: 2, preset: "sticker" },
  { op: "add_captions", srt: join(m, "subs.srt"), at: 5, preset: "bold_pop" },
  { op: "add_clip", track: "music", src: join(m, "beat.wav"), volume: 0.6, fade_in: 0.5, until_end: true, keyframes: { volume: [[0, 0.5], [4, 1]] } },
  { op: "add_effect", type: "letterbox", ratio: 1.6, start: 0, duration: 2 },
];
const r = cliLatest(["apply", "--ops", JSON.stringify(ops)], { cwd: P });
const ids = new Set(r.results.map((x: any) => x.id));
check("batch created clips", ["vid1", "img1", "col1", "vid2", "vid3", "img2", "shp1", "cap1", "lot1"].every((i) => ids.has(i)), [...ids]);
const bad = cliLatest(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "text", text: "x", enter: "fade_inn" }])], { ok: false, cwd: P });
check("invalid batch rejected with hint", bad.error.code === "validation_failed" && /fade/.test(bad.error.hint), bad.error);
check("typo op suggests fix", /update_clip/.test(cliLatest(["op", "updat_clip", "id=vid1"], { ok: false, cwd: P }).error.hint));
const C = { cwd: P };
cliLatest(["set", "img1", "motion=ken_burns", "fit=contain"], C);
const sp = cliLatest(["op", "split_clip", "id=vid1", "at=1.2"], C).results[0];
cliLatest(["op", "trim_clip", `id=${sp.right}`, "trim_start=0.2"], C);
cliLatest(["op", "freeze_frame", "id=vid1", "at=0.6", "duration=0.8"], C);
cliLatest(["op", "remove_silence", "id=vid2", "min_silence=0.5"], C);
cliLatest(["op", "set_keyframes", "id=vid3", "prop=speed", 'keyframes=[[0,1],[1,0.3],[2,2]]'], C);
cliLatest(["op", "snap_to_beats", "track=main", `beats=${join(m, "beat.wav")}`, "every=2"], C);
{ // beats analysed first and passed in: the object `beats --full` prints is accepted as it is, and a cut list retimes only the first clips
  const file = join(tmp, "beats-full.json");
  const writeBeats = (name: string, content: unknown) => { const f = join(tmp, name); writeFileSync(f, typeof content === "string" ? content : JSON.stringify(content)); return f; };
  writeFileSync(file, JSON.stringify(cli(["beats", join(m, "beat.wav"), "--full"])));
  const snap = (beats: string) => cli(["op", "snap_to_beats", "track=main", `beats=${beats}`, "every=2", "--dry-run"], C).results[0];
  const fromFile = snap(file), fromAudio = snap(join(m, "beat.wav"));
  check("snap_to_beats takes the file `beats --full` printed and retimes what the audio path does", fromFile.retimed.length > 0 && JSON.stringify(fromFile.retimed) === JSON.stringify(fromAudio.retimed), { fromFile, fromAudio });
  const cut = cli(["op", "snap_to_beats", "track=main", "beats=[0,1,2]", "--dry-run"], C);
  check("snap_to_beats with a 3-beat list retimes 2 clips, with no error", cut.results[0].retimed.length === 2 && cut.errors === 0 && cut.warnings === 0, cut);
  // a beats .json that cannot be used is a named error with a hint, and nothing is saved
  const dir = join(tmp, "beats-dir.json"); mkdirSync(dir);
  const bad: [string, string, string][] = [
    ["a failed result saved in its place", writeBeats("beats-failed.json", { ok: false, error: { code: "bad_media", message: "x" } }), "bad_beats"],
    ["not JSON", writeBeats("beats-text.json", "not json {"), "bad_beats"],
    ["a directory", dir, "bad_beats"],
    ["beats that is not a list", writeBeats("beats-str.json", { beats: "abc" }), "bad_beats"],
    ["a non-number among the beats", writeBeats("beats-mixed.json", { beats: [0, "x", 2] }), "bad_beats"],
    ["a file that does not exist", join(tmp, "beats-missing.json"), "not_found"]];
  const rev0 = cli(["info"], C).revision;
  for (const [what, path, want] of bad) {
    const r = cli(["op", "snap_to_beats", "track=main", `beats=${path}`, "--revision", rev0], { ...C, ok: false });
    check(`snap_to_beats with a beats .json that is ${what}: ${want}, with a hint, and nothing saved`, r.ok === false && r.error.code === want && !!r.error.hint && cli(["info"], C).revision === rev0, r);
  }
  // a saved result that was cut (count above its list) is refused whatever its flag is called; one with no count is taken as it is
  const cutFile = writeBeats("beats-cut.json", cli(["beats", join(m, "beat-long.wav")]));
  const cutMcp = writeBeats("beats-cut-mcp.json", { ok: true, count: 5, beats: [0, 1, 2], truncated: true });
  const refused = (beats: string, ...more: string[]) => { const was = cli(["info"], C).revision; const r = cli(["op", "snap_to_beats", "track=main", `beats=${beats}`, ...more, "--revision", was], { ...C, ok: false }); return { r, kept: cli(["info"], C).revision === was }; };
  for (const [what, path] of [["the cut `beats F` printed", cutFile], ["a cut MCP result", cutMcp]]) {
    const { r, kept } = refused(path);
    check(`snap_to_beats with ${what}: bad_beats naming --full, and nothing saved`, r.ok === false && r.error.code === "bad_beats" && /--full/.test(r.error.hint) && /remove count/.test(r.error.hint) && /\d+ of \d+/.test(r.error.message) && kept, r);
  }
  check("snap_to_beats takes a hand-written file with no count", cli(["op", "snap_to_beats", "track=main", `beats=${writeBeats("beats-bare.json", { beats: [0, 1, 2] })}`, "--dry-run"], C).results[0].retimed.length === 2);
  // an inline list holds the same numbers a file does; the hint is for a list typed in the call
  for (const [what, list] of [["a non-number", '[0,"x",2]'], ["numbers in strings", '["0","2"]']]) {
    const { r, kept } = refused(list);
    check(`snap_to_beats with an inline list of ${what}: bad_beats, with a hint for a typed list, and nothing saved`, r.ok === false && r.error.code === "bad_beats" && /seconds/.test(r.error.hint) && !/--full/.test(r.error.hint) && kept, r);
  }
  // every and offset count beats: only a whole number is taken, text included
  for (const [what, arg] of [["a word", "every=abc"], ["a number as text", 'every="2"'], ["0", "every=0"], ["a fraction", "every=1.5"], ["a negative offset", "offset=-1"]]) {
    const { r, kept } = refused("[0,1,2,3]", arg);
    check(`snap_to_beats with ${what} for ${arg.split("=")[0]}: bad_value naming the value, with a hint, and nothing saved`, r.ok === false && r.error.code === "bad_value" && r.error.message.includes(arg.split("=")[1]) && new RegExp(`^pass a whole number, e\\.g\\. ${arg.split("=")[0]}=\\d$`).test(r.error.hint) && kept, r);
  }
}
{ // the help names every flag the guide tells an agent to use on beats
  const help = spawnSync(CLI[0], [...CLI.slice(1), "--help"], { encoding: "utf8" });
  check("--help lists --full on the beats line", help.status === 0 && /beats F[^·\n]*--full/.test(help.stdout), help.stdout.slice(0, 200));
}
cliLatest(["op", "move_clip", "id=col1", "index=0"], C);
cliLatest(["op", "duplicate_clip", "id=txt1", "at=end-3"], C);
cliLatest(["op", "add_effect", "id=img2", "type=rgb_split", "amount=10"], C);
cliLatest(["op", "add_marker", "t=1.5", "label=check"], C);
const vo = cliLatest(["op", "add_voiceover", "text=Xin chào, đây là AgentCut", "voice=Linh", "captions=tiktok", "at=0.5"], { ok: false, cwd: P });
// only a missing voice or engine (the host lacks 'Linh' / a TTS binary) skips; any other error is a failure
if (vo.ok) console.log("  ✓ voiceover (Linh)");
else if (["bad_voice", "missing_dependency"].includes(vo.error.code)) console.log(`SKIPPED: voiceover (${vo.error.code}): ${vo.error.message}`);
else check("voiceover fails only with a missing voice or engine", false, vo.error);
const info = cli(["info"], C);
console.log(info.summary.split("\n").map((l: string) => "    " + l).join("\n"));
check("timeline valid", info.errors === 0, info.issues);
const d0 = info.duration;
cliLatest(["rm", "col1"], C); cliLatest(["undo"], C);
check("undo restores", cli(["info"], C).duration === d0);
cliLatest(["redo"], C); cliLatest(["undo"], C);

console.log("history why");
{
  const W = join(tmp, "why"), WC = { cwd: W };
  cli(["init", W, "--preset", "reels"]);
  const a = cliLatest(["op", "add_marker", "t=1", "--author", "zed", "--why", "mark the drop"], WC);
  const top = () => cli(["history"], WC).undo.at(-1);
  check("apply --why is recorded and history lists it", a.ok === true && top().why === "mark the drop", top());
  const u = cliLatest(["undo", "--author", "dave"], WC), r = cliLatest(["redo", "--author", "dave"], WC);
  check("undo and redo report it", u.undone[0].why === "mark the drop" && r.redone[0].why === "mark the drop", [u.undone, r.redone]);
  const n = cli(["history"], WC).undo.length, bad = cliLatest(["op", "add_marker", "t=2", "--author", "zed", "--why", "   "], { ...WC, ok: false });
  check("a blank --why is bad_value and saves nothing", bad.error?.code === "bad_value" && cli(["history"], WC).undo.length === n, bad);
  const nv = cli(["op", "add_marker", "t=2", "--author", "zed", "--why"], { ...WC, ok: false });
  check("--why with no value is usage", nv.error?.code === "usage", nv);
}

console.log("history authors");
{
  const H = join(tmp, "authors"), HC = { cwd: H };
  cli(["init", H, "--preset", "reels"]);
  const top = () => { const h = cli(["history"], HC).undo; return h[h.length - 1] ?? {}; };
  const mark = (t: number, o: { env?: Record<string, string>; flag?: readonly string[] } = {}) => cliLatest([...(o.flag ?? []), "op", "add_marker", `t=${t}`, `label=a${t}`], { ...HC, ok: false, env: o.env });
  mark(1, { flag: ["--author", "alice"] });
  check("--author names the entry's author", top().author === "alice" && top().label === "add_marker", top());
  mark(2, { env: { AGENTCUT_AUTHOR: "bob" } });
  check("$AGENTCUT_AUTHOR names it when there is no flag", top().author === "bob", top());
  mark(3, { flag: ["--author", "carol"], env: { AGENTCUT_AUTHOR: "bob" } });
  check("the flag beats the variable", top().author === "carol", top());
  {
    // no name at all: every history-writing form (a dry run too) fails with missing_author and leaves project.json and the history byte-identical
    const R = join(tmp, "author-required"), RC = { cwd: R, ok: false, anon: true };
    cli(["init", R, "--preset", "reels"]);
    cliLatest(["op", "add_clip", "track=text", "id=t1", "text=x", "at=0", "duration=1"], { cwd: R });
    cliLatest(["op", "add_marker", "t=2"], { cwd: R });
    cliLatest(["undo"], { cwd: R }); // an entry on each stack, so undo and redo have something to move
    const hist = join(R, ".agentcut", "history"), snap = () => [readFileSync(join(R, "project.json"), "utf8"), ...(readdirSync(hist, { recursive: true }) as string[]).sort().map((f) => (statSync(join(hist, f)).isFile() ? `${f}:${readFileSync(join(hist, f), "utf8")}` : f))].join("\0");
    const before = snap();
    const forms: [string, string[]][] = [["apply", ["apply", "--ops", JSON.stringify([{ op: "add_marker", t: 1 }])]], ["op", ["op", "add_marker", "t=1"]], ["op --dry-run", ["op", "add_marker", "t=1", "--dry-run"]],
      ["add", ["add", "track=text", "text=y", "at=0", "duration=1"]], ["set", ["set", "t1", "text=y"]], ["rm", ["rm", "t1"]], ["undo", ["undo"]], ["redo", ["redo"]], ["prepare", ["prepare"]],
      ["beats --markers (a missing file: the name is checked before the analysis)", ["beats", join(tmp, "no-such-file.wav"), "--markers"]]];
    for (const [what, args] of forms) {
      const r = cli(args, RC);
      check(`${what} with no author is missing_author, the hint names --author and $AGENTCUT_AUTHOR, nothing changes`, r.ok === false && r.error.code === "missing_author" && r.error.hint.includes("--author") && r.error.hint.includes("AGENTCUT_AUTHOR") && snap() === before, r);
    }
  }
  {
    // --only: the clips this batch may change
    const O = join(tmp, "only"), OC = { cwd: O }, no = { cwd: O, ok: false };
    cli(["init", O, "--preset", "reels"]);
    for (const id of ["a", "b"]) cliLatest(["op", "add_clip", "track=text", "id=" + id, "text=x", "at=0", "duration=1"], OC);
    const set = JSON.stringify([{ op: "update_clip", id: "a", set: { text: "y" } }]), before = cli(["info"], OC).revision;
    const refusedApply = cliLatest(["apply", "--ops", set, "--only", "b"], no), refusedOp = cliLatest(["op", "update_clip", "id=a", "text=y", "--only="], no);
    const elsewhere = cliLatest(["rm", "a", "--only", "a"], no);
    check("apply and op --only refuse a change to a clip not listed (an empty list: any clip); commands that do not read it refuse the flag; nothing is saved",
      refusedApply.error?.code === "out_of_scope" && refusedOp.error?.code === "out_of_scope" && elsewhere.error?.code === "usage" && cli(["info"], OC).revision === before, [refusedApply, refusedOp, elsewhere]);
    const ok = cliLatest(["apply", "--ops", set, "--only", "b,a"], no);
    check("  a listed clip applies", ok.ok === true && ok.revision === before + 1, ok);
  }
  const n0 = cli(["history"], HC).undo.length;
  for (const [what, o] of [["--author you", { flag: ["--author", "you"] }], ["$AGENTCUT_AUTHOR=Unknown", { env: { AGENTCUT_AUTHOR: "Unknown" } }], ["a markup name", { flag: ["--author", "<b>"] }], ["an empty variable", { env: { AGENTCUT_AUTHOR: "" } }]] as const) {
    const r = mark(5, o);
    check(`${what} is bad_author and saves nothing`, r.ok === false && r.error.code === "bad_author" && cli(["history"], HC).undo.length === n0, r);
  }
  const bm = cli(["beats", join(tmp, "no-such-file.wav"), "--markers", "--author", "you"], { ...HC, ok: false });
  check("beats --markers with a refused author fails on the author, before the analysis", bm.ok === false && bm.error.code === "bad_author", bm);
  // a value flag with no value of its own never takes the next flag (or nothing) as its value
  const rev = () => cli(["info"], HC).revision, rev0 = rev(), n1 = cli(["history"], HC).undo.length;
  const noValue: [string, string[], string][] = [["followed by another flag", ["op", "add_marker", "t=7", "label=a7", "--author", "--dry-run"], "--author"], ["at the end of the arguments", ["op", "add_marker", "t=7", "--author"], "--author"],
    ["-o at the end", ["frame", "1", "-o"], "-o"], ["-p followed by a flag", ["info", "-p", "--text"], "-p"]];
  for (const [what, args, named] of noValue) {
    const r = cli(args, { ...HC, ok: false });
    check(`a value flag ${what} is a usage error naming it, nothing saved`, r.ok === false && r.error.code === "usage" && r.error.message.includes(named) && /needs? a value/.test(r.error.message) && rev() === rev0 && cli(["history"], HC).undo.length === n1, r);
  }
  const asPath = cli(["apply", JSON.stringify([{ op: "add_marker", t: 7 }]), "--author", "zed", "--revision", rev0], { ...HC, ok: false }), noFile = cli(["apply", "[v2] ops.json", "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  check("apply given JSON where its file path goes is a usage error pointing to --ops, nothing saved; a missing file, also one named like [v2] ops.json, is still not_found",
    asPath.error?.code === "usage" && /--ops/.test(asPath.error.hint) && noFile.error?.code === "not_found" && rev() === rev0, [asPath, noFile]);
  const afterBool = cli(["apply", "--dry-run", JSON.stringify([{ op: "add_marker", t: 7 }]), "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const afterJson = cli(["apply", "--json", JSON.stringify([{ op: "add_marker", t: 7 }]), "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const jsonObj = cli(["apply", "--json", JSON.stringify({ ops: [{ op: "add_marker", t: 7 }] }), "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const jsonPath = cli(["apply", "--json", "[v2] ops.json", "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const badObj = cli(["op", "add_marker", "--json", '{"t": 1,', "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  check("a switch takes no value: JSON ops after --dry-run or --json stay in the path's place, and --json takes a JSON object only after op; all usage pointing to --ops, nothing saved; a file named like [v2] ops.json after --json is still that file (not_found); a broken object after op --json is bad_json",
    [afterBool, afterJson, jsonObj].every((r) => r.error?.code === "usage" && /--ops/.test(r.error.hint)) && /only after op/.test(jsonObj.error?.message) && jsonPath.error?.code === "not_found" && badObj.error?.code === "bad_json" && rev() === rev0,
    [afterBool, afterJson, jsonObj, jsonPath, badObj]);
  const otherOp = cli(["op", "add_marker", "t=7", "--json", JSON.stringify({ op: "set_settings", fps: 24 }), "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const lastCall = () => JSON.parse(readFileSync(join(tmp, "home", "feedback", "events.jsonl"), "utf8").trim().split("\n").at(-1)!);
  const logged = lastCall(), otherAdd = cli(["add", "op=set_settings", "fps=24", "--author", "zed", "--revision", rev0], { ...HC, ok: false });
  const noName = cli(["op", "--json", JSON.stringify({ op: "add_marker", t: 7 }), "--author", "zed", "--revision", rev0], { ...HC, ok: false }), unsaved = rev() === rev0;
  const sameOp = cli(["op", "add_marker", "--json", JSON.stringify({ op: "add_marker", t: 7 }), "--author", "zed", "--revision", rev0], HC);
  check("the op named on the command line is the op: an op field in --json or op=... naming another, or no NAME, is usage, nothing saved, and the call is logged under that name; an op field repeating NAME is fine",
    otherOp.error?.code === "usage" && otherAdd.error?.code === "usage" && noName.error?.code === "usage" && /needs NAME/.test(noName.error.message) && unsaved && logged.cmd === "add_marker" && logged.code === "usage" && sameOp.ok === true,
    [otherOp, otherAdd, noName, logged, sameOp]);
  const revP = rev(), at = (args: string[]) => cli([...args, "--author", "zed", "--revision", String(revP)], { ...HC, ok: false });
  const pairName = at(["op", "t=2"]), pairLog = lastCall(), jsonName = at(["op", JSON.stringify({ op: "add_marker", t: 7 })]), jsonLog = lastCall();
  const pairId = at(["set", "t=2"]), noId = [at(["set"]), at(["rm"])], noNote = cli(["feedback", "resolve"], { ...HC, ok: false });
  const noPath = [cli(["probe"], { ...HC, ok: false }), cli(["transcribe"], { ...HC, ok: false }), cli(["beats", "--markers"], { ...HC, ok: false })]; // beats: the FILE before the author and revision
  check("a NAME or ID the command needs is never guessed: missing, or a key=value field or JSON in its place, is usage (op t=2, op '{...}', set t=2, set/rm and feedback resolve with no ID, probe/transcribe/beats with no FILE), nothing saved; op t=2 and op '{...}' are logged as op with no guessed name; the feedback hint names notes, not clip ops",
    [pairName, jsonName, pairId, ...noId, noNote, ...noPath].every((r) => r.error?.code === "usage") && rev() === revP && [pairLog, jsonLog].every((l) => l.cmd === "op" && l.code === "usage" && !l.misses) && /feedback list/.test(noNote.error?.hint),
    [pairName, pairLog, jsonName, jsonLog, pairId, ...noId, noNote, ...noPath]);
  // a clip id is free text: one that starts with [ is still an ID; one holding = reaches its clip by the route the hint gives, with rm's switches in it
  const odd = cliLatest(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "text", type: "text", text: "x", duration: 1, id: "[b-roll]" }, { op: "add_clip", track: "text", type: "text", text: "y", at: 1, duration: 1, id: "a=b" },
    { op: "add_clip", track: "text", type: "text", text: "z", attach_to: "a=b", offset: 0, duration: 1, id: "a=b-tag" }, { op: "add_clip", track: "text", type: "text", text: "w", at: 2, duration: 1, id: "a=b-next" }]), "--author", "zed"], HC);
  const rmBracket = cliLatest(["rm", "[b-roll]", "--author", "zed"], HC), rmPair = cli(["rm", "a=b", "--keep-attached", "--ripple", "--author", "zed", "--revision", rev()], { ...HC, ok: false });
  const routeRaw = /--json '(.*)'/.exec(rmPair.error?.hint ?? "")?.[1] ?? "{}", routeJson = routeRaw.replace("<the clip id as a JSON string>", JSON.stringify("a=b")); // the hint's route, filled in as it says
  const revUnfilled = rev(), unfilled = cli(["op", "remove_clip", "--json", routeRaw, "--author", "zed", "--revision", revUnfilled], { ...HC, ok: false }); // run as printed, unedited
  check("  the route run unedited is bad_json and changes nothing: its placeholder is not an id any clip could hold", unfilled.error?.code === "bad_json" && rev() === revUnfilled, unfilled);
  const route = cliLatest(["op", "remove_clip", "--json", routeJson, "--author", "zed"], HC), clipsNow = JSON.parse(readFileSync(join(H, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips);
  check("rm takes a clip id that starts with [ as its ID; an id holding = is usage, and the --json route its hint names removes that clip as rm --keep-attached --ripple asked: its attached clip stays, the gap closes",
    odd.ok && rmBracket.ok && rmPair.error?.code === "usage" && route.ok && !clipsNow.some((c: any) => c.id === "a=b") && clipsNow.some((c: any) => c.id === "a=b-tag" && !c.attach_to)
    && clipsNow.find((c: any) => c.id === "a=b-next")?.start === 1, [odd, rmBracket, rmPair, route, clipsNow]);
  const rmField = cli(["rm", "ripple=true", "--author", "zed", "--revision", rev()], { ...HC, ok: false }); // a field where the ID goes: the hint's route names the placeholder, never the field
  check("  and the route's id is the marked placeholder, not the refused argument", rmField.error?.code === "usage" && rmField.error.hint.includes('"id":<the clip id as a JSON string>') && !rmField.error.hint.includes("ripple=true"), rmField);
  const bare = cli(["apply", "--author", "zed", "--revision", rev()], { ...HC, ok: false });
  check("apply with no FILE, '-' or --ops is usage, never a read of stdin", bare.error?.code === "usage" && /--ops/.test(bare.error.hint), bare);
  const opsFile = join(tmp, "one-op.json"), notList = join(tmp, "not-a-list.json"), one = JSON.stringify([{ op: "add_marker", t: 7 }]);
  writeFileSync(opsFile, one);
  writeFileSync(notList, '{"ops": 5}');
  const before = rev(), send = (args: string[]) => cli(["apply", ...args, "--author", "zed", "--revision", String(before)], { ...HC, ok: false });
  const folder = [send([H]), send([H, opsFile])];
  check("apply given a folder where its file of ops goes is a usage error saying so, the hint naming the project with -p; nothing saved",
    folder.every((r) => r.error?.code === "usage" && /folder/.test(r.error.message) && /-p DIR/.test(r.error.hint)) && rev() === before, folder);
  const extra = [send([opsFile, H]), send([H, "--ops", one]), send([opsFile, "--ops", one])];
  check("apply refuses an argument it would not read (a project folder after FILE, or anything beside --ops) instead of editing the project it found; nothing saved",
    extra.every((r) => r.error?.code === "usage" && /-p DIR/.test(r.error.hint)) && rev() === before, extra);
  const shapeless = send([notList]);
  check("apply given a file whose ops are not a list is bad_arg with a hint, nothing saved", shapeless.error?.code === "bad_arg" && !!shapeless.error.hint && rev() === before, shapeless);
  const junk = join(tmp, "junk.wav");
  writeFileSync(junk, "junk");
  const unheard = [join(tmp, "no-such-file.wav"), tmp, junk, join(m, "green.mp4")].map((f) => cli(["loudness", f], { ...HC, ok: false }));
  check("loudness of a missing file, a folder, a file that is not media or one with no sound is refused, never answered with empty measures",
    unheard.map((r) => r.error?.code).join() === "not_found,bad_media,bad_media,no_audio", unheard);
  const eq = cliLatest(["op", "add_marker", "t=8", "--author=zed"], HC);
  check("guard: --flag=value still joins its value", eq.ok === true && top().author === "zed", top());
  const neg = cli(["op", "add_marker", "t=9", "--revision", "-1"], { ...HC, ok: false });
  check("guard: a negative number is still a value (--revision -1 reaches the revision check)", neg.ok === false && neg.error.code === "bad_revision", neg);
  const u = cliLatest(["undo", "--author", "dave"], HC);
  check("undo records the edit's author and who undid it", u.undone[0].author === "zed" && u.undone[0].movedBy === "dave" && u.undone[0].label === "add_marker", u);
  const r = cliLatest(["redo"], { ...HC, env: { AGENTCUT_AUTHOR: "erin" } });
  check("redo by another author", r.redone[0].author === "zed" && r.redone[0].movedBy === "erin" && cli(["history"], HC).undo.at(-1).movedBy === "erin", r);
  check("guard: a read-only command needs no author and does not read one", cli(["info", "--author", "you"], { ...HC, anon: true }).ok === true);
}

console.log("required revision");
{
  const V = join(tmp, "revision-required"), VC = { cwd: V }, VF = { cwd: V, ok: false };
  const init = cli(["init", V, "--preset", "reels"]);
  check("init returns revision 0", init.revision === 0, init);
  const first = cli(["op", "add_clip", "track=text", "id=t1", "text=x", "at=0", "duration=1", "--revision", 0], VC); // 0: what init returned
  const second = cli(["op", "add_marker", "t=2", "--revision", first.revision], VC);
  const undone = cli(["undo", "--revision", second.revision], VC); // an entry on each stack, so undo and redo have something to move
  const rev = () => cli(["info"], VC).revision, now = rev();
  check("the revision each result returns is the one the next call needs", first.revision === 1 && second.revision === 2 && undone.revision === 3 && now === 3, { first: first.revision, second: second.revision, undone: undone.revision, now });
  const hist = join(V, ".agentcut", "history"), snap = () => [readFileSync(join(V, "project.json"), "utf8"), ...(readdirSync(hist, { recursive: true }) as string[]).sort().map((f) => (statSync(join(hist, f)).isFile() ? `${f}:${readFileSync(join(hist, f), "utf8")}` : f))].join("\0");
  const before = snap();
  const forms: [string, string[]][] = [["apply", ["apply", "--ops", JSON.stringify([{ op: "add_marker", t: 1 }])]], ["op", ["op", "add_marker", "t=1"]], ["add", ["add", "track=text", "text=y", "at=0", "duration=1"]],
    ["set", ["set", "t1", "text=y"]], ["rm", ["rm", "t1"]], ["undo", ["undo"]], ["redo", ["redo"]],
    ["beats --markers (a missing file: the revision is checked before the analysis)", ["beats", join(tmp, "no-such-file.wav"), "--markers"]]];
  for (const [what, args] of forms) {
    const r = cli(args, VF);
    check(`${what} with no revision is missing_revision, the hint names --revision and info, nothing changes`, r.ok === false && r.error.code === "missing_revision" && r.error.hint.includes("--revision") && r.error.hint.includes("info") && snap() === before, r);
  }
  for (const [what, args] of [["op --dry-run", ["op", "add_marker", "t=1", "--dry-run"]], ["apply --dry-run", ["apply", "--dry-run", "--ops", JSON.stringify([{ op: "add_marker", t: 1 }])]], ["info", ["info"]], ["history", ["history"]]] as const) {
    const b = snap(), r = cli([...args], VF);
    check(`${what} needs no revision and changes nothing`, r.ok === true && snap() === b, r);
  }
  const stale = cli(["beats", join(m, "beat.wav"), "--markers", "--revision", now - 1], VF);
  check("beats --markers honours --revision: a stale one is a conflict and nothing is saved", stale.ok === false && stale.error.code === "conflict" && snap() === before, stale);
  // the undo stack at its cap, filled with copies of its newest entry named as newer ones: the markers write deletes the real oldest entry
  const { MAX_HISTORY } = await import("../src/project.ts"), undoDir = join(hist, "undo"), top = readdirSync(undoDir).sort().at(-1)!;
  for (let i = readdirSync(undoDir).length; i < MAX_HISTORY; i++) copyFileSync(join(undoDir, top), join(undoDir, `${String(9000 + i).padStart(19, "0")}.json`));
  const fresh = cli(["beats", join(m, "beat.wav"), "--markers", "--revision", now], VC);
  check("  and the current one saves the markers at the next revision, returns that revision, and says the history cap deleted the oldest entry (history_dropped 1)",
    fresh.markers_added > 0 && rev() === now + 1 && fresh.revision === now + 1 && fresh.history_dropped === 1 && readdirSync(undoDir).length === MAX_HISTORY,
    { markers_added: fresh.markers_added, rev: rev(), revision: fresh.revision, history_dropped: fresh.history_dropped });
}

console.log("look");
check("frame jpg", existsSync(cli(["frame", "1.5", "--guides"], C).image));
{ // a project named by -p or $AGENTCUT_PROJECT that is not one fails; only a folder given as the argument (or the cwd) opens the dashboard
  const byFlag = cli(["ui", "-p", m, "--port", "0"], { ok: false }), byEnv = cli(["ui", "--port", "0"], { ok: false, env: { AGENTCUT_PROJECT: m } });
  check("ui -p / $AGENTCUT_PROJECT naming a folder that is not a project: no_project, no dashboard", byFlag.error?.code === "no_project" && byEnv.error?.code === "no_project", [byFlag, byEnv]);
}
check("contact sheet", existsSync(cli(["sheet", "--every", "1"], C).image));
{
  const cwd = join(tmp, "coverage"), sheet = (...args: (string | number)[]) => cli(["sheet", "--tile-width", 80, ...args], { cwd });
  cli(["init", cwd, "--fps", 30]);
  const shot = (id: string, duration: number) => ({ op: "add_clip", track: "main", type: "color", color: "#223344", id, duration });
  cliLatest(["apply", "--ops", JSON.stringify([
    shot("first", 15), shot("short1", 1.2), shot("between", 1.2), shot("short2", 1.2),
    { ...shot("last", 8.8), transition: { type: "crossfade", duration: 0.4 } },
    { op: "add_clip", track: "text", text: "Hello", id: "title", attach_to: "short1", match_duration: true, enter: "typewriter" },
    { op: "add_clip", track: "text", text: "Hidden", id: "off", at: 3, duration: 1, enabled: false },
    { op: "add_captions", id: "speech", words: [{ text: "Hi", start: 2, end: 3 }, { text: "Bye", start: 10, end: 11 }] },
  ])], { cwd });
  const { times, tiles, uncovered, duration } = sheet();
  const spans: [string, number, number][] = [["first", 0, 15], ["short1", 15, 16.2], ["between", 16.2, 17.4], ["short2", 17.4, 18.2], ["last", 18.6, 27]];
  check("default sheet shows every shot including both 1.2s shots missed by the grid", duration === 27 && spans.every(([id, a, b]) =>
    times.some((t: number, i: number) => t > a && t < b && tiles?.[i].clips.includes(id))), times);
  check("one chronological tile per frame, hook and crossfade midpoint included", times[0] === 0 && times.every((t: number, i: number) =>
    (!i || t > times[i - 1]) && Math.abs(t * 30 - Math.round(t * 30)) < 1e-8 && tiles?.[i].t === t)
    && tiles.some((x: any) => x.t === 18.4 && x.reason.includes("transition") && x.clips.includes("last") && x.clips.includes("short2")), tiles);
  check("title shares a shot after typewriter finishes; caption sample isn't in a pause", uncovered?.length === 0
    && tiles.some((x: any) => x.t >= 15.72 && x.t < 16.2 && x.clips.includes("title") && x.reason.includes("text"))
    && tiles.some((x: any) => x.clips.includes("speech") && ((x.t > 2.1 && x.t < 3.6) || (x.t > 10.1 && x.t < 11.3)))
    && tiles.every((x: any) => !x.clips.includes("off")), { tiles, uncovered });
  check("sheet refuses a range flag rather than silently sampling the whole edit", cli(["sheet", "--start", 2], { cwd, ok: false }).error?.code === "usage");
  const grid = sheet("--count", 12), manual = sheet("--times", "19,1,1");
  check("explicit grids keep their spacing and identify missed shots", grid.times.length === 12 && grid.times[0] === 1.125
    && ["short1", "short2"].every((id) => grid.uncovered?.some((x: any) => x.id === id && x.reason === "shot")) && sheet("--every", 10).times.join() === "0,10,20", grid);
  check("explicit timestamps match image order including duplicates", manual.times.join() === "1,1,19" && manual.tiles?.[2].clips.includes("last")
    && manual.uncovered.some((x: any) => x.id === "last" && x.reason === "transition"), manual);
  cliLatest(["apply", "--ops", JSON.stringify([shot("tail", 0.06),
    { op: "add_clip", track: "text", text: "End", id: "end", at: 27.03, duration: 0.03 },
    { op: "add_clip", track: "text", text: "Between frames", id: "blink", at: 27.01, duration: 0.01 },
  ])], { cwd });
  const tail = sheet();
  check("one last fractional frame carries both shot and title, not a title between ticks", tail.times.length === times.length + 1
    && tail.tiles.at(-1).t === 811 / 30 && tail.tiles.at(-1).clips.join() === "tail,end" && tail.uncovered.some((x: any) => x.id === "blink"), tail);
  const more = Array.from({ length: 70 }, (_, i) => shot("extra" + i, 1));
  cliLatest(["apply", "--ops", JSON.stringify([...more, { op: "add_clip", track: "text", id: "rush", text: "Too fast", at: 4, duration: 0.2, enter: "fade" }])], { cwd });
  const over = sheet();
  check("64 tiles, no silent overflow or unshowable title", over.tiles?.length === 64 && over.uncovered.some((x: any) => x.id === "rush" && x.reason === "text")
    && more.every(({ id }) => over.tiles.some((x: any) => x.clips.includes(id)) !== over.uncovered.some((x: any) => x.id === id)), over.uncovered);
}

console.log("frame time and caption file format");
{
  const dur = cli(["info"], C).duration;
  const code = (args: (string | number)[]) => cli(args, { ok: false, cwd: P }).error?.code;
  check("frame and scopes at the duration or before 0 are bad_value; 0 works", code(["frame", dur]) === "bad_value" && code(["frame", "-0.1"]) === "bad_value" && code(["scopes", dur]) === "bad_value" && existsSync(cli(["frame", 0], C).image));
  const sh = cli(["sheet", "--times", `0,${dur}`, "--count", 2], { ok: false, cwd: P }).error;
  check("a sheet with a time at the duration is bad_value, naming the time and the duration, and the hint names the last frame", sh?.code === "bad_value" && sh.message.includes(`${dur}`) && /duration is/.test(sh.message) && /last frame starts at/.test(sh.hint), sh);
  check("a sheet at the last frame works", existsSync(cli(["sheet", "--times", `0,${(dur - 1 / 30).toFixed(3)}`], C).image));
  const E = join(tmp, "empty-sheet");
  const code2 = (args: (string | number)[], cwd: string) => cli(args, { ok: false, cwd }).error?.code;
  cli(["init", E, "--preset", "square"]);
  check("a frame or scopes of an empty timeline is `empty`, not a time outside it", code2(["frame", 0], E) === "empty" && code2(["scopes", 0], E) === "empty");
  check("a sheet of an empty timeline is a clean refusal whichever way the times are chosen", [["--every", "1"], ["--count", "3"], ["--times", "0"], []].every((a) => cli(["sheet", ...a], { ok: false, cwd: E }).error?.code === "empty"));
  check("captions to an unknown extension is bad_format and writes nothing; an explicit format names the content", code(["captions", "-o", "subs.txt"]) === "bad_format" && !existsSync(join(P, "subs.txt"))
    && cli(["captions", "-o", "subs.txt", "--format", "vtt"], C).format === "vtt" && readFileSync(join(P, "subs.txt"), "utf8").startsWith("WEBVTT"));
  check("an export to an unknown extension is refused and writes nothing", code(["export", "-o", "edit.txt"]) === "bad_format" && !existsSync(join(P, "edit.txt")));
  const ev = cli(["export", "-o", "x.mp4"], { ok: false, cwd: P }).error;
  check("export writes timeline formats only: a video output is bad_format with the interchange hint, and nothing is written", ev?.code === "bad_format" && /\.fcpxml/.test(ev.hint) && !existsSync(join(P, "x.mp4")), ev);
  // a render quality is one of the named levels, whatever the output (a still reads it too); nothing is written for a refused one
  for (const [what, args] of [["video", ["-o", "q.mp4", "--quality", "ultra"]], ["inherited name", ["-o", "q.mp4", "--quality", "constructor"]], ["still", ["-o", "q.png", "--quality", "ultra"]]] as const) {
    const e = cli(["render", ...args], { ok: false, cwd: P }).error;
    check(`render quality, ${what}: bad_value naming the levels`, e?.code === "bad_value" && /draft, standard, high/.test(e.hint) && !existsSync(join(P, "q.mp4")) && !existsSync(join(P, "q.png")), e);
  }
  // a number argument outside its range is refused (never clamped), naming the field
  for (const [field, args] of [
    ["cols", ["sheet", "--cols", 0]], ["cols", ["sheet", "--cols", 65]], ["tile_width", ["sheet", "--tile-width", 4]], ["tile_width", ["sheet", "--tile-width", 100.5]],
    ["frames", ["motion", "--frames", 1]], ["frames", ["motion", "--frames", 25]], ["frames", ["motion", "--frames", 2.5]], ["pad", ["motion", "--pad", -1]], ["tile_width", ["motion", "--tile-width", 0]],
    ["min_shot", ["review", "--min-shot", -1]], ["max_shot", ["review", "--max-shot", 0]], ["cps", ["review", "--cps", 0]],
  ] as const) {
    const e = cli([...args], { ok: false, cwd: P }).error;
    check(`${args.join(" ")}: bad_value naming ${field}`, e?.code === "bad_value" && e.message.startsWith(`${field} `), e);
  }
  // a JPEG sheet or strip whose side the encoder cannot write is refused before anything is drawn, from the tiles that are drawn (never wider than the timeline)
  {
    const e = cli(["sheet", "--count", 64, "--cols", 64, "--tile-width", 4096], { ok: false, cwd: P }).error;
    const fit = Number(/tile_width of (\d+) or below/.exec(e?.hint ?? "")?.[1]);
    const tall = cli(["sheet", "--count", 64, "--cols", 1, "--tile-width", 1080], { ok: false, cwd: P }).error;
    check("a sheet 64 tiles tall advises more cols, not fewer, and still a .png and a tile_width that fits", tall?.code === "bad_value" && tall.message.includes(`1080x${64 * 1080 + 63 * 4}`) && /more cols/.test(tall.hint) && !/fewer cols/.test(tall.hint) && tall.hint.includes(".png") && Number(/tile_width of (\d+) or below/.exec(tall.hint)?.[1]) > 0, tall);
    check("a sheet 64 tiles wide on a 1080 timeline is bad_value naming its size, with a .png and a tile_width that fits", e?.code === "bad_value" && e.message.includes(`${64 * 1080 + 63 * 4}x1080`) && e.hint.includes(".png") && fit > 0 && 64 * fit + 63 * 4 <= 65500, e);
    const W = join(tmp, "wide-short");
    cli(["init", W, "--width", 2800, "--height", 16]);
    cliLatest(["op", "add_clip", "track=main", `src=${join(m, "p.png")}`, "duration=1"], { cwd: W });
    const mo = cli(["motion", "--start", 0, "--end", 1, "--frames", 24, "--tile-width", 2800], { ok: false, cwd: W }).error;
    check("a motion image 24 frames of a wide timeline across is bad_value naming its size", mo?.code === "bad_value" && mo.message.includes(`${24 * 2800 + 23 * 3}x`) && /fewer frames/.test(mo.hint), mo);
    const png = cli(["sheet", "--count", 64, "--cols", 64, "--tile-width", 1100, "-o", "wide.png"], { cwd: W });
    check("the same 64-tile width as a .png is accepted: PNG has no side limit", existsSync(png.image) && cli(["probe", png.image]).width === 64 * 1100 + 63 * 4, png);
  }
  check("the ends of the ranges work: motion frames 2 and 24", cli(["motion", "--start", 0, "--end", 1, "--frames", 2, "--tile-width", 40], C).images.length === 1 && cli(["motion", "--start", 0, "--end", 1, "--frames", 24, "--tile-width", 40], C).strips[0].times.length === 24);
}

console.log("moved media: the hinted relink_asset repairs the project");
{
  const D = join(tmp, "moved"), old = join(m, "old-place.mp4"), moved = join(m, "new-place.mp4");
  cli(["init", D, "--preset", "square"]);
  copyFileSync(join(m, "green.mp4"), old);
  cliLatest(["op", "add_clip", "track=main", `src=${old}`], { cwd: D });
  const aid = Object.keys(cli(["info", "--json"], { cwd: D }).timeline.assets)[0];
  renameSync(old, moved);
  const v = cli(["validate"], { ok: false, cwd: D });
  const hint: string = v.issues[0]?.hint ?? "";
  check("the hint names relink_asset with the asset id", hint.includes(`relink_asset id=${aid} path=`), hint);
  cliLatest(["op", "relink_asset", `id=${aid}`, `path=${moved}`], { cwd: D });
  const after = cli(["validate"], { cwd: D });
  check("after the hinted op the project validates and renders a frame", after.valid === true && existsSync(cli(["frame", 0], { cwd: D }).image), after);
}

console.log("render");
const out = cli(["render", "-o", "renders/full.mp4", "--quiet"], C);
check("mp4 frames; has_audio; the contact sheet is in previews/ and none sits next to the output", out.frames > 0 && out.has_audio === true && existsSync(out.contact_sheet)
  && realpathSync(dirname(out.contact_sheet)) === realpathSync(join(P, "previews")) && readdirSync(join(P, "renders")).every((f) => !f.endsWith(".sheet.jpg")), out);
check("loudness ≈ -14 LUFS", out.loudness?.integrated_lufs != null && Math.abs(out.loudness.integrated_lufs + 14) < 2.5, out.loudness);
const part = cli(["render", "-o", "renders/part.webm", "--start", "1", "--end", "3", "--draft", "--no-sheet", "--quiet", "--workers", "1"], C);
check("section render 2s", Math.abs(part.duration - 2) < 0.05, part.duration);
cli(["render", "-o", "renders/clip.gif", "--end", "2", "--no-sheet", "--quiet"], C);
cli(["render", "-o", "renders/master.mov", "--end", "1", "--no-sheet", "--quiet", "--scale", "0.5"], C);
cli(["render", "-o", "renders/fast.mp4", "--end", "2", "--fast", "--no-sheet", "--quiet"], C);
for (const f of ["full.mp4", "part.webm", "clip.gif", "master.mov", "fast.mp4"]) check(`export ${f}`, statSync(join(P, "renders", f)).size > 1000);
{ // progress lines go to stderr: a client that closes its stderr reader (it reads only the JSON) still gets the result, and the CLI exits 0
  const r = await new Promise<{ code: number | null; out: string }>((done) => {
    const ch = spawn(CLI[0], [...CLI.slice(1), "render", "-o", "renders/progress.mp4", "--end", "2", "--draft", "--no-sheet", "--workers", "1"], { cwd: P, env: cliEnv("smoke"), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    ch.stdout!.on("data", (d) => { out += d; });
    ch.stderr!.destroy();
    ch.on("close", (code) => done({ code, out }));
  });
  const j = (() => { try { return JSON.parse(r.out); } catch { return null; } })();
  check("render with progress on and the stderr reader closed: the result still reaches stdout and the CLI exits 0", r.code === 0 && j?.ok === true && j.frames > 0, { code: r.code, out: r.out.slice(0, 300) });
}
const pr = cli(["probe", "renders/full.mp4"], C);
check("output 1080x1080 with audio", pr.width === 1080 && pr.has_audio, pr);

console.log("templates");
const T = join(tmp, "tpl");
cli(["init", T, "--preset", "reels"]);
const tp = cliLatest(["op", "apply_template", "name=promo", "--json", JSON.stringify({ media: [join(m, "a.mp4"), join(m, "p.png"), join(m, "q.jpg")], hook: "Ra mắt", points: ["Nhanh", "Đẹp"], cta: "Mua ngay", music: join(m, "beat.wav") })], { cwd: T });
check("promo template", tp.results[0].steps > 5 && tp.errors === 0, tp);
for (const name of ["slideshow", "beat_montage"]) {
  const d = join(tmp, name);
  cli(["init", d, "--preset", "youtube"]);
  const x = cliLatest(["op", "apply_template", `name=${name}`, "--json", JSON.stringify({ media: [join(m, "p.png"), join(m, "q.jpg"), join(m, "a.mp4")], music: join(m, "beat.wav"), title: "Album" })], { cwd: d });
  check(`${name} template`, x.errors === 0, x.issues);
}
const q = join(tmp, "quote");
cli(["init", q, "--preset", "square"]);
check("quote template", cliLatest(["op", "apply_template", "name=quote", "text=Stay hungry, stay foolish", "author=Steve Jobs"], { cwd: q }).errors === 0);
check("template renders", cli(["render", "--draft", "--quiet"], { cwd: T }).frames > 0);

console.log("preset and explicit size");
{
  const size = (r: any) => `${r.settings.width}x${r.settings.height}@${r.settings.fps}`;
  const S1 = join(tmp, "size1"), S2 = join(tmp, "size2"), S3 = join(tmp, "size3");
  check("init: a preset gives its size, fps as given", size(cli(["init", S1, "--preset", "reels", "--fps", "24"])) === "1080x1920@24");
  check("init: width and height given with a preset win over it", size(cli(["init", S2, "--preset", "reels", "--width", "720", "--height", "1280", "--fps", "24"])) === "720x1280@24");
  check("init: a preset fills only the size that is not given", size(cli(["init", S3, "--preset", "reels", "--width", "720"])) === "720x1920@30");
  const set = (a: string[]) => size(cliLatest(["op", "set_settings", ...a], { cwd: S1 }).results[0]);
  check("set_settings: a preset gives its size", set(["preset=youtube"]) === "1920x1080@24");
  check("set_settings: width and height given with a preset win over it", set(["preset=reels", "width=720", "height=1280"]) === "720x1280@24");
  check("set_settings: a preset fills only the size that is not given", set(["preset=reels", "width=720"]) === "720x1920@24");
  const bad = (a: string[]) => cli(a, { ok: false, cwd: S1 }).error;
  const e1 = bad(["init", join(tmp, "size4"), "--preset", "reel"]), e2 = bad(["op", "set_settings", "preset=reel", "--revision", cli(["info"], { cwd: S1 }).revision]);
  check("init and set_settings name an unknown preset the same way: bad_preset, the nearest name and the list", [e1, e2].every((e) => e.code === "bad_preset" && /did you mean 'reels'/.test(e.hint) && /presets: reels/.test(e.hint)), [e1, e2]);
}

console.log("feedback");
const n1 = cli(["feedback", "add", "kind=friction", "title=had to guess the fade animation name", "area=enter"]);
const n2 = cli(["feedback", "add", "kind=friction", "title=Had to guess the fade animation name!"]);
check("feedback note merged", n2.merged && n2.id === n1.id && n2.count === 2, n2);
for (const op of ["j_cut", "split_clip"]) cliLatest(["op", op, "id=x", "wobble=1"], { cwd: q, ok: false });
cliLatest(["op", "add_effect", "type=grain", "intesity=1"], { cwd: q, ok: false });
const fs = cli(["feedback", "summary"]);
const allMisses = (await (await import("../src/feedback.ts")).summary({ limit: 50 })).naming_misses; // the CLI summary keeps the top 10; these rows are about the logging
check("auto-logged guessed names", ["fade_inn", "updat_clip"].every((g) => allMisses.some((m: any) => m.guess === g)), allMisses);
check("an unknown argument is logged as a naming miss under its op", [["j_cut argument", "wobble"], ["split_clip argument", "wobble"], ["add_effect grain parameter", "intesity"]].every(([k, g]) => allMisses.some((m: any) => m.kind === k && m.guess === g)), allMisses);
check("render speed logged", fs.render?.renders >= 1, fs.render);
check("a failed validate is not an error event: no error row for validate and no row without a code", !fs.errors.some((e: any) => e.cmds.includes("validate") || typeof e.code !== "string"), fs.errors);
{
  // planted render events in an empty store: a one-frame render at 0.05x is start-up cost, a 5 s render at 0.3x is slow
  const FB = await import("../src/feedback.ts");
  const real = process.env.AGENTCUT_HOME;
  process.env.AGENTCUT_HOME = join(tmp, "home-render");
  try {
    const plant = (speed_x: number, frames: number, seconds: number) => FB.recordEvent({ type: "render", speed_x, frames, width: 1080, height: 1080, seconds });
    plant(0.05, 1, 0.1);
    const one = (await FB.summary()).render!;
    plant(0.3, 150, 5);
    const slow = (await FB.summary()).render!;
    plant(0.05, 1, 0.1); plant(0.05, 1, 0.1); plant(2, 300, 10);
    const all = await FB.summary();
    check("a one-frame render at 0.05x is not slow; a longer render at 0.3x is, and the evidence line shows it",
      one.slow_renders === 0 && one.speed_x_min === null && one.slowest.length === 0 &&
      slow.slow_renders === 1 && slow.slowest.length === 1 && slow.slowest[0].speed_x === 0.3 && slow.speed_x_min === 0.3, { one, slow });
    check("the render line's p50 and min come from the same renders: p50 is not below min", all.render!.renders === 5 && all.render!.speed_x_min === 0.3 && all.render!.speed_x_p50 === 2 && /p50 2x realtime, min 0.3x/.test(FB.summaryMarkdown(all)), all.render);
  } finally { process.env.AGENTCUT_HOME = real; }
}
{
  // repeated misses in an empty store: an unsupported format gets advice a format can take; a guessed name gets the rename advice
  const FB = await import("../src/feedback.ts");
  const real = process.env.AGENTCUT_HOME;
  process.env.AGENTCUT_HOME = join(tmp, "home-formats");
  try {
    for (let i = 0; i < 2; i++) { cli(["export", "-o", "x.mp4"], { ok: false, cwd: P }); cliLatest(["op", "updat_clip", "id=vid1"], { ok: false, cwd: P }); }
    const rec = (await FB.summary()).recommendations.map((r) => r.text);
    check("feedback: a repeated format miss is not told to rename; a repeated name miss is",
      rec.some((t) => /interchange format '\.mp4'/.test(t) && /supported/.test(t) && !/rename/.test(t)) && rec.some((t) => /'updat_clip'/.test(t) && /rename/.test(t)), rec);
  } finally { process.env.AGENTCUT_HOME = real; }
}
check("bad feedback kind rejected", cli(["feedback", "add", "kind=rant", "title=x"], { ok: false }).error.code === "bad_kind");
check("resolve note", cli(["feedback", "resolve", n1.id]).status === "resolved");
{
  // two processes write the feedback store at the same time (released together once both have loaded the module): no note and no event is lost
  const fbDir = join(tmp, "home", "feedback");
  const worker = join(tmp, "fb-worker.ts");
  writeFileSync(worker, `import { existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
const [mode, tag, n, dir] = process.argv.slice(2);
const F = await import(${JSON.stringify(resolve(import.meta.dir, "../src/feedback.ts"))});
writeFileSync(dir + "/ready-" + tag, "");
while (!existsSync(dir + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < Number(n); i++) {
  if (mode === "notes") await F.addNote({ kind: "idea", title: randomBytes(10).toString("hex") });
  else F.recordEvent({ type: "race", id: tag + "-" + i });
}
`);
  const race = async (mode: string, n: number) => {
    rmSync(join(tmp, "race"), { recursive: true, force: true });
    mkdirSync(join(tmp, "race"));
    const dir = join(tmp, "race");
    const kids = ["a", "b"].map((tag) => spawn(process.execPath, ["--no-install", worker, mode, tag, String(n), dir], { env: process.env, stdio: ["ignore", "ignore", "inherit"] }));
    const done = kids.map((k) => new Promise<number | null>((res) => k.on("exit", res)));
    for (let i = 0; i < 400 && !(existsSync(join(dir, "ready-a")) && existsSync(join(dir, "ready-b"))); i++) await sleep(50);
    writeFileSync(join(dir, "go"), "");
    return Promise.all(done);
  };
  const readNotes = (): any[] => JSON.parse(readFileSync(join(fbDir, "notes.json"), "utf8"));
  const before = readNotes().length;
  const codes = await race("notes", 15);
  const notes = readNotes();
  check("two processes adding notes at once: every note is kept", codes.every((c) => c === 0) && notes.length === before + 30 && new Set(notes.map((x: any) => x.id)).size === notes.length, { codes, before, now: notes.length });
  // events.jsonl just past half the 5 MB cap: the first append rotates it to events.1.jsonl while the other process appends
  const evFile = join(fbDir, "events.jsonl"), evOlder = join(fbDir, "events.1.jsonl");
  const seed = '{"cmd":"seed"}\n';
  rmSync(evOlder, { force: true });
  writeFileSync(evFile, seed.repeat(Math.ceil(2_700_000 / seed.length)));
  const ecodes = await race("events", 400);
  const ids = new Set([evOlder, evFile].flatMap((f) => existsSync(f) ? readFileSync(f, "utf8").split("\n") : []).filter(Boolean).map((l) => JSON.parse(l).id).filter(Boolean));
  const evBytes = [evFile, evOlder].reduce((n, f) => n + (statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
  check("two processes appending events while one rotates events.jsonl: no event is lost, and the two files stay under 5 MB", ecodes.every((c) => c === 0) && ids.size === 800 && evBytes < 5 * 1024 * 1024, { ecodes, kept: ids.size, evBytes });
  // an append takes no lock, so an event is kept while another live process holds the store's lock (here this one); an event that cannot be
  // appended (events.jsonl is a directory) is dropped, as feedback never breaks the tool, but never silently: stderr names its type and why
  const dropHome = join(tmp, "home-drop"), dropFb = join(dropHome, "feedback"), recorder = join(tmp, "record-one.ts");
  writeFileSync(recorder, `const F = await import(${JSON.stringify(resolve(import.meta.dir, "../src/feedback.ts"))}); F.recordEvent({ type: "dropme" });`);
  const record = () => {
    const r = spawnSync(process.execPath, ["--no-install", recorder], { env: { ...process.env, AGENTCUT_HOME: dropHome }, encoding: "utf8" });
    return { status: r.status, err: r.stderr.trim() };
  };
  mkdirSync(dropFb, { recursive: true });
  writeFileSync(join(dropFb, "lock"), `${process.pid} ${"0".repeat(16)} ${hostname()}`);
  const held = record(), heldEvents = existsSync(join(dropFb, "events.jsonl")) ? readFileSync(join(dropFb, "events.jsonl"), "utf8") : "";
  check("an event recorded while another live AgentCut process holds the feedback lock is kept, not dropped", held.status === 0 && held.err === "" && /"type":"dropme"/.test(heldEvents), { held, heldEvents });
  rmSync(join(dropFb, "lock"));
  rmSync(join(dropFb, "events.jsonl"), { force: true });
  mkdirSync(join(dropFb, "events.jsonl"));
  const failed = record();
  check("an event that cannot be appended is reported on stderr with why", failed.status === 0 && /event 'dropme' was not recorded/.test(failed.err) && failed.err.includes("unsafe_path"), failed);
  // rotation: the lock held by this live process stands for any rotation that cannot run (another process rotating, a volume without hard links)
  rmSync(dropFb, { recursive: true, force: true });
  mkdirSync(dropFb, { recursive: true });
  const evDrop = join(dropFb, "events.jsonl"), evDropOlder = join(dropFb, "events.1.jsonl"), lockFile = join(dropFb, "lock"), CAP = 5 * 1024 * 1024, line = '{"cmd":"seed"}\n';
  const fill = (bytes: number) => writeFileSync(evDrop, line.repeat(Math.ceil(bytes / line.length)));
  fill(CAP);
  writeFileSync(lockFile, `${process.pid} ${"0".repeat(16)} ${hostname()}`);
  const atCap = statSync(evDrop).size, full = record();
  check("events.jsonl at the 5 MB cap that cannot be rotated stops growing: the event is dropped, and stderr says why", full.status === 0 && /event 'dropme' was not recorded/.test(full.err) &&
    full.err.includes("events_full") && statSync(evDrop).size === atCap && !existsSync(evDropOlder), { full, atCap, now: statSync(evDrop).size });
  // the summary reads both files under the lock, so a rotation cannot move the newer file into the older one between its two reads
  const summer = join(tmp, "summary-one.ts"), sumReady = join(tmp, "summary-ready");
  writeFileSync(summer, `import { writeFileSync } from "node:fs"; const F = await import(${JSON.stringify(resolve(import.meta.dir, "../src/feedback.ts"))}); writeFileSync(process.argv[2], ""); console.log((await F.summary()).events);`);
  rmSync(sumReady, { force: true });
  const sum = spawn(process.execPath, ["--no-install", summer, sumReady], { env: { ...process.env, AGENTCUT_HOME: dropHome }, stdio: ["ignore", "pipe", "pipe"] });
  let sumOut = "", sumErr = "";
  sum.stdout!.on("data", (d) => (sumOut += d)); sum.stderr!.on("data", (d) => (sumErr += d));
  const sumDone = new Promise<number | null>((res) => sum.on("exit", res));
  for (let i = 0; i < 400 && !existsSync(sumReady); i++) await sleep(25);
  await sleep(500);
  const early = sumOut, lines = readFileSync(evDrop, "utf8").split("\n").filter(Boolean).length;
  rmSync(lockFile);
  const sumCode = await sumDone;
  check("the summary waits while another process holds the feedback lock, then counts every event", existsSync(sumReady) && early === "" && sumCode === 0 && Number(sumOut.trim()) === lines, { early, sumOut, sumErr: sumErr.slice(0, 400), sumCode, lines });
  // a full events.jsonl rotates once: the events after it start the new file, and the older one keeps every line it had
  rmSync(evDropOlder, { force: true });
  fill(CAP - 64);
  const seeded = Math.ceil((CAP - 64) / line.length), r1 = record(), r2 = record();
  const olderLines = existsSync(evDropOlder) ? readFileSync(evDropOlder, "utf8").split("\n").filter(Boolean).length : 0, newer = readFileSync(evDrop, "utf8").split("\n").filter(Boolean);
  check("a full events.jsonl rotates once: the next two events start the new file and events.1.jsonl keeps every older line",
    r1.err === "" && r2.err === "" && olderLines === seeded && newer.length === 2 && newer.every((l) => /"type":"dropme"/.test(l)), { r1, r2, seeded, olderLines, newer: newer.length });
  // seams in the recording process (a preload; AGENTCUT_TEST_SEAM picks one): its fs and Atomics are patched before feedback.ts loads
  const seamPre = join(tmp, "feedback-seam.ts");
  writeFileSync(seamPre, `const fs = require("node:fs"), wait = Atomics.wait;
for (const seam of (process.env.AGENTCUT_TEST_SEAM ?? "").split(";")) { const [mode, a, b] = seam.split("|"); // several seams: "mode|a|b;mode|a"
if (mode === "stall-stat") { // the first size check of events.jsonl returns, then waits for file b (another process rotates meanwhile)
  const stat = fs.statSync; let once = true;
  fs.statSync = function (p, ...r) { const st = stat.call(this, p, ...r); if (once && String(p).endsWith("events.jsonl")) { once = false; fs.writeFileSync(a, ""); while (!fs.existsSync(b)) wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } return st; };
}
if (mode === "rename-eperm") fs.renameSync = () => { throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }); };
if (mode === "count-sleeps") { let n = 0; Atomics.wait = (...r) => { n++; return wait(...r); }; process.on("exit", () => fs.writeFileSync(a, String(n))); }
}
`);
  const recordWith = (seam: string) => spawn(process.execPath, ["--no-install", "--preload", seamPre, recorder], { env: { ...process.env, AGENTCUT_HOME: dropHome, AGENTCUT_TEST_SEAM: seam }, stdio: ["ignore", "ignore", "pipe"] });
  const outcome = (c: ReturnType<typeof recordWith>) => new Promise<{ status: number | null; err: string }>((res) => { let err = ""; c.stderr!.on("data", (d) => (err += d)); c.on("exit", (status) => res({ status, err: err.trim() })); });
  const countLines = (f: string, re?: RegExp) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l && (!re || re.test(l))).length : 0;
  {
    // two processes both see events.jsonl past half the cap; the first rotates. The second checks again under the lock and finds the new file
    // small, so it does not rotate a second time (which would replace the events.1.jsonl just made with one line)
    rmSync(evDropOlder, { force: true });
    fill(2_700_000);
    const seeded = countLines(evDrop), checked = join(tmp, "seam-checked"), go = join(tmp, "seam-go");
    rmSync(checked, { force: true }); rmSync(go, { force: true });
    const late = recordWith(`stall-stat|${checked}|${go}`), lateDone = outcome(late);
    for (let i = 0; i < 400 && !existsSync(checked); i++) await sleep(25);
    const first = record();
    writeFileSync(go, "");
    const second = await lateDone;
    check("two processes past half the cap at once: one rotates, the other checks again under the lock and does not rotate the new file over events.1.jsonl",
      existsSync(checked) && first.err === "" && second.err === "" && countLines(evDropOlder) === seeded && countLines(evDrop, /"type":"dropme"/) === 2,
      { first, second, seeded, older: countLines(evDropOlder), newer: countLines(evDrop) });
  }
  {
    // an event never waits for the lock: with it held by this live process, the rotation is skipped at once (counted: the lock's sleeps)
    // and the event is appended
    rmSync(evDropOlder, { force: true });
    fill(2_700_000);
    const sleeps = join(tmp, "seam-sleeps");
    rmSync(sleeps, { force: true });
    writeFileSync(lockFile, `${process.pid} ${"0".repeat(16)} ${hostname()}`);
    const held = await outcome(recordWith(`count-sleeps|${sleeps}`));
    rmSync(lockFile);
    const n = existsSync(sleeps) ? Number(readFileSync(sleeps, "utf8")) : -1;
    check("an event recorded while the feedback lock is held does not wait for it: at most one lock sleep, and the event is appended",
      held.status === 0 && held.err === "" && n >= 0 && n <= 1 && countLines(evDrop, /"type":"dropme"/) === 1 && !existsSync(evDropOlder), { held, sleeps: n });
  }
  {
    // a rename Windows refuses (a handle open elsewhere, a name delete pending): the rotation is skipped at once, without retrying the rename
    // (counted: the sleeps a retry takes), the event is still appended, and events.jsonl stays past half the cap until a later event rotates it
    rmSync(evDropOlder, { force: true });
    fill(2_700_000);
    const sleeps = join(tmp, "seam-sleeps-eperm");
    rmSync(sleeps, { force: true });
    const before = statSync(evDrop).size, refused = await outcome(recordWith(`rename-eperm;count-sleeps|${sleeps}`));
    const n = existsSync(sleeps) ? Number(readFileSync(sleeps, "utf8")) : -1;
    check("a rotation whose rename is refused (EPERM) is skipped at once (at most one sleep): the event is still appended, events.jsonl is past half the cap until a later rotation",
      refused.status === 0 && refused.err === "" && n >= 0 && n <= 1 && countLines(evDrop, /"type":"dropme"/) === 1 && statSync(evDrop).size > before && !existsSync(evDropOlder), { refused, sleeps: n, before, now: statSync(evDrop).size });
    const next = record();
    check("  the next event rotates it", next.err === "" && countLines(evDropOlder, /"type":"dropme"/) === 1 && countLines(evDrop) === 1, { next, older: countLines(evDropOlder), newer: countLines(evDrop) });
  }
  if (process.platform !== "win32") { // chmod makes no read-only folder on Windows
    // a store this user cannot write to (a read-only copy): nothing can rotate it there, so the summary reads both files without the lock
    const roHome = join(tmp, "home-ro"), roFb = join(roHome, "feedback");
    mkdirSync(roFb, { recursive: true });
    writeFileSync(join(roFb, "events.1.jsonl"), '{"type":"call","cmd":"a","ok":true}\n');
    writeFileSync(join(roFb, "events.jsonl"), '{"type":"call","cmd":"b","ok":true}\n');
    chmodSync(roFb, 0o555);
    const ro = spawnSync(process.execPath, ["--no-install", summer, join(tmp, "ro-ready")], { env: { ...process.env, AGENTCUT_HOME: roHome }, encoding: "utf8" });
    chmodSync(roFb, 0o755);
    check("the summary of a feedback store this user cannot write to counts the events of both files", ro.status === 0 && ro.stdout.trim() === "2", { status: ro.status, out: ro.stdout.trim(), err: ro.stderr.slice(0, 400) });
  }
}

console.log("cli surface: --start/--end, transcribe, tts");
{
  const talk = join(m, "talk.wav"), model = join(tmp, "fake.bin"), tr = (...a: string[]) => cli(["transcribe", talk, ...a], { ok: false }).error.code;
  check("transcribe: end <= start, a negative start and a start past the media's end are bad_value", [tr("--start", "2", "--end", "1"), tr("--start", "-1", "--end", "1"), tr("--start", "999")].every((c) => c === "bad_value"));
  {
  const bin = join(tmp, "asr-bin");
  writeFileSync(model, ""); // the engine is a stand-in, but the model path is checked
  const words = `if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify('{"result":{"language":"vi"},"transcription":[{"text":" Hi","offsets":{"from":200,"to":500}}]}')});\n`;
  fakeBin(bin, "whisper-cli", `${ARGS}if (after("-m")) fs.writeFileSync(${JSON.stringify(join(tmp, "asr.model"))}, after("-m") + "\\n");\n${words}`);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  let got: any;
  try { got = cli(["transcribe", talk, "--language", "vi", "--model", model, "--start", "1", "--end", "2"]); } finally { process.env.PATH = PATH; }
  check("transcribe: the model reaches the engine and the range shifts the word times (media seconds)", readFileSync(join(tmp, "asr.model"), "utf8").trim() === model && got.words[0].start === 1.2 && got.words[0].end === 1.5, got);
  // each error names its cause and is raised before an engine starts; a failed engine is reported by its own error line, not its usage text
  const asr = (body: string) => fakeBin(bin, "whisper-cli", ARGS + body);
  const err = (...lines: string[]) => `process.stderr.write(${JSON.stringify(lines.map((l) => l + "\n").join(""))});\n`;
  const fail = (...a: string[]) => cli(["transcribe", ...a], { ok: false }).error;
  const length = String(cli(["probe", talk]).duration), usage = err("usage: whisper-cli [options] file0 file1 ...", "  -h, --help   show this help message and exit");
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  try {
    const missing = fail(join(tmp, "nope.wav")), still = fail(join(m, "p.png")), noModel = fail(talk, "--model", join(tmp, "no-such.bin"));
    check("transcribe: a missing file is not_found naming the path, a still image is no_audio, a missing model path is not_found naming the model file",
      missing.code === "not_found" && missing.message.includes(join(tmp, "nope.wav")) && still.code === "no_audio" && noModel.code === "not_found" && noModel.message.includes(join(tmp, "no-such.bin")), { missing, still, noModel });
    const past = [fail(talk, "--model", model, "--start", "999"), fail(talk, "--model", model, "--start", "999", "--end", "1000")];
    check("transcribe: a start past the media's end, with and without an end, is bad_value naming the media's length", past.every((x) => x.code === "bad_value" && x.message.includes(length)), past);
    { // a range from 0 of a file with a picture whose input seek there does not land (h264 in an flv, in an avi): the engine hears the whole range. It ends at the sound's end (2 s), so a late start shortens it
      const heard = ["flv", "avi"].map((ext) => {
        const f = join(m, `ns.${ext}`), got = join(tmp, `heard-${ext}.wav`);
        asr(`if (after("-f")) fs.copyFileSync(after("-f"), ${JSON.stringify(got)});\n${words}`);
        ff("-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=2", "-f", "lavfi", "-i", "sine=f=300:d=2", "-c:v", "libx264", "-c:a", ext === "flv" ? "aac" : "pcm_s16le", f);
        const r = cli(["transcribe", f, "--language", "vi", "--model", model, "--start", "0", "--end", "2"], { ok: false });
        return { ext, ok: r.ok, heard: existsSync(got) ? cli(["probe", got]).duration : null };
      });
      check("transcribe: a range from 0 of an flv or avi with an h264 picture reaches the engine whole (2 s within 1 %)", heard.every((h) => h.ok && Math.abs(h.heard - 2) <= 0.02), heard);
    }
    asr(err("whisper_lang_id: unknown language 'xx'", "error: unknown language 'xx'", "", "usage: whisper-cli [options] file0 file1 ..."));
    const lang = fail(talk, "--model", model, "--language", "xx");
    check("transcribe: the engine exits 0 with no output for an unknown language: bad_value naming it", lang.code === "bad_value" && lang.message.includes("xx") && !/usage/.test(lang.message), lang);
    asr(err("ggml_metal_init: error: something", "error: unknown language 'xx'"));
    const logged = fail(talk, "--model", model, "--language", "xx");
    check("transcribe: the engine's own error line wins over a library's `<name>: error:` log line printed before it", logged.code === "bad_value" && logged.message === "unknown language 'xx'", logged);
    asr(err("error: failed to read the audio"));
    const quiet = fail(talk, "--model", model, "--language", "xx");
    check("transcribe: the engine exits 0 with no output and no language line: asr_failed with its error line", quiet.code === "asr_failed" && quiet.message.includes("failed to read the audio"), quiet);
    asr(`${usage}process.exitCode = 3;\n`);
    const usageOnly = fail(talk, "--model", model);
    check("transcribe: an engine failure shows its exit status, never its usage text", usageOnly.code === "asr_failed" && usageOnly.message.includes("3") && !/usage|--help/.test(usageOnly.message), usageOnly);
    // the other engine (no model named, so no whisper.cpp) reports an argument error as "whisper: error: ..." after its usage line
    const argError = (arg: string) => fakeBin(bin, "whisper", `${err("usage: whisper [-h] [--model MODEL] audio [audio ...]", `whisper: error: argument ${arg}: invalid choice: 'xx' (choose from 'af', 'am', 'ar')`)}process.exitCode = 2;\n`);
    const modelNow = process.env.AGENTCUT_WHISPER_MODEL;
    delete process.env.AGENTCUT_WHISPER_MODEL;
    try {
    argError("--language");
    const pyLang = fail(talk, "--language", "xx");
    check("transcribe: the other engine's invalid --language is bad_value naming the language, without its list of choices", pyLang.code === "bad_value" && pyLang.message === "unknown language 'xx'" && !/choose from/.test(`${pyLang.message} ${pyLang.hint}`), pyLang);
    argError("--model");
    const pyModel = fail(talk, "--language", "vi");
    check("transcribe: another argument error of the other engine is asr_failed in the engine's own words, without its list of choices", pyModel.code === "asr_failed" && pyModel.message === "argument --model: invalid choice: 'xx'" && !/choose from|exited/.test(pyModel.message), pyModel);
    } finally { if (modelNow !== undefined) process.env.AGENTCUT_WHISPER_MODEL = modelNow; }
  } finally { process.env.PATH = PATH; }
  }
  const S = join(tmp, "tts-proj");
  cli(["init", S, "--preset", "reels"]);
  const ts = (...a: string[]) => cli(["tts", ...a], { ok: false, cwd: S }).error.code;
  check("tts: a rate that is not a number is a usage error, 0 is bad_value, a missing text or output is missing_input, the project's own file is refused",
    ts("hi", "-o", "x.wav", "--rate", "abc") === "usage" && ts("hi", "-o", "x.wav", "--rate", "0") === "bad_value" && ts("-o", "x.wav") === "missing_input" && ts("hi") === "missing_input" && ts("hi", "-o", "project.json") === "output_is_source");
  for (const [label, flags, code] of [["--width abc", ["--width", "abc"], "usage"], ["--fps 0", ["--fps", "0"], "bad_value"]] as const) {
    const D = join(tmp, `init-${label.replace(/\W/g, "")}`), r = cli(["init", D, ...flags], { ok: false });
    check(`init ${label} fails with ${code} before writing anything`, r.ok === false && r.error?.code === code && !existsSync(D), r);
  }
  check("another numeric flag: sheet --count abc is a usage error", cli(["sheet", "--count", "abc"], { ok: false, cwd: S }).error?.code === "usage");
}

console.log("preview region");
{
  const R = join(tmp, "region-proj");
  cli(["init", R, "--preset", "square"]);
  cliLatest(["apply", "--ops", JSON.stringify([
    { op: "add_clip", track: "main", src: join(m, "a.mp4"), duration: 2 },
    { op: "add_clip", track: "text", text: "small print 0123", at: 0, duration: 2, font_size: 26, x: 250, y: 260 },
  ])], { cwd: R });
  const shot = (name: string, ...flags: string[]) => cli(["frame", 1, "-o", join(tmp, name), ...flags], { cwd: R });
  const rgba = (f: string) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 1 << 28 }).stdout;
  /** every pixel of `part` is the full frame's pixel it stands for: (x0 + i / zoom, y0 + j / zoom) */
  const same = (full: string, part: string, x0: number, y0: number, w: number, h: number, zoom: number) => {
    const a = rgba(full), b = rgba(part);
    if (a.length !== 1080 * 1080 * 4 || b.length !== w * zoom * h * zoom * 4) return false;
    for (let j = 0; j < h * zoom; j++) for (let i = 0; i < w * zoom; i++) {
      const s = ((y0 + Math.floor(j / zoom)) * 1080 + x0 + Math.floor(i / zoom)) * 4, d = (j * w * zoom + i) * 4;
      if (a.readUInt32LE(s) !== b.readUInt32LE(d)) return false;
    }
    return true;
  };
  shot("full.png", "--scale", "1");
  const part = shot("part.png", "--region", "100,200,300,200");
  check("frame --region reports the canvas region, the output size and the whole-number zoom",
    JSON.stringify(part.region) === "[100,200,300,200]" && part.width === 900 && part.height === 600 && part.zoom === 3, part);
  check("a region's pixels are the full-scale frame's, each repeated zoom x zoom (nothing interpolated)", same(join(tmp, "full.png"), join(tmp, "part.png"), 100, 200, 300, 200, 3));
  const big = shot("big.png", "--region", "0,0,100%,100%");
  check("a region too large to enlarge is returned 1:1 and equals the full-scale frame", big.zoom === 1 && big.width === 1080 && same(join(tmp, "full.png"), join(tmp, "big.png"), 0, 0, 1080, 1080, 1), big);
  const tiny = shot("tiny.png", "--region", "540,540,10,10");
  check("enlargement stops at 8x", tiny.zoom === 8 && tiny.width === 80 && same(join(tmp, "full.png"), join(tmp, "tiny.png"), 540, 540, 10, 10, 8), tiny);
  shot("px.png", "--region", "270,270,270,540");
  const pc = shot("pc.png", "--region", "25%,25%,25%,50%");
  check("percent and px name the same region", JSON.stringify(pc.region) === "[270,270,270,540]" && readFileSync(join(tmp, "pc.png")).equals(readFileSync(join(tmp, "px.png"))), pc);
  shot("gfull.png", "--scale", "1", "--guides");
  shot("gpart.png", "--region", "0,0,200,200", "--guides");
  check("guides fall where they do on the whole frame", same(join(tmp, "gfull.png"), join(tmp, "gpart.png"), 0, 0, 200, 200, 5) && !readFileSync(join(tmp, "gfull.png")).equals(readFileSync(join(tmp, "full.png"))));
  const whole = cli(["frame", 1], { cwd: R }), before = readFileSync(whole.image);
  const jpg = cli(["frame", 1, "--region", "100,200,300,200"], { cwd: R });
  check("a region's default file is its own: the whole frame's picture at that time is not overwritten", jpg.image !== whole.image && jpg.image.endsWith(".jpg") && readFileSync(whole.image).equals(before), [whole.image, jpg.image]);
  check("without --region the result has no region fields", JSON.stringify(Object.keys(whole).sort()) === JSON.stringify(["bytes", "image", "ok", "t"]), whole);
  for (const [label, region] of [["past the right edge", "1000,0,200,100"], ["past the bottom in percent", "0,90%,10%,20%"], ["left of the canvas", "-1,0,10,10"], ["empty", "0,0,0,100"],
    ["under a pixel", "0,0,0.2,100"], ["three numbers", "0,0,100"], ["not a length", "0,0,10abc,100"]] as const) {
    const r = cli(["frame", 1, "--region", region], { cwd: R, ok: false });
    check(`region ${label} is refused with a hint`, r.ok === false && r.error.code === "bad_value" && !!r.error.hint, r);
  }
  const both = cli(["frame", 1, "--region", "0,0,10,10", "--scale", "2"], { cwd: R, ok: false });
  check("region with scale is refused: a region is drawn from full-scale pixels", both.ok === false && both.error.code === "bad_value", both);
  const other = cli(["scopes", 1, "--region", "0,0,10,10"], { cwd: R, ok: false });
  check("another command refuses --region", other.ok === false && other.error.code === "usage", other);
  // an odd canvas side draws one px larger while the other side does not: each axis maps by its own size
  const O = join(tmp, "region-odd");
  cli(["init", O, "--width", "1079", "--height", "1920"]);
  cliLatest(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "main", type: "color", gradient: { colors: ["#ff0000", "#0000ff"], angle: 180 }, duration: 2 }])], { cwd: O });
  cli(["frame", 1, "-o", join(tmp, "ofull.png"), "--scale", "1"], { cwd: O });
  const edge = cli(["frame", 1, "-o", join(tmp, "oedge.png"), "--region", "0,1919,100,1"], { cwd: O });
  const oa = rgba(join(tmp, "ofull.png")), ob = rgba(join(tmp, "oedge.png"));
  check("the bottom row of an odd-width canvas is the full frame's bottom row", oa.length === 1080 * 1920 * 4 && ob.length === 800 * 8 * 4 && ob.readUInt32LE(0) === oa.readUInt32LE(1919 * 1080 * 4), [edge, oa.length, ob.length, [...ob.subarray(0, 4)]]);
}

console.log("schema version");
{
  const V = JSON.parse(readFileSync(join(T, "project.json"), "utf8")).version;
  check("a new project carries the supported version (cli schema agrees)", Number.isInteger(V) && cli(["schema"]).timeline.version === V, [V, cli(["schema"]).timeline.version]);
  for (const [label, v] of [["version+1", V + 1], ["no version", undefined]] as const) {
    const d = join(tmp, `ver-${label.replace(/\W/g, "")}`);
    cli(["init", d, "--preset", "reels"]);
    const t = JSON.parse(readFileSync(join(d, "project.json"), "utf8"));
    if (v === undefined) delete t.version; else t.version = v;
    writeFileSync(join(d, "project.json"), JSON.stringify(t, null, 2));
    const before = readFileSync(join(d, "project.json"), "utf8");
    for (const args of [["validate"], ["info"], ["op", "add_marker", "t=1", "--revision", "0"], ["undo", "--revision", "0"]]) { // 0: d is a new project, only its version was changed
      const r = cli(args, { cwd: d, ok: false });
      check(`${label}: cli ${args[0]} -> bad_version, hint names both versions`, r.ok === false && r.error.code === "bad_version" && r.error.hint.includes(String(V)) && r.error.hint.includes(String(v ?? "missing")), r);
    }
    check(`${label}: project.json is byte-identical`, readFileSync(join(d, "project.json"), "utf8") === before, "rewritten");
  }
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
