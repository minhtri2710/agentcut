// MCP end-to-end: spawns the server over stdio, exercises the main tools like an agent would.
// Run: bun tests/mcp.ts
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { check, failures, isAlive, makeTmp, MCP_TS, removeTmp, runCli, SRC_CLI, until } from "./harness.ts";

const cmd = process.env.AGENTCUT_MCP ? [process.env.AGENTCUT_MCP] : [process.execPath, MCP_TS];
const tmp = makeTmp("mcp");
const env = { ...(process.env as Record<string, string>), AGENTCUT_HOME: join(tmp, "home"), AGENTCUT_CACHE: join(tmp, "cache") }; // isolated feedback store + cache
spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=4", "-pix_fmt", "yuv420p", join(tmp, "a.mp4")]);
spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "gradients=size=800x800", "-frames:v", "1", join(tmp, "p.png")]);

const client = new Client({ name: "agentcut-test", version: "1" });
await client.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env }));
const t0 = performance.now();
const tools = (await client.listTools()).tools;
check(`lists tools (${tools.length})`, tools.length >= 20, tools.map((t) => t.name));
const callOn = (c: Client) => async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await c.callTool({ name, arguments: args });
  const txt = r.content.find((x: any) => x.type === "text")?.text;
  return { r, json: txt?.startsWith("{") ? JSON.parse(txt) : txt, images: r.content.filter((x: any) => x.type === "image") };
};
const call = callOn(client);
// most rows are about tools, not concurrency: a write reads the project's revision (project_info) first and passes it. The first batch below threads
// create_project's revision, and the rows at the end about revisions pass theirs by hand.
const writeLatest = async (c: typeof call, tool: "apply_ops" | "undo" | "redo", args: Record<string, unknown> = {}) =>
  c(tool, { ...args, revision: (await c("project_info", args.project ? { project: args.project } : {})).json.revision });
check("guide", String((await call("guide")).json).includes("Mental model"));
check("guide topic returns topic text and refuses unknown topic",
  String((await call("guide", { topic: "pro-edit" })).json).includes("detach_audio")
  && String((await call("guide", { topic: "all" })).json).includes("AI vision")
  && (await call("guide", { topic: "no-such-topic" })).json?.error?.code === "bad_value");
// the fake agent writes its arguments (then its message) with writeFileSync: the file exists a moment before it is whole, so a reader waits for the whole of it
const argsWritten = (f: string) => { try { JSON.parse(readFileSync(f, "utf8")); return true; } catch { return false; } };
/** the agentcut server claude was given: the config file its argv names, there while the run is */
const mcpServer = (args: string[]) => JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.agentcut;
const msgWritten = (f: string) => existsSync(f) && readFileSync(f, "utf8").length > 0;
const created = await call("create_project", { path: join(tmp, "p"), preset: "youtube" });
check("create_project", created.json.ok);
const ap = await call("apply_ops", { revision: created.json.revision, ops: [
  { op: "add_sequence", track: "main", items: [join(tmp, "a.mp4"), join(tmp, "p.png")], defaults: { duration: 2, transition: "crossfade", motion: "ken_burns" } },
  { op: "add_clip", track: "text", text: "Hello MCP", attach_to: "main#0", offset: 0.2, match_duration: true, preset: "neon" },
] });
check("apply_ops", ap.json.ok && ap.json.results[0].added.length === 2, ap.json);
const dry = await call("apply_ops", { ops: [{ op: "add_marker", t: 1 }], dry_run: true });
check("apply_ops names the project root, dry run included", ap.json.project === created.json.project && dry.json.dry_run && dry.json.project === created.json.project, { ap: ap.json.project, dry: dry.json.project, created: created.json.project });
const bad = await call("apply_ops", { revision: ap.json.revision, ops: [{ op: "add_clip", text: "x", enter: "fly_in" }] });
check("bad batch rejected + hint", !bad.json.ok && bad.json.error.code === "validation_failed", bad.json);
const fr = await call("preview_frame", { t: 1 });
check("preview_frame returns image (jpeg)", fr.images.length === 1 && fr.images[0].data.length > 1000 && fr.images[0].mimeType === "image/jpeg");
const zoomed = await call("preview_frame", { t: 1, region: [0, "50%", 320, "25%"] });
check("preview_frame region returns that part as an image with its canvas px, size and zoom",
  zoomed.images.length === 1 && zoomed.images[0].mimeType === "image/jpeg" && JSON.stringify(zoomed.json.region) === "[0,540,320,270]" && zoomed.json.zoom === 3 && zoomed.json.width === 960 && zoomed.json.height === 810, zoomed.json);
const outside = await call("preview_frame", { t: 1, region: [1900, 0, 100, 100] }), scaled = await call("preview_frame", { t: 1, region: [0, 0, 100, 100], scale: 1 });
check("preview_frame refuses a region outside the canvas, and a region with a scale",
  outside.json.error?.code === "bad_value" && !!outside.json.error.hint && scaled.json.error?.code === "bad_value", [outside.json, scaled.json]);
const lay = await call("suggest_layout", { protect: [{ region: [0, 0, 1, 1] }] }), layBad = await call("suggest_layout", { protect: [{ region: [0, 0, 2, 1] }] });
check("suggest_layout returns each text's status and reason, and ops without writing (revision unchanged); a region outside the frame is refused",
  lay.json.ok && lay.json.clips.length === 1 && lay.json.clips[0].status === "no_fit" && /protected/.test(lay.json.clips[0].reason) && Array.isArray(lay.json.ops) && lay.json.revision === ap.json.revision
    && !layBad.json.ok, { lay: lay.json, bad: layBad.json });
const sh = await call("contact_sheet", { count: 6 });
check("contact_sheet returns image", sh.images.length === 1);
const coverage = (await call("contact_sheet")).json;
check("MCP defaults to hook, shot, title and transition coverage; count still selects a grid", sh.json.tiles?.length === 6 && coverage.uncovered?.length === 0
  && coverage.tiles[0].t === 0 && coverage.tiles.some((x: any) => x.reason.includes("transition") && x.clips.length >= 2), coverage);
check("MCP refuses unknown sheet options", (await call("contact_sheet", { cout: 5 })).r.isError);
const rd = await call("render", { draft: true, wait_seconds: 60 });
check("render draft", rd.json.ok && rd.json.status === "done" && rd.json.result.frames > 0, rd.json);
check("export sheet audits its eight encoded frames", rd.json.result.tiles?.length === 8 && Array.isArray(rd.json.result.uncovered)
  && rd.json.result.tiles.every((tile: any, i: number) => {
    const frame = Math.floor((i + 0.5) * rd.json.result.frames / 8), t = frame / rd.json.result.fps;
    const [first, second] = ap.json.results[0].added;
    return tile.t === t && tile.clips.includes(first.id) === (t < 2) && tile.clips.includes(second.id) === (t >= 1.5);
  }), rd.json.result);
if (process.platform === "darwin" && spawnSync("ffmpeg", ["-hide_banner", "-encoders"]).stdout.toString().includes("h264_videotoolbox")) {
  const sw = await call("render", { draft: true, fast: false, output: join(tmp, "draft-sw.mp4"), wait_seconds: 60 });
  check("MCP render draft uses the hardware encoder; fast:false with draft uses the software one", rd.json.result.encoder === "h264_videotoolbox" && sw.json.result.encoder === "libx264", { hw: rd.json.result?.encoder, sw: sw.json.result?.encoder });
} else console.log("  - skipped: MCP draft hardware encoder (no h264_videotoolbox on this host)");
const emptyRange = await call("render", { draft: true, start: 3, end: 1, wait_seconds: 60 });
check("render with start after end: code empty and a hint that names no command-line flag", emptyRange.json.status === "failed" && emptyRange.json.error.code === "empty" && /start/.test(emptyRange.json.error.hint) && !/--/.test(emptyRange.json.error.hint), emptyRange.json);
const ex = await call("export_timeline", { format: "otio", output: join(tmp, "edit.otio") });
check("export_timeline otio", ex.json.ok && ex.json.format === "otio" && JSON.parse(readFileSync(join(tmp, "edit.otio"), "utf8")).OTIO_SCHEMA === "Timeline.1", ex.json);
const exNoFormat = await call("export_timeline", { output: join(tmp, "inferred.otio") });
check("export_timeline infers otio from the extension when no format is given", exNoFormat.json.ok && exNoFormat.json.format === "otio" && JSON.parse(readFileSync(join(tmp, "inferred.otio"), "utf8")).OTIO_SCHEMA === "Timeline.1", exNoFormat.json);
const exTxt = await call("export_timeline", { output: join(tmp, "edit.txt") });
check("export_timeline to an unknown extension with no format is refused and writes nothing", exTxt.json.error?.code === "bad_format" && !existsSync(join(tmp, "edit.txt")), exTxt.json);
const exBare = await call("export_timeline", { output: join(tmp, "bare-name") });
check("export_timeline to a file with no extension is refused naming the file, not its last letter", exBare.json.error?.code === "bad_format" && exBare.json.error.message.includes("bare-name") && !existsSync(join(tmp, "bare-name")), exBare.json);
await writeLatest(call, "apply_ops", { ops: [{ op: "add_captions", words: [{ text: "Hi", start: 0.2, end: 0.8 }] }] });
const ec = await call("export_captions", { output: join(tmp, "subs.vtt") });
check("export_captions vtt", ec.json.ok && ec.json.cues === 1 && readFileSync(join(tmp, "subs.vtt"), "utf8").startsWith("WEBVTT"), ec.json);
const mw = await writeLatest(call, "apply_ops", { ops: [{ op: "add_marker", t: 5 }], why: "pin the beat" });
const mwu = await writeLatest(call, "undo");
check("apply_ops takes a why that undo then reports", mw.json.ok === true && mwu.json.undone?.[0]?.why === "pin the beat", [mw.json, mwu.json]);
await writeLatest(call, "redo");
check("  a blank why is bad_value", (await writeLatest(call, "apply_ops", { ops: [{ op: "add_marker", t: 6 }], why: " " })).json.error?.code === "bad_value");
const mu = await writeLatest(call, "undo");
check("undo reports the name the client declared when it connected, as the edit's author and as who undid it", mu.json.undone?.[0]?.author === "agentcut-test" && mu.json.undone[0].movedBy === "agentcut-test" && typeof mu.json.undone[0].label === "string", mu.json);
{ // a client whose declared name is empty or reserved is recorded as "mcp", not refused: it cannot change the name it declared
  for (const name of ["", "you", "Unknown"]) {
    const c = new Client({ name, version: "1" });
    await c.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env }));
    const callN = callOn(c), project = join(tmp, "p");
    const done = await writeLatest(callN, "apply_ops", { project, ops: [{ op: "add_marker", t: 0.5, label: "named" }] }), back = await writeLatest(callN, "undo", { project });
    check(`a client named ${JSON.stringify(name)} is recorded as "mcp"`, done.json.ok && back.json.undone?.[0]?.author === "mcp" && back.json.undone[0].movedBy === "mcp", { done: done.json, back: back.json });
    await c.close();
  }
}
const info = await call("project_info", {});
check("project_info summary", String(info.json.summary).includes("attached→vid1"), info.json.summary);
check("undo", (await writeLatest(call, "undo")).json.ok);
const fb1 = await call("report_feedback", { kind: "missing_feature", title: "no op to detach audio from a video clip", suggestion: "detach_audio op" });
const fb2 = await call("report_feedback", { kind: "missing_feature", title: "No op to detach the audio of video clips" });
check("report_feedback dedups", fb1.json.ok && fb2.json.merged && fb2.json.count === 2, [fb1.json, fb2.json]);
const sum = await call("feedback_summary", {});
check("summary has auto-logged guess 'fly_in'", sum.json.naming_misses?.some((m: any) => m.guess === "fly_in"), sum.json.naming_misses);
check("summary ranks the note", sum.json.recommendations?.[0]?.text.includes("detach audio"), sum.json.recommendations);
check("markdown report", String((await call("feedback_summary", { markdown: true })).json).includes("# AgentCut improvement backlog"));
{ // import_files: the plan, then the import as a job at the revision read
  const IP = join(tmp, "imp"), dir = join(tmp, "imp-src");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(tmp, "p.png"), join(dir, "p.png")); copyFileSync(join(tmp, "a.mp4"), join(dir, "a.mp4"));
  await call("create_project", { path: IP, preset: "square" });
  const pl = await call("import_files", { project: IP, paths: [dir], plan_only: true });
  const nd = await call("import_files", { project: IP, paths: [dir], folder: dir, plan_only: true });
  const nr = await call("import_files", { project: IP, paths: [dir] });
  const im = await call("import_files", { project: IP, paths: [dir], revision: pl.json.revision, wait_seconds: 60 });
  check("import_files plans a folder, needs a revision, refuses an unknown argument, and imports as a job",
    pl.json.ok && pl.json.counts.new === 2 && /unrecognized/i.test(JSON.stringify(nd.json)) && nr.json.error?.code === "missing_revision"
    && im.json.status === "done" && im.json.result.imported === 2 && im.json.result.revision === pl.json.revision + 1, { pl: pl.json, nd: nd.json, nr: nr.json, im: im.json });
  const pk = await call("package_project", { project: IP, output: join(tmp, "imp-portable"), revision: im.json.result.revision });
  const pkNo = await call("package_project", { project: IP, output: join(tmp, "imp-portable-2") });
  check("package_project writes a portable copy (assets no clip uses are left out and named); without a revision it is missing_revision", pk.json.ok && existsSync(join(tmp, "imp-portable", "project.json"))
    && pk.json.omitted.filter((o: any) => o.kind === "asset").length === 2 && pkNo.json.error?.code === "missing_revision", { pk: pk.json, pkNo: pkNo.json });
  const ix = await call("index_moments", { project: IP, wait_seconds: 60 }), fm = await call("find_moments", { project: IP, include_excluded: true });
  check("index_moments indexes the media as a job; find_moments returns their moments with what measured them and the add_clip to insert one",
    ix.json.status === "done" && ix.json.result.indexed.length === 2 && fm.json.ok && fm.json.total >= 2 && fm.json.results.every((m: any) => m.provenance.measures && m.insert?.op === "add_clip") && /no visual concept model/.test(fm.json.searched),
    { ix: ix.json, fm: fm.json });
  const sg = await call("suggest_shorts", { project: IP, asset: "no-such" }), unknown = await call("suggest_shorts", { project: IP, min: 3 });
  check("suggest_shorts refuses an unknown asset and an unknown argument", sg.json.error?.code === "not_found" && /unrecognized/i.test(JSON.stringify(unknown.json)), { sg: sg.json, unknown: unknown.json });
  const source = readFileSync(join(IP, "project.json"), "utf8");
  const sh = await call("make_shorts", { project: IP, asset: "a", picks: [{ start: 0, end: 1, title: "Một" }], output: join(tmp, "mcp-shorts"), wait_seconds: 60 });
  check("make_shorts makes a project as a job and leaves the source as it was", sh.json.status === "done" && sh.json.result.shorts.length === 1 && existsSync(join(tmp, "mcp-shorts", "Một", "project.json"))
    && readFileSync(join(IP, "project.json"), "utf8") === source, sh.json);
  const taken = await call("make_shorts", { project: IP, asset: "a", picks: [{ start: 0, end: 1, title: "Một" }], output: join(tmp, "mcp-shorts"), wait_seconds: 60 });
  check("make_shorts into a taken name is a failed job naming why", taken.json.ok === false && taken.json.error?.code === "exists", taken.json);
}
const gone = await call("render_status", { job_id: "nope", wait_seconds: 0 });
check("render_status of an unknown job: not_found with a hint to re-run prepare/render", !gone.json.ok && gone.json.error.code === "not_found" && /prepare|render/.test(gone.json.error.hint ?? ""), gone.json);
const V = (await call("timeline_schema")).json.timeline.version;
check("timeline_schema reports the version a new project carries", Number.isInteger(V) && JSON.parse(readFileSync(join(tmp, "p", "project.json"), "utf8")).version === V, V);
{ // looking ops and clip types up: exact names, words, and every refusal; the CLI prints what MCP returns
  const reply = async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).json;
  const look = async (tool: string, args: Record<string, unknown> = {}) => { const { ok, ...rest } = await reply(tool, args); return rest as any; };
  const all = await look("ops_reference"), names: string[] = (await call("capabilities")).json.ops;
  check("ops_reference without a lookup returns every op and nothing else", Object.keys(all).join() === names.join(), Object.keys(all));
  const two = await look("ops_reference", { names: ["trim_clip", "split_clip"] });
  check("ops_reference names returns exactly those ops in full, in the order asked", Object.keys(two).join() === "trim_clip,split_clip" && JSON.stringify(two.trim_clip) === JSON.stringify(all.trim_clip) && JSON.stringify(two.split_clip) === JSON.stringify(all.split_clip), Object.keys(two));
  const words = await look("ops_reference", { search: "cut silence" }), { also_matched: rest = [], ...full } = words;
  check("ops_reference search puts the best match first, returns at most 5 in full and names every other match once", Object.keys(full)[0] === "remove_silence" && Object.keys(full).length === 5 && JSON.stringify(full.remove_silence) === JSON.stringify(all.remove_silence)
    && rest.length > 0 && new Set([...Object.keys(full), ...rest]).size === 5 + rest.length && rest.every((n: string) => names.includes(n)), words);
  const few = await look("ops_reference", { search: "noise_db" });
  check("  search reads argument names, and says nothing of other matches when all are returned", Object.keys(few)[0] === "remove_silence" && Object.keys(few).length <= 5 && !("also_matched" in few), Object.keys(few));
  const err = async (tool: string, args: Record<string, unknown>) => (await reply(tool, args)).error;
  const typo = await err("ops_reference", { names: ["split_clp"] }), mixed = await err("ops_reference", { names: ["trim_clip", "remove_silense"] });
  check("a misspelled op name is unknown_op with the nearest name in the hint", typo?.code === "unknown_op" && typo.hint.includes("did you mean 'split_clip'?"), typo);
  check("  one unknown name among known ones refuses the whole lookup and names it", mixed?.code === "unknown_op" && mixed.message.includes("remove_silense") && !mixed.message.includes("trim_clip") && mixed.hint.includes("'remove_silence'"), mixed);
  const empty = [await err("ops_reference", { names: [] }), await err("ops_reference", { names: [""] }), await err("ops_reference", { search: "  " }), await err("ops_reference", { search: "?!" }), await err("ops_reference", { names: ["split_clip"], search: "cut" })];
  check("an empty lookup, or names with search, is bad_arg with a hint", empty.every((e) => e?.code === "bad_arg" && e.hint), empty);
  const misnamed = [await reply("ops_reference", { name: ["split_clip"] }), await reply("timeline_schema", { types: "audio" })];
  check("a misnamed lookup argument is refused, not ignored into the whole reference", misnamed.every((r) => typeof r === "string" && /unrecognized/i.test(r)), misnamed.map((r) => JSON.stringify(r).slice(0, 120)));
  const none = await err("ops_reference", { search: "zzzz qqqq" });
  check("words that match no op are not_found, not an empty success", none?.code === "not_found" && !!none.hint, none);

  const schema = await look("timeline_schema"), audio = await look("timeline_schema", { type: "audio" }), video = await look("timeline_schema", { type: "video" });
  check("timeline_schema type returns that type's fields with the common fields and units as the full schema gives them",
    Object.keys(audio.clip_types).join() === "audio" && [audio, video].every((s) => JSON.stringify(s.common_clip_fields) === JSON.stringify(schema.common_clip_fields) && JSON.stringify(s.units) === JSON.stringify(schema.units))
    && JSON.stringify(audio.clip_types.audio) === JSON.stringify(schema.clip_types.audio), audio);
  check("  and the enums its fields use, no others", Object.keys(audio.enums).join() === "easings,stem" && ["fit", "effects", "color_grade", "transitions"].every((k) => JSON.stringify(video.enums[k]) === JSON.stringify(schema.enums[k])) && !("caption_styles" in video.enums) && !("presets" in video.enums),
    { audio: Object.keys(audio.enums), video: Object.keys(video.enums) });
  const badType = await err("timeline_schema", { type: "vidoe" }), noType = await err("timeline_schema", { type: "" });
  check("  an unknown type is bad_type with the nearest, an empty one too with the list", badType?.code === "bad_type" && badType.hint.includes("'video'") && noType?.code === "bad_type" && noType.hint.includes("video"), { badType, noType });

  const same: [string[], string, Record<string, unknown>][] = [
    [["ops"], "ops_reference", {}], [["ops", "trim_clip", "split_clip"], "ops_reference", { names: ["trim_clip", "split_clip"] }], [["ops", "--search", "cut silence"], "ops_reference", { search: "cut silence" }],
    [["ops", "split_clp"], "ops_reference", { names: ["split_clp"] }], [["ops", "--search", "  "], "ops_reference", { search: "  " }],
    [["schema"], "timeline_schema", {}], [["schema", "audio"], "timeline_schema", { type: "audio" }], [["schema", "vidoe"], "timeline_schema", { type: "vidoe" }],
  ];
  const differ: unknown[] = [];
  for (const [args, tool, input] of same) { const c = runCli(args, { author: undefined, env }).json, m = await reply(tool, input); if (JSON.stringify(c) !== JSON.stringify(m)) differ.push({ args, cli: c, mcp: m }); }
  check("the CLI's ops and schema print what the MCP tools return, refusals included", differ.length === 0, differ);
}
for (const [label, v] of [["version+1", V + 1], ["no version", undefined]] as const) {
  const d = join(tmp, `ver-${label.replace(/\W/g, "")}`);
  await call("create_project", { path: d, preset: "youtube" });
  const t = JSON.parse(readFileSync(join(d, "project.json"), "utf8"));
  if (v === undefined) delete t.version; else t.version = v;
  writeFileSync(join(d, "project.json"), JSON.stringify(t, null, 2));
  const before = readFileSync(join(d, "project.json"), "utf8");
  for (const [tool, args] of [["validate", {}], ["project_info", {}], ["apply_ops", { revision: 0, ops: [{ op: "add_marker", t: 1 }] }], ["undo", { revision: 0 }], ["render", { draft: true }]] as const) { // 0: d is a new project, only its version was changed
    const r = await call(tool, { project: d, ...args });
    check(`${label}: ${tool} -> bad_version with a hint naming both versions`, r.json.ok === false && r.json.error.code === "bad_version" && r.json.error.hint.includes(String(V)) && r.json.error.hint.includes(String(v ?? "missing")), r.json);
  }
  check(`${label}: project.json is byte-identical`, readFileSync(join(d, "project.json"), "utf8") === before, "rewritten");
}
{
  const d = join(tmp, "replace-version");
  await call("create_project", { path: d, preset: "youtube" });
  const before = readFileSync(join(d, "project.json"), "utf8");
  for (const [label, v] of [["version+1", V + 1], ["no version", undefined]] as const) for (const dry_run of [true, false]) {
    const t = JSON.parse(before); if (v === undefined) delete t.version; else t.version = v;
    const r = await call("apply_ops", { project: d, dry_run, revision: 0, ops: [{ op: "replace_timeline", timeline: t }] }); // d is a new project
    check(`apply_ops replace_timeline ${label}${dry_run ? " (dry run)" : ""} -> bad_version about the op input`,
      r.json.ok === false && r.json.error.code === "bad_version" && /op input/.test(r.json.error.message) && r.json.error.hint.includes(`"version": ${V}`), r.json);
  }
  check("replace_timeline: project.json is byte-identical", readFileSync(join(d, "project.json"), "utf8") === before, "rewritten");
}
// allow_download reaches the face-model download (analyze_subject and prepare). This server runs with a stub fetch loaded by --preload
// (the test's own file): every download attempt is recorded and answered 404, so nothing touches the network. uv is a stand-in (AGENTCUT_UV)
// that records any run: the gate and the download come before the helper, so it never runs, and the rows do not depend on a uv on the host.
if (process.env.AGENTCUT_MCP) console.log("  - allow_download pass-through skipped: a compiled server takes no --preload");
else {
  const { existsSync } = await import("node:fs");
  const { FACE_MODEL } = await import("../src/vision.ts");
  const fetchLog = join(tmp, "mcp-fetch.log"), stub = join(tmp, "mcp-fetch-stub.ts"), uv2 = fakePath(join(tmp, "mcp-uv-unused")), uv2Ran = join(tmp, "mcp-uv-unused.ran");
  writeFileSync(stub, `import { appendFileSync } from "node:fs";\nglobalThis.fetch = (async (u: unknown) => { appendFileSync(${JSON.stringify(fetchLog)}, String(u) + "\\n"); return new Response("no", { status: 404 }); }) as typeof fetch;\n`);
  writeFake(uv2, `(await import("node:fs")).writeFileSync(${JSON.stringify(uv2Ran)}, ""); process.exit(1);\n`);
  const fetched = () => { try { return readFileSync(fetchLog, "utf8").split("\n").filter(Boolean); } catch { return []; } };
  const c2 = new Client({ name: "agentcut-test-2", version: "1" });
  await c2.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", "--preload", stub, MCP_TS], env: { ...env, AGENTCUT_UV: uv2 } }));
  const call2 = callOn(c2);
  const D = join(tmp, "dl");
  await call2("create_project", { path: D, preset: "reels" });
  await writeLatest(call2, "apply_ops", { ops: [{ op: "add_clip", track: "main", src: join(tmp, "a.mp4"), duration: 3 }, { op: "auto_reframe", id: "vid1" }] });
  const code = (r: any) => r.json?.error?.code ?? r.json?.status;
  const s0 = await call2("analyze_subject", { path: join(tmp, "a.mp4"), fps: 2 }), p0 = await call2("prepare", { wait_seconds: 20 });
  check("MCP analyze_subject and prepare without allow_download: model_not_cached, nothing fetched", code(s0) === "model_not_cached" && p0.json.error?.code === "model_not_cached" && fetched().length === 0, { s0: s0.json, p0: p0.json, fetched: fetched() });
  const s1 = await call2("analyze_subject", { path: join(tmp, "a.mp4"), fps: 2, allow_download: true }), n1 = fetched().length;
  const p1 = await call2("prepare", { allow_download: true, wait_seconds: 20 });
  check("MCP analyze_subject with allow_download reaches the face-model download (stub 404 -> model_download_failed)", code(s1) === "model_download_failed" && n1 === 1 && fetched()[0] === FACE_MODEL.url, { s1: s1.json, fetched: fetched() });
  check("MCP prepare with allow_download reaches the same download", p1.json.error?.code === "model_download_failed" && fetched().length === 2 && fetched()[1] === FACE_MODEL.url && !existsSync(uv2Ran), { p1: p1.json, fetched: fetched(), uvRan: existsSync(uv2Ran) });
  await c2.close();
}
// analyze_subject caches in the project (the project arg, else the one the server remembers) and in the user cache with none; auto_reframe then reuses
// the project's result. This server runs a stand-in for uv (AGENTCUT_UV) that answers every subject job with a fixed track, so no real helper runs.
{
  const { readdirSync, mkdirSync } = await import("node:fs");
  const { FACE_MODEL } = await import("../src/vision.ts");
  const cache3 = join(tmp, "cache3"), uv = fakePath(join(tmp, "mcp-fake-uv")), uvLog = join(tmp, "mcp-fake-uv.log");
  writeFake(uv, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const job = JSON.parse(process.argv.at(-1)), n = job.fps ? Math.max(2, Math.round((job.duration ?? 4) * job.fps)) : 1;
appendFileSync(${JSON.stringify(uvLog)}, job.cmd + "\\n");
process.stdout.write(JSON.stringify({ samples: Array.from({ length: n }, (_, i) => ({ t: +((job.start ?? 0) + i / (job.fps ?? 6)).toFixed(4), x: 0.5, y: 0.5, kind: "saliency", score: 0.5 })) }));
`);
  mkdirSync(join(cache3, "models", FACE_MODEL.name), { recursive: true });
  writeFileSync(join(cache3, "models", FACE_MODEL.name, `${FACE_MODEL.name}.onnx`), "");
  const env3: Record<string, string | undefined> = { ...env, AGENTCUT_CACHE: cache3, AGENTCUT_UV: uv };
  delete env3.AGENTCUT_PROJECT;
  const c3 = new Client({ name: "agentcut-test-3", version: "1" });
  await c3.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: env3 as Record<string, string> }));
  const call3 = callOn(c3), runs = () => { try { return readFileSync(uvLog, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  const subj = (dir: string) => { try { return readdirSync(dir).filter((f) => f.startsWith("subject-")); } catch { return []; } };
  const userVision = join(cache3, "vision"), pcache = (d: string) => join(d, ".agentcut", "cache"), a4 = join(tmp, "a.mp4");
  const n0 = await call3("analyze_subject", { path: a4 });
  check("MCP analyze_subject with no project open: ok, cached in the user cache",
    n0.json.ok === true && n0.json.cached === false && runs() === 1 && subj(userVision).length === 1, n0.json);
  const D3 = join(tmp, "subj3"), D4 = join(tmp, "subj4");
  await call3("create_project", { path: D3, preset: "reels" });
  await writeLatest(call3, "apply_ops", { ops: [{ op: "add_clip", track: "main", src: a4 }] });
  const n1 = await call3("analyze_subject", { path: a4 });
  check("MCP analyze_subject with a remembered project: cached in that project, not read from or written to the user cache",
    n1.json.ok === true && n1.json.cached === false && runs() === 2 && subj(pcache(D3)).length === 1 && subj(userVision).length === 1, n1.json);
  const rf = await writeLatest(call3, "apply_ops", { ops: [{ op: "auto_reframe", id: "vid1" }] });
  check("MCP auto_reframe on the whole clip reuses it: applied at once, no pending, helper not run", rf.json.ok === true && !rf.json.results[0].pending && runs() === 2, rf.json);
  await call3("create_project", { path: D4, preset: "reels" });
  await call3("open_project", { path: D3 });
  const n2 = await call3("analyze_subject", { path: a4, fps: 5, project: D4 });
  check("MCP analyze_subject with a project arg: cached in that project, not the remembered one",
    n2.json.ok === true && n2.json.cached === false && runs() === 3 && subj(pcache(D4)).length === 1 && subj(pcache(D3)).length === 1 && subj(userVision).length === 1, n2.json);
  const n3 = await call3("analyze_subject", { path: a4, project: join(tmp, "no-such-project") });
  check("MCP analyze_subject with a project arg that is not a project -> no_project, helper not run", n3.json.ok === false && n3.json.error.code === "no_project" && runs() === 3, n3.json);
  const kept = subj(pcache(D3)).length, sd = await call3("cache", { action: "prune", area: "shared", dry_run: true, project: D3 }), there = subj(userVision).length, sr = await call3("cache", { action: "prune", area: "shared", project: D3 });
  check("MCP cache prune area=shared: the dry run names the analysis made with no project open, the cleanup removes it; the projects' own stay",
    sd.json.ok === true && sd.json.dry_run === true && sd.json.removed.files === 1 && there === 1 && sr.json.ok === true && JSON.stringify(sr.json.files) === JSON.stringify(sd.json.files) && subj(userVision).length === 0 && subj(pcache(D3)).length === kept && kept > 0, { sd: sd.json, sr: sr.json });
  await c3.close();
}
// A-14/A-40/A-39: the remembered project, job errors, view_image, create_project height, schema bounds
{
  const env5: Record<string, string | undefined> = { ...env }; delete env5.AGENTCUT_PROJECT;
  const c5 = new Client({ name: "agentcut-test-5", version: "1" });
  await c5.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: env5 as Record<string, string> }));
  const call5 = callOn(c5), A = join(tmp, "rem-a"), B = join(tmp, "rem-b"), rev = (d: string) => JSON.parse(readFileSync(join(d, "project.json"), "utf8")).revision;
  await call5("create_project", { path: A, preset: "youtube" });
  await call5("create_project", { path: B, preset: "youtube" });
  await call5("open_project", { path: A });
  await call5("project_info", { project: B });
  const rb = rev(B);
  await writeLatest(call5, "apply_ops", { ops: [{ op: "add_marker", t: 1 }] });
  check("a project arg on another tool does not change the remembered project", rev(A) === 1 && rev(B) === rb, { a: rev(A), b: rb });
  const bo = await call5("open_project", { path: join(tmp, "no-such-project") });
  await writeLatest(call5, "apply_ops", { ops: [{ op: "add_marker", t: 2 }] });
  check("a failed open_project keeps the remembered project", bo.json.ok === false && rev(A) === 2 && rev(B) === rb, { bo: bo.json, a: rev(A) });

  const errsBefore: any[] = (await call5("feedback_summary", {})).json.errors; // other rows of this suite log errors into the same home: the row below counts the change
  const bad5 = await call5("render", { project: A, draft: true, output: join(tmp, "no-such-dir", "x.xyz"), wait_seconds: 30 });
  check("a failed job is an error result", bad5.json.status === "failed" && bad5.json.ok === false && bad5.r.isError === true, { json: bad5.json, isError: bad5.r.isError });
  // reading or cancelling a failed job describes it; the job's error is logged once, where the job ended, as a job event (the calls that
  // started or read it are ok calls, so they add neither a second error nor a second call of that command)
  const events = () => readFileSync(join(tmp, "home", "feedback", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ofJob = () => events().filter((e) => e.ok === false && e.code === bad5.json.error.code && ["render", "render_status", "cancel_job"].includes(e.cmd));
  const before = ofJob();
  for (let i = 0; i < 2; i++) { await call5("render_status", { job_id: bad5.json.job_id, wait_seconds: 0 }); await call5("cancel_job", { job_id: bad5.json.job_id }); }
  check("a failed job's error is logged once: the render call that waited on it, two render_status polls and two cancel_job calls add no second event", before.length === 1 && ofJob().length === 1, ofJob());
  const errCode = bad5.json.error.code, errNow = (await call5("feedback_summary", {})).json.errors.find((x: any) => x.code === errCode);
  const sumJob = { added: (errNow?.count ?? 0) - (errsBefore.find((x) => x.code === errCode)?.count ?? 0), cmds: errNow?.cmds ?? [] };
  check("  that one event is a job event, not a second render call, and the feedback summary counts the error once", ofJob()[0].type === "job" && ofJob()[0].cmd === "render" && sumJob.added === 1 && sumJob.cmds.includes("render"), { ev: ofJob(), sumJob });
  // a failed job is an error event for the summary's error rate and naming misses, though it is not a second call
  const calls0 = events().filter((e) => e.type === "call"), fails0 = calls0.filter((e) => !e.ok).length + events().filter((e) => e.type === "job").length;
  const rate0 = (await call5("feedback_summary", {})).json.error_rate;
  check("the feedback summary's error rate counts the failed job (not only failed calls)", fails0 > calls0.filter((e) => !e.ok).length && rate0 === +(fails0 / calls0.length).toFixed(3), { rate0, fails0, calls: calls0.length });
  writeFileSync(join(tmp, "home", "feedback", "events.jsonl"), events().concat([1, 2].map(() => ({ t: new Date().toISOString(), type: "job", src: "mcp", cmd: "render", ms: 5, ok: false, code: "bad_font", msg: "font 'Nopefont' not found", misses: [{ kind: "font", guess: "Nopefont", suggestion: "Arial" }] }))).map((e) => JSON.stringify(e)).join("\n") + "\n");
  const sumMiss = (await call5("feedback_summary", {})).json;
  check("  and a failed job's guessed names feed the naming misses", sumMiss.naming_misses.some((m: any) => m.guess === "Nopefont" && m.count === 2), sumMiss.naming_misses);
  const ghost = await call5("render_status", { job_id: "no-such-job", wait_seconds: 0 }), ghostCancel = await call5("cancel_job", { job_id: "no-such-job" });
  const ghostCalls = readFileSync(join(tmp, "home", "feedback", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "call" && e.ok === false && e.code === "not_found" && /no job no-such-job/.test(e.msg));
  check("an unknown job id is still an error and is logged each time", ghost.json.error.code === "not_found" && ghostCancel.json.error.code === "not_found" && ghostCalls.map((e) => e.cmd).sort().join() === "cancel_job,render_status", ghostCalls);

  const txt = join(tmp, "note.txt"); writeFileSync(txt, "not a picture");
  const vi = await call5("view_image", { path: txt }), vm = await call5("view_image", { path: join(tmp, "missing.png") }), vd = await call5("view_image", { path: tmp + ".png" });
  check("view_image refuses a non-image file", vi.json?.ok === false && vi.json.error.code === "bad_request" && vi.images.length === 0, [vi.json, vi.images.length]);
  const named = join(tmp, "note.constructor"); writeFileSync(named, "not a picture");
  const vn = await call5("view_image", { path: named });
  check("view_image refuses a file whose extension is a prototype member name", vn.json?.ok === false && vn.json.error.code === "bad_request" && vn.images.length === 0, [vn.json, vn.images.length]);
  check("view_image of a missing file -> not_found", vm.json?.ok === false && vm.json.error.code === "not_found" && vd.json?.error?.code === "not_found", [vm.json ?? vm.r, vd.json ?? vd.r]);
  const vp = await call5("view_image", { path: join(tmp, "p.png") });
  check("view_image still returns a picture", vp.images.length === 1, vp.json ?? vp.r);
  const huge = join(tmp, "huge.png");
  writeFileSync(huge, ""); truncateSync(huge, 26 * 1024 * 1024);
  const vh = await call5("view_image", { path: huge });
  rmSync(huge, { force: true });
  check("view_image refuses an image larger than 25 MiB", vh.json?.ok === false && vh.json.error?.code === "bad_request" && /too large/.test(vh.json.error?.message ?? ""), vh.json ?? vh.r);

  const H = join(tmp, "height-only"), ho = await call5("create_project", { path: H, preset: "reels", height: 500 });
  check("create_project with a preset and only a height keeps the preset's width", ho.json.ok && ho.json.settings.height === 500 && ho.json.settings.width === 1080, ho.json.settings);

  // only the SDK's own input validation counts (an error result or a protocol error, code -32602 "Input validation error"); an api bad_value answer would pass with the schema bound deleted
  const rejected = async (name: string, args: Record<string, unknown>) => {
    try { const r = await call5(name, args); return r.r.isError === true && /-32602|Input validation error/.test(String(r.json?.error?.message ?? r.json)); }
    catch (e: any) { return e?.code === -32602; }
  };
  await call5("open_project", { path: A });
  for (const [name, args] of [["preview_frame", { t: 0, scale: 1e6 }], ["preview_frame", { t: 0, scale: 0 }], ["render", { scale: 1e6 }], ["contact_sheet", { count: 1e6 }], ["contact_sheet", { count: 0 }],
    ["contact_sheet", { times: Array.from({ length: 65 }, () => 0) }], ["contact_sheet", { times: [-1] }], ["contact_sheet", { every: 0 }]] as const)
    check(`${name} ${JSON.stringify(args).slice(0, 40)} is refused at the schema`, await rejected(name, args as Record<string, unknown>), args);
  for (const steps of [0, -1, 1.5]) check(`undo steps ${steps} is bad_value over MCP`, (await call5("undo", { steps, revision: 0 }).catch(() => ({ json: undefined }))).json?.error?.code === "bad_value", steps);
  await writeLatest(call5, "apply_ops", { ops: [{ op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2 }] }); // a sheet needs a timeline with a duration
  const cs = await call5("contact_sheet", { count: 4, times: [0, 0.5] });
  check("contact_sheet within the bounds still works", cs.images.length === 1, cs.json ?? cs.r);
  await c5.close();
}
// transcribe model/start/end and the tts tool, against fake engines on PATH (no real ASR or TTS runs)
{
  const { existsSync } = await import("node:fs");
  const bin = join(tmp, "engine-bin"), model = join(tmp, "fake.bin"), say = process.platform === "darwin";
  writeFileSync(model, ""); // the engine is a stand-in, but the model path is checked
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=5", join(tmp, "talk.wav")]);
  fakeBin(bin, "whisper-cli", `${ARGS}if (after("-m")) fs.writeFileSync(${JSON.stringify(join(tmp, "asr.model"))}, after("-m") + "\\n");
if (after("-of")) fs.writeFileSync(after("-of") + ".json", ${JSON.stringify('{"result":{"language":"vi"},"transcription":[{"text":" Hi","offsets":{"from":200,"to":500}}]}')});`);
  // this platform's speech engine writes talk.wav (say and espeak-ng: after -o / -w; the PowerShell SAPI script: to AGENTCUT_SAPI_OUT)
  const [speaker, outFlag] = say ? ["say", "-o"] : process.platform === "win32" ? ["powershell", ""] : ["espeak-ng", "-w"];
  fakeBin(bin, speaker, `${ARGS}${say ? `if (args[0] === "-v" && args[1] === "?") { process.stdout.write("Linh                vi_VN    # Xin chào\\n"); process.exit(0); }\n` : ""}const out = process.env.AGENTCUT_SAPI_OUT || after(${JSON.stringify(outFlag)});
if (out) fs.copyFileSync(${JSON.stringify(join(tmp, "talk.wav"))}, out);`);
  const env6: Record<string, string | undefined> = { ...env, PATH: `${bin}${delimiter}${process.env.PATH}` }; delete env6.AGENTCUT_PROJECT; delete env6.AGENTCUT_WHISPER_MODEL;
  const c6 = new Client({ name: "agentcut-test-6", version: "1" });
  await c6.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: env6 as Record<string, string> }));
  const call6 = callOn(c6), TP = join(tmp, "tts-proj");
  const tr = await call6("transcribe", { path: join(tmp, "talk.wav"), language: "vi", model, start: 1, end: 2 });
  check("transcribe: the model reaches the engine and the range shifts the word times", tr.json.ok === true && readFileSync(join(tmp, "asr.model"), "utf8").trim() === model && tr.json.words[0].start === 1.2 && tr.json.words[0].end === 1.5, tr.json);
  const half = await call6("transcribe", { path: join(tmp, "talk.wav"), model, start: 1 });
  check("transcribe: start alone runs to the media's end", half.json.ok === true && half.json.words[0].start === 1.2, half.json);
  const bad = await Promise.all([{ start: 2, end: 1 }, { start: 9 }].map((r) => call6("transcribe", { path: join(tmp, "talk.wav"), model, ...r })));
  check("transcribe: end <= start and a start past the media's end are bad_value", bad.every((b) => b.json.ok === false && b.json.error.code === "bad_value"), bad.map((b) => b.json));
  await call6("create_project", { path: TP, preset: "youtube" });
  const names = (await c6.listTools()).tools.map((t) => t.name);
  check("tts is listed", names.includes("tts"), names);
  const own = await call6("tts", { text: "hello", output: join(TP, "project.json") });
  check("tts refuses the project's own file", own.json.ok === false && own.json.error.code === "output_is_source", own.json);
  const rates = await Promise.all([0, -3].map((rate) => call6("tts", { text: "hello", output: join(tmp, "r.wav"), rate })));
  check("tts: a rate that is not positive is bad_value", rates.every((r) => r.json.ok === false && r.json.error.code === "bad_value"), rates.map((r) => r.json));
  if (say) {
    const nv = await call6("tts", { text: "hello", output: join(tmp, "nv.wav"), voice: "Lihn" });
    check("tts: an unknown system voice is bad_voice, and its hint names the voices listing of both surfaces as one sentence", nv.json.ok === false && nv.json.error.code === "bad_voice" && /list_voices/.test(nv.json.error.hint) && /agentcut voices/.test(nv.json.error.hint) && !/\)\s*\(/.test(nv.json.error.hint), nv.json);
  }
  const out = join(TP, "media", "v.wav"), sp = await call6("tts", { text: "Hello there. Bye.", output: out, rate: 175 });
  check("tts writes the file and reports it", sp.json.ok === true && existsSync(out) && sp.json.path === out && sp.json.duration > 4 && sp.json.sentences.length === 2, sp.json);
  await c6.close();
}
// a client's cancel and the server's stop each end a tool call's ffmpeg child: a stand-in ffmpeg records its pid and waits 60 s
{
  const bin = join(tmp, "stall-bin"), pidFile = join(tmp, "stall.pid");
  const real = realBin("ffmpeg");
  const stall = (key: string) => fakeBin(bin, "ffmpeg", `${ARGS}if (args[0] === "-version") process.exit(0);
if (args.join(" ").includes(${JSON.stringify(key)})) await hold(${JSON.stringify(pidFile)});
${passThrough(real)}`);
  const stallEnv = { ...env, PATH: bin + delimiter + process.env.PATH, AGENTCUT_WHISPER_MODEL: join(tmp, "fake.bin") }; // an engine and a model, so a transcription reaches its extraction (the engine is never started)
  fakeBin(bin, "whisper-cli", "process.exit(0);");
  const waitPid = async () => { await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0, 10_000); return existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) || 0 : 0; };
  // the stand-in sleeps 60 s, so a child gone within 5 s shows the server stopped it
  const stopped = async (pid: number) => { const ok = pid > 0 && (await until(() => !isAlive(pid), 5000)); if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL"); return ok; };
  // transcribe, analyze_silence, tts and apply_ops add_captions transcribe= reach ffmpeg first: tts through a stand-in speech engine that writes talk.wav
  const [speaker, outFlag] = process.platform === "darwin" ? ["say", "-o"] : process.platform === "win32" ? ["powershell", ""] : ["espeak-ng", "-w"];
  fakeBin(bin, speaker, `${ARGS}const out = process.env.AGENTCUT_SAPI_OUT || after(${JSON.stringify(outFlag)});
if (out) fs.copyFileSync(${JSON.stringify(join(tmp, "talk.wav"))}, out);`);
  const SP = join(tmp, "stall-proj");
  await call("create_project", { path: SP, preset: "youtube" });
  const SC = join(tmp, "stall-scopes"); // scopes renders a frame, so the timeline needs a duration
  await call("create_project", { path: SC, preset: "youtube" });
  await writeLatest(call, "apply_ops", { project: SC, ops: [{ op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2 }] });
  const SM = join(tmp, "stall-music"); // review beats="music" reads the music track's beats
  await call("create_project", { path: SM, preset: "youtube" });
  await writeLatest(call, "apply_ops", { project: SM, ops: [{ op: "add_clip", track: "music", src: join(tmp, "talk.wav"), duration: 2 }] });
  const stalls = [["audio_check", { source: join(tmp, "talk.wav") }, "pcm_s16le"], ["analyze_scenes", { path: join(tmp, "a.mp4") }, "scene"], ["measure_loudness", { path: join(tmp, "talk.wav") }, "ebur128"],
    ["transcribe", { path: join(tmp, "talk.wav") }, "-ar 16000"], ["analyze_silence", { path: join(tmp, "talk.wav") }, "silencedetect"], ["tts", { text: "Hello there.", output: join(tmp, "stall-tts.wav") }, "p0.wav"],
    ["apply_ops", { project: SP, revision: 0, ops: [{ op: "add_captions", transcribe: join(tmp, "talk.wav") }] }, "-ar 16000"], // SP is a new project, and neither cancelled call saves
    ["scopes", { project: SC, t: 0.2 }, "signalstats"], ["analyze_beats", { path: join(tmp, "talk.wav") }, "-f f32le"], ["review", { project: SM, beats: "music" }, "-f f32le"],
    ["apply_ops", { project: SP, revision: 0, ops: [{ op: "snap_to_beats", track: "main", beats: join(tmp, "talk.wav") }] }, "-f f32le"]] as const;
  for (const [tool, args, key] of stalls) {
    stall(key);
    rmSync(pidFile, { force: true });
    const saved = tool === "apply_ops" ? readFileSync(join(SP, "project.json"), "utf8") : ""; // both apply_ops rows use SP
    const c = new Client({ name: "agentcut-test-cancel", version: "1" });
    await c.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: stallEnv }));
    const ac = new AbortController();
    const pending = c.callTool({ name: tool, arguments: args }, undefined, { signal: ac.signal }).then(() => null, (e) => e);
    const pid = await waitPid();
    ac.abort();
    await pending;
    const gone = await stopped(pid);
    const after = await callOn(c)("guide");
    check(`a client cancel during ${tool} stops its ffmpeg child within 5 s and the server keeps serving`, gone && String(after.json).includes("Mental model"), { pid, gone });
    if (tool === "apply_ops") check("a cancelled apply_ops saved nothing: project.json is unchanged and media/ is empty", readFileSync(join(SP, "project.json"), "utf8") === saved && readdirSync(join(SP, "media")).length === 0, { media: readdirSync(join(SP, "media")) });
    await c.close();
  }
  { // a cancelled add_voiceover leaves no speech folder behind (agentcut-vo-* holds the call's synthesized speech, agentcut-tts-* the synthesis itself)
    const SV = join(tmp, "stall-vo"), ownTmp = mkdtempSync(join(tmp, "own-tmp-")), mine = () => readdirSync(ownTmp).filter((n) => /^agentcut-(vo|tts)-/.test(n)); // the server's own temp dir: another run's folders are not this call's
    await call("create_project", { path: SV, preset: "youtube" });
    stall("p0.wav");
    rmSync(pidFile, { force: true });
    const c = new Client({ name: "agentcut-test-cancel", version: "1" });
    await c.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: { ...stallEnv, TMPDIR: ownTmp } }));
    const ac = new AbortController();
    const pending = c.callTool({ name: "apply_ops", arguments: { project: SV, revision: 0, ops: [{ op: "add_voiceover", text: "Hello there." }] } }, undefined, { signal: ac.signal }).then(() => null, (e) => e);
    const pid = await waitPid();
    ac.abort();
    await pending;
    const gone = await stopped(pid), clean = await until(() => mine().length === 0, 3000);
    check("a client cancel during apply_ops add_voiceover stops its ffmpeg child, leaves no speech folder in the temp dir and saves nothing", gone && clean && readdirSync(join(SV, "media")).length === 0,
      { pid, gone, left: mine() });
    await c.close();
  }
  for (const [tool, args, key] of stalls) {
    stall(key);
    rmSync(pidFile, { force: true });
    const child = spawn(cmd[0], cmd.slice(1), { env: stallEnv, stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    const st = { exit: null as { code: number | null; at: number } | null, reply: null as any };
    child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); if (m.id === 2) st.reply = m; } } });
    child.on("exit", (code) => { st.exit = { code, at: performance.now() }; });
    const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agentcut-test-stop", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: tool, arguments: args } });
    const pid = await waitPid();
    const t1 = performance.now();
    child.stdin.end();
    await until(() => st.exit, 10_000);
    const gone = await stopped(pid);
    const body = st.reply ? JSON.parse(st.reply.result.content[0].text) : null;
    check(`stdin end during ${tool} answers it as aborted, stops its ffmpeg child, and the server exits 0 within 3 s`,
      gone && body?.ok === false && body.error.code === "aborted" && st.exit?.code === 0 && st.exit.at - t1 < 3000, { pid, gone, body, exit: st.exit, ms: st.exit ? st.exit.at - t1 : null });
    if (!st.exit) child.kill("SIGKILL");
  }
}
{ // every history-writing tool needs the revision; create_project returns the first one
  const RQ = join(tmp, "rev-required"), made = await call("create_project", { path: RQ, preset: "youtube" });
  check("create_project returns revision 0", made.json.ok && made.json.revision === 0, made.json);
  const first = await call("apply_ops", { project: RQ, ops: [{ op: "add_marker", t: 1 }], revision: made.json.revision });
  const file = () => readFileSync(join(RQ, "project.json"), "utf8"), before = file();
  for (const [tool, args] of [["apply_ops", { ops: [{ op: "add_marker", t: 2 }] }], ["undo", {}], ["redo", {}]] as const) {
    const r = await call(tool, { project: RQ, ...args });
    check(`${tool} with no revision is missing_revision with a hint, and nothing changes`, r.json.ok === false && r.json.error.code === "missing_revision" && /project_info/.test(r.json.error.hint) && file() === before, r.json);
  }
  // motion compositions: found in capabilities and the ops list, added and edited with a revision, one undo each, refused on a locked track, stale revision is a conflict
  {
    const caps: any = (await call("capabilities")).json, comp = caps.compositions;
    check("capabilities lists the compositions with their params, and add_composition / update_composition are ops",
      ["kinetic_title", "photo_reveal", "lower_third"].every((n) => comp[n]?.params && comp[n].doc) && comp.kinetic_title.params.text.required === true && caps.ops.includes("add_composition") && caps.ops.includes("update_composition"), Object.keys(comp));
    const MP = join(tmp, "motion-mcp"), mk: any = await call("create_project", { path: MP, preset: "reels" });
    const add = await call("apply_ops", { project: MP, revision: mk.json.revision, ops: [{ op: "add_composition", name: "lower_third", id: "lt", at: 1, params: { name: "Nguyễn Thị Hương", role: "Huấn luyện viên" } }] });
    check("add_composition through apply_ops adds one compound with its layers", add.json.ok === true && add.json.revision === mk.json.revision + 1, add.json);
    const edit = await call("apply_ops", { project: MP, revision: add.json.revision, ops: [{ op: "update_composition", id: "lt", params: { role: "Đạo diễn" } }] });
    const stale = await call("apply_ops", { project: MP, revision: add.json.revision, ops: [{ op: "update_composition", id: "lt", params: { role: "Khác" } }] });
    check("  a second edit at the revision before the first is a conflict and changes nothing", edit.json.ok === true && stale.json.error?.code === "conflict" && !readFileSync(join(MP, "project.json"), "utf8").includes("Khác"), stale.json);
    await call("apply_ops", { project: MP, revision: edit.json.revision, ops: [{ op: "update_track", id: "text", set: { locked: true } }] });
    const lock = await writeLatest(call, "apply_ops", { project: MP, ops: [{ op: "update_composition", id: "lt", params: { role: "Locked" } }] });
    check("  a locked track refuses the edit", lock.json.error?.code === "locked", lock.json);
    await writeLatest(call, "apply_ops", { project: MP, ops: [{ op: "update_track", id: "text", set: { locked: false } }] });
    const un = await writeLatest(call, "undo", { project: MP, steps: 2 });
    check("  undo takes the edit back, then the unlock; the composition stays with the first role", un.json.ok !== false && readFileSync(join(MP, "project.json"), "utf8").includes("Đạo diễn") === true, un.json);
  }
  const dry = await call("apply_ops", { project: RQ, ops: [{ op: "add_marker", t: 2 }], dry_run: true });
  check("a dry run needs no revision", dry.json.ok === true && dry.json.dry_run === true && file() === before, dry.json);
  const stale = await call("apply_ops", { project: RQ, ops: [{ op: "add_marker", t: 2 }], revision: made.json.revision });
  check("a stale revision is a conflict that names the client that changed the project", stale.json.error?.code === "conflict" && stale.json.error.message.includes('"agentcut-test" add_marker') && file() === before, stale.json);
  const back = await call("undo", { project: RQ, revision: first.json.revision });
  check("undo with the revision of the last result undoes", back.json.ok === true && back.json.revision === first.json.revision + 1, back.json);
}
{ // AGENTCUT_LOCK_PROJECT=1 confines MCP calls to the open project
  const LP = join(tmp, "locked-proj");
  await call("create_project", { path: LP, preset: "square" });
  const cLocked = new Client({ name: "agentcut-locked-test", version: "1" });
  await cLocked.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: { ...env, AGENTCUT_PROJECT: LP, AGENTCUT_LOCK_PROJECT: "1" } }));
  const callL = callOn(cLocked);
  const lc = await callL("create_project", { path: join(tmp, "other-create") });
  const lo = await callL("open_project", { path: join(tmp, "p") });
  const lp = await callL("project_info", { project: join(tmp, "p") });
  const lv = await callL("view_image", { path: join(tmp, "p.png") });
  const le = await callL("export_timeline", { output: join(tmp, "escape.fcpxml") });
  const li = await callL("project_info", {});
  check("AGENTCUT_LOCK_PROJECT=1 disables create/open, refuses other projects and outside view_image/export, allows locked project",
    lc.json.error?.code === "forbidden" && lo.json.error?.code === "forbidden" && lp.json.error?.code === "forbidden"
    && lv.json.error?.code === "forbidden" && le.json.error?.code === "forbidden" && li.json.ok === true,
    { lc: lc.json.error?.code, lo: lo.json.error?.code, lp: lp.json.error?.code, lv: lv.json.error?.code, le: le.json.error?.code, li: li.json.ok });
  const lf = await callL("import_files", { paths: [join(tmp, "p.png")], plan_only: true });
  check("locked MCP import_files refuses paths outside the project (even a plan)", lf.json.error?.code === "forbidden", lf.json);
  const lrev = (await callL("project_info", {})).json.revision;
  const lpo = await callL("package_project", { output: join(tmp, "locked-pkg"), revision: lrev });
  const lpi = await callL("package_project", { output: join(LP, "renders", "pkg"), revision: lrev });
  check("locked MCP package_project refuses a folder outside the project and writes one under its renders/", lpo.json.error?.code === "forbidden" && !existsSync(join(tmp, "locked-pkg"))
    && lpi.json.ok && existsSync(join(LP, "renders", "pkg", "project.json")), { lpo: lpo.json, lpi: lpi.json });
  const lsh = await callL("make_shorts", { picks: [{ start: 0, end: 1 }], output: join(tmp, "locked-shorts") });
  check("locked MCP make_shorts refuses a folder outside the project", lsh.json.error?.code === "forbidden" && !existsSync(join(tmp, "locked-shorts")), lsh.json);
  { // every tool that takes a file or folder to write (output / out) refuses one outside the project, before it writes anything; a text that would move gives suggest_layout a picture to write
    await callL("apply_ops", { revision: lrev, ops: [{ op: "add_clip", track: "main", type: "color", color: "#334455", duration: 2 }, { op: "add_clip", track: "text", text: "TOP", at: 0, duration: 2, position: "top" }] });
    const OUTSIDE = join(tmp, "locked-writes"), rev = (await callL("project_info", {})).json.revision;
    const extra: Record<string, Record<string, unknown>> = { suggest_layout: { preview: true, protect: [{ region: [0, 0, 1, 0.5] }] }, render: { wait_seconds: 30 }, package_project: { revision: rev } };
    const fill = (s: any) => (s?.enum ? s.enum[0] : s?.type === "string" ? "x" : s?.type === "number" || s?.type === "integer" ? 0 : s?.type === "boolean" ? false : s?.type === "array" ? [] : {});
    const writers = (await cLocked.listTools()).tools.flatMap((t: any) => ["output", "out"].filter((k) => k in (t.inputSchema.properties ?? {})).map((k) => ({ t, k })));
    const tried = await Promise.all(writers.map(async ({ t, k }) => ({ name: t.name, r: await callL(t.name, { ...Object.fromEntries((t.inputSchema.required ?? []).map((f: string) => [f, fill(t.inputSchema.properties[f])])), ...extra[t.name], [k]: join(OUTSIDE, t.name) }) })));
    const inside = await callL("suggest_layout", { ...extra.suggest_layout, out: join(LP, "previews", "layout-in") });
    check("locked MCP: every tool with an output path (render, tts, exports, package, suggest_layout previews) refuses one outside the project and writes nothing there; suggest_layout still writes inside",
      ["render", "tts", "export_timeline", "export_captions", "package_project", "make_shorts", "suggest_layout"].every((n) => tried.some((x) => x.name === n)) && tried.every((x) => x.r.json?.error?.code === "forbidden") && !existsSync(OUTSIDE)
      && inside.json.ok === true && inside.json.previews?.length === 1 && existsSync(inside.json.previews[0].image), { tried: tried.map((x) => [x.name, x.r.json?.error?.code ?? x.r.json?.ok]), outside: existsSync(OUTSIDE), inside: inside.json });
  }
  if (process.platform !== "win32") { // the path the lock checks is the path read or written: a link inside the project that leads out, then "..", or a dangling link
    const OUT = join(tmp, "locked-outside");
    mkdirSync(join(OUT, "deep"), { recursive: true });
    writeFileSync(join(OUT, "secret.png"), readFileSync(join(tmp, "p.png")));
    const sentinels = ["escape.fcpxml", "escape.srt", "escape.mp4", "escape.wav"];
    for (const f of sentinels) writeFileSync(join(OUT, f), "keep");
    symlinkSync(join(OUT, "deep"), join(LP, "door"));
    symlinkSync(join(OUT, "dangling.fcpxml"), join(LP, "dangle.fcpxml"));
    const via = (f: string) => [LP, "door", "..", f].join(sep); // not join(): it would drop "door/.." before the server sees it
    const denied = [
      await callL("view_image", { path: via("secret.png") }),
      await callL("export_timeline", { output: via("escape.fcpxml") }),
      await callL("export_captions", { output: via("escape.srt") }),
      await callL("render", { output: via("escape.mp4"), wait_seconds: 60 }),
      await callL("tts", { text: "x", output: via("escape.wav") }),
      await callL("audio_check", { source: via("escape.wav") }),
      await callL("export_timeline", { output: join(LP, "dangle.fcpxml") }),
    ];
    const unchanged = sentinels.every((f) => readFileSync(join(OUT, f), "utf8") === "keep" && !existsSync(join(LP, f)))
      && !existsSync(join(LP, "secret.png")) && !existsSync(join(OUT, "dangling.fcpxml")) && readdirSync(OUT).sort().join() === ["deep", "secret.png", ...sentinels].sort().join();
    check("locked MCP refuses a path that leaves the project through a link and '..', or ends at a dangling link: no image, nothing written on either side",
      denied.every((d) => d.json?.ok === false && ["forbidden", "unsafe_path"].includes(d.json.error?.code) && d.images.length === 0) && unchanged,
      { codes: denied.map((d) => d.json?.error?.code ?? d.json?.ok), images: denied.map((d) => d.images.length), outside: readdirSync(OUT) });
    symlinkSync(LP, join(tmp, "locked-alias"));
    const okExport = await callL("export_timeline", { output: join(LP, "exports", "new.fcpxml") });
    const okAlias = await callL("export_timeline", { output: join(tmp, "locked-alias", "alias.fcpxml") });
    writeFileSync(join(LP, "inside.png"), readFileSync(join(tmp, "p.png")));
    const okView = await callL("view_image", { path: join(LP, "inside.png") });
    check("locked MCP still writes a new output file in a new folder of the project, through a link to the project root, and shows an image inside it",
      okExport.json.ok === true && existsSync(join(LP, "exports", "new.fcpxml")) && okAlias.json.ok === true && existsSync(join(LP, "alias.fcpxml")) && okView.images.length === 1,
      { okExport: okExport.json, okAlias: okAlias.json, okView: okView.json ?? okView.images.length });
  }
  await cLocked.close();
  for (const project of [undefined, ""]) { // a lock with no project to lock to fails closed: the server does not start
    const e: Record<string, string> = { ...env, AGENTCUT_LOCK_PROJECT: "1" };
    delete e.AGENTCUT_PROJECT;
    if (project !== undefined) e.AGENTCUT_PROJECT = project;
    for (const [how, launch] of [["mcp server", cmd], ["agentcut mcp", [...SRC_CLI, "mcp"]]] as const) {
      const r = spawnSync(launch[0], launch.slice(1), { input: "", encoding: "utf8", timeout: 20_000, env: e });
      check(`AGENTCUT_LOCK_PROJECT=1 with AGENTCUT_PROJECT ${project === undefined ? "unset" : "empty"}: ${how} refuses to start, exit 2, the reason on stderr and stdout (the protocol stream) empty`, r.status === 2 && /AGENTCUT_PROJECT/.test(r.stderr) && r.stdout === "", { status: r.status, signal: r.signal, err: r.stderr.slice(-300), out: r.stdout.slice(0, 200) });
    }
  }
  if (process.platform !== "win32") { // a stderr pipe that is full when the refusal is written (a launcher that reads it late): the reason still arrives before the exit;
    // one nobody ever reads does not hold the server: it exits 2 after its 20 s wait. A FIFO filled first; POSIX only (mkfifo)
    const fifo = join(tmp, "lock-stderr");
    spawnSync("mkfifo", [fifo]);
    const e: Record<string, string> = { ...env, AGENTCUT_LOCK_PROJECT: "1" };
    delete e.AGENTCUT_PROJECT;
    for (const [how, launch] of [["mcp server", cmd], ["agentcut mcp", [...SRC_CLI, "mcp"]]] as const) for (const reads of [true, false]) {
      const rfd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK), wfd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      for (;;) try { writeSync(wfd, Buffer.alloc(4096, 120)); } catch { break; }
      const ch = spawn(launch[0], launch.slice(1), { stdio: ["pipe", "pipe", wfd], env: e });
      closeSync(wfd);
      let code: number | null | undefined;
      const gone = new Promise<void>((ok) => ch.once("exit", (c) => { code = c; ok(); }));
      const within = async (ms: number) => { let t: ReturnType<typeof setTimeout> | undefined; await Promise.race([gone, new Promise((r) => (t = setTimeout(r, ms)))]); clearTimeout(t); };
      // nothing is read until the server has exited by itself or 10 s have passed: one that does not wait for its stderr exits right after its
      // startup (well under a second here), one that waits cannot exit before the pipe is read
      if (!reads) { // nothing is ever read: the server must still exit by itself, after its 20 s wait
        const t0 = performance.now();
        await within(40_000);
        const secs = (performance.now() - t0) / 1000;
        closeSync(rfd);
        if (code === undefined) ch.kill("SIGKILL");
        check(`  ${how} with that stderr never read: it does not wait forever, it exits 2 after its 20 s wait`, code === 2 && secs >= 15, { code, secs });
        continue;
      }
      await within(10_000);
      const early = code !== undefined, buf = Buffer.alloc(65536);
      let text = "";
      const drain = () => { for (;;) { let n = 0; try { n = readSync(rfd, buf); } catch { return; } if (!n) return; text += buf.subarray(0, n).toString(); } };
      const t = setInterval(drain, 20);
      await within(15_000);
      clearInterval(t); drain(); closeSync(rfd);
      if (code === undefined) ch.kill("SIGKILL");
      check(`AGENTCUT_LOCK_PROJECT=1 with no project and stderr full at startup: ${how} waits for the reason to be read, then exits 2`, !early && code === 2 && /AGENTCUT_PROJECT/.test(text), { early, code, err: text.replace(/x+/g, "").slice(-300) });
    }
  }
}
{ // review mode (the UI chat's opt-in): a locked session's apply_ops waits for the person in the editor; nothing is written until they approve
  const { startUi } = await import("../src/ui.ts");
  const RP = join(tmp, "review-proj"), bin = join(tmp, "review-bin"), argsAt = join(tmp, "review.args"), pidAt = join(tmp, "review.pid");
  const made = await call("create_project", { path: RP, preset: "square" });
  await call("apply_ops", { project: RP, revision: made.json.revision, ops: [{ op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2, id: "c1" }] });
  const ed = await startUi(RP, { port: 0 }), post = async (path: string, body: unknown) => { const r = await fetch(ed.url + path.slice(1), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() as any }; };
  const chat = async () => (await (await fetch(ed.url + "api/chat")).json()) as any;
  const disk = () => JSON.parse(readFileSync(join(RP, "project.json"), "utf8"));
  const undoCount = () => readdirSync(join(RP, ".agentcut", "history", "undo")).length;
  // the stand-in agent CLI only records how it was launched and stays running: this test is the agent, through the MCP server it was given
  fakeBin(bin, "claude", `${ARGS}fs.writeFileSync(${JSON.stringify(argsAt)}, JSON.stringify(args)); await hold(${JSON.stringify(pidAt)});`);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  const launch = async (review = false) => {
    rmSync(argsAt, { force: true });
    const s = await post("/api/chat", { message: "edit", cli: "claude", review });
    await until(() => argsWritten(argsAt), 20_000);
    const a: string[] = JSON.parse(readFileSync(argsAt, "utf8"));
    return { started: s.j.ok === true, server: mcpServer(a), prompt: a[a.indexOf("--append-system-prompt") + 1] };
  };
  const stop = async () => { await post("/api/chat/stop", {}); await until(async () => !(await chat()).busy, 10_000); };
  const after: (() => void)[] = [];
  try {
    const off = await chat(), plain = await launch();
    check("review mode is off by default: the chat's MCP server gets no review address and the agent is not told about review",
      off.review === false && plain.started && plain.server.env.AGENTCUT_REVIEW_URL === undefined && plain.server.env.AGENTCUT_LOCK_PROJECT === "1" && !/reviews each apply_ops/.test(plain.prompt), { off, env: plain.server.env });
    const busyToggle = await post("/api/chat/review", { on: true });
    check("  the mode does not change under a running chat (busy); the run keeps the mode it started with", busyToggle.status === 409 && busyToggle.j.error.code === "busy" && (await chat()).review === false, busyToggle.j);
    await stop();
    const on = await post("/api/chat/review", { on: true }), run = await launch(true), env = run.server.env;
    check("turned on, the next run's locked MCP server gets the editor's review address and a token of its own, and the agent is told",
      on.j.review === true && (await chat()).review === true && /^http:\/\/127\.0\.0\.1:\d+\/api\/chat\/proposal$/.test(env.AGENTCUT_REVIEW_URL) && /^[0-9a-f]{48}$/.test(env.AGENTCUT_REVIEW_TOKEN) && /reviews each apply_ops/.test(run.prompt), env);
    // an OpenAI-compatible speech server stand-in (no network): it counts the requests, each one a provider charge
    const ttsWav = join(tmp, "review-tts.wav");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.7", "-ar", "48000", ttsWav]);
    let ttsHits = 0;
    const ttsSrv = (await import("node:http")).createServer((q, s) => { q.resume(); q.on("end", () => { ttsHits++; s.writeHead(200, { "content-type": "audio/wav" }); s.end(readFileSync(ttsWav)); }); });
    await new Promise<void>((ok) => ttsSrv.listen(0, "127.0.0.1", ok));
    after.push(() => ttsSrv.close());
    process.env.AGENTCUT_TTS_URL = `http://127.0.0.1:${(ttsSrv.address() as any).port}/v1`;
    const agent = new Client({ name: "chat-agent", version: "1" });
    await agent.connect(new StdioClientTransport({ command: run.server.command, args: run.server.args, env: { ...process.env as Record<string, string>, ...env } }));
    const callA = callOn(agent);
    const rev = async () => (await callA("project_info")).json.revision as number;
    const r0 = await rev(), u0 = undoCount();
    const bypass = [await callA("undo", { revision: r0 }), await callA("redo", { revision: r0 }), await callA("prepare", {})];
    const forged = await post("/api/chat/proposal", { token: "0".repeat(48), ops: [{ op: "remove_clip", id: "c1" }], revision: r0, author: "x" });
    check("a review-mode session cannot write another way: undo, redo and prepare are forbidden, and a proposal without the run's token is refused",
      bypass.every((b) => b.json.error?.code === "forbidden") && forged.status === 403 && disk().revision === r0, { bypass: bypass.map((b) => b.json.error?.code), forged: forged.j });
    // every other tool that writes a file, fetches or deletes is the person's too: refused, and files already there keep their bytes
    const keep = [join(RP, "renders", "keep.mp4"), join(RP, "keep.otio"), join(RP, "keep.srt"), join(RP, "keep.wav"), join(RP, "previews", "old.jpg")];
    for (const f of keep) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, `original bytes of ${f}`); }
    const bytes = () => keep.map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "gone")).join("|"), b0 = bytes(), renders0 = readdirSync(join(RP, "renders")).join();
    const denied = {
      render: await callA("render", { output: keep[0], wait_seconds: 30 }), draft: await callA("render", { draft: true, wait_seconds: 30 }),
      timeline: await callA("export_timeline", { output: keep[1] }), captions: await callA("export_captions", { output: keep[2] }),
      tts: await callA("tts", { text: "hello", output: keep[3] }), prune: await callA("cache", { action: "prune", max_mb: 0 }),
      subject: await callA("analyze_subject", { path: join(tmp, "p.png"), allow_download: true }),
      layout: await callA("suggest_layout", { preview: true, out: join(RP, "previews") }),
    };
    const reads = [await callA("cache", {}), await callA("project_info"), await callA("prepare", { status_only: true }), await callA("cache", { action: "prune", max_mb: 0, dry_run: true }), await callA("suggest_layout", { preview: true })];
    check("review mode refuses render, export_timeline, export_captions, tts, cache prune, a subject download and layout pictures at a chosen path (forbidden); no file is written or deleted, reads (a prune's dry run, layout pictures in previews/ as preview_frame's) still answer",
      Object.values(denied).every((d) => d.json.error?.code === "forbidden") && bytes() === b0 && readdirSync(join(RP, "renders")).join() === renders0 && disk().revision === r0 && reads.every((x) => x.json.ok === true),
      { denied: Object.fromEntries(Object.entries(denied).map(([k, d]) => [k, d.json.error?.code ?? d.json.status])), same: bytes() === b0, renders: readdirSync(join(RP, "renders")) });
    const dry = await callA("apply_ops", { dry_run: true, ops: [{ op: "update_clip", id: "c1", set: { color: "#ff0000" } }] });
    check("  a dry run still answers at once and writes nothing", dry.json.ok === true && dry.json.dry_run === true && disk().revision === r0 && (await chat()).proposal === null, dry.json);

    // reject: the call answers 'rejected', nothing changed; the same id answered again is a conflict
    const ask = (ops: unknown[], revision: number, why?: string) => agent.callTool({ name: "apply_ops", arguments: { ops, revision, ...(why === undefined ? {} : { why }) } }).then((r: any) => JSON.parse(r.content[0].text));
    const shown = async () => { await until(async () => (await chat()).proposal, 20_000); return (await chat()).proposal; };
    let wait = ask([{ op: "update_clip", id: "c1", set: { color: "#ff0000" } }], r0);
    let v = await shown();
    { // a page that connects (or reconnects) while it waits is told the mode and the waiting edit with the state, not only on the next change
      const ctl = new AbortController(), rd = (await fetch(ed.url + "api/events", { signal: ctl.signal })).body!.getReader(), t0 = Date.now();
      let s = "";
      while (!/event: proposal\ndata: .*\n/.test(s) && Date.now() - t0 < 5000) { const { value, done } = await rd.read(); if (done) break; s += new TextDecoder().decode(value); }
      ctl.abort();
      const ev = (name: string) => { const m = new RegExp(`event: ${name}\ndata: (.*)\n`).exec(s); return m ? JSON.parse(m[1]) : undefined; };
      check("  a page that connects while an edit waits gets, after the state, the chat mode (review on, a run going) and the waiting edit",
        ev("chatmode")?.review === true && ev("chatmode")?.busy === true && typeof ev("chatmode")?.seq === "number" && ev("proposal")?.proposal?.id === v.id && typeof ev("proposal")?.seq === "number", s.slice(-600));
    }
    check("a batch waits as a proposal: the ops as sent, its validation, and what it changes (the activity diff) on the revision it read; project.json is untouched meanwhile",
      v.author === "chat-agent" && v.revision === r0 && v.alternatives.length === 1 && ((a) => a.ops[0].op === "update_clip" && a.before.revision === r0 && a.errors === 0 && a.changes.length === 1 && a.changes[0].kind === "changed" && a.changes[0].id === "c1"
      && a.changes[0].fields.some((f: any) => f.key === "color" && /ff0000/i.test(f.after)) && a.expect === undefined && a.states === undefined)(v.alternatives[0]) && disk().revision === r0 && undoCount() === u0, v);
    const rej = await post("/api/chat/reject", { id: v.id }), rejected = await wait, again = await post("/api/chat/reject", { id: v.id }), late = await post("/api/chat/approve", { id: v.id });
    check("  rejected: the agent's call fails with 'rejected', nothing is written, and the id cannot be answered again (conflict)",
      rej.j.ok && rejected.ok === false && rejected.error.code === "rejected" && again.status === 409 && late.status === 409 && disk().revision === r0 && undoCount() === u0 && (await chat()).proposal === null, { rejected, again: again.j, late: late.j });

    // approve: applied once, on the revision it was reviewed against, as the agent, one undo step
    wait = ask([{ op: "update_clip", id: "c1", set: { color: "#00ff00" } }, { op: "add_clip", track: "text", text: "HI", at: 0, duration: 1 }], r0, "the red clashed with the title");
    v = await shown();
    const ap = await post("/api/chat/approve", { id: v.id }), applied = await wait, twice = await post("/api/chat/approve", { id: v.id });
    const h = (await (await fetch(ed.url + "api/state")).json() as any).history.undo.at(-1); // oldest first
    check("  the agent's why waits with the proposal and is recorded with the approved batch", h.why === "the red clashed with the title", h);
    check("approved: the exact batch applies once as one undo step by the agent, and both the page and the agent get the new revision; a second approve is a conflict",
      ap.j.ok && ap.j.revision === r0 + 1 && applied.ok === true && applied.revision === r0 + 1 && disk().revision === r0 + 1 && undoCount() === u0 + 1 && h.author === "chat-agent" && h.label === "update_clip, add_clip"
      && /00ff00/i.test(JSON.stringify(disk().tracks)) && twice.status === 409 && disk().revision === r0 + 1, { ap: ap.j, applied, h, twice: twice.j });

    // stale: the person edits while a proposal waits (no lock is held); it expires and cannot be approved
    const r1 = await rev();
    wait = ask([{ op: "update_clip", id: "c1", set: { color: "#0000ff" } }], r1);
    v = await shown();
    const mine = await post("/api/ops", { ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.5 } }], revision: r1 });
    const stale = await wait, staleOk = await post("/api/chat/approve", { id: v.id });
    check("a waiting proposal holds no lock: the person's own edit saves, the proposal expires as a conflict, and its approval is refused; only the person's edit is on disk",
      mine.j.ok && mine.j.revision === r1 + 1 && stale.ok === false && stale.error.code === "conflict" && staleOk.status === 409 && disk().revision === r1 + 1 && !/0000ff/i.test(JSON.stringify(disk().tracks)), { mine: mine.j, stale, staleOk: staleOk.j });
    const old = ask([{ op: "remove_clip", id: "c1" }], r1);
    const oldR = await old;
    check("  a proposal on a revision that is already gone is a conflict at once, never shown", oldR.ok === false && oldR.error.code === "conflict" && (await chat()).proposal === null, oldR);

    // a batch whose input changes after review does not apply: the approval is bound to the timeline shown
    const r2 = await rev(), src = join(tmp, "review-src.mp4");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=2", "-pix_fmt", "yuv420p", src]);
    wait = ask([{ op: "import_media", path: src, id: "rv", copy: true }], r2);
    v = await shown();
    const copied = readdirSync(join(RP, "media")).filter((f) => f.startsWith("review-src"));
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=3", "-pix_fmt", "yuv420p", src]);
    const drift = await post("/api/chat/approve", { id: v.id }), drifted = await wait;
    check("a proposal leaves no file behind while it waits (its media copy is discarded), and approved after its input changed it is a conflict: nothing saved, no copy kept",
      copied.length === 0 && drift.status === 409 && drifted.ok === false && drifted.error.code === "conflict" && disk().revision === r2 && !readdirSync(join(RP, "media")).some((f) => f.startsWith("review-src")),
      { copied, drift: drift.j, drifted });

    // the same metadata, other bytes: the review is bound to what was copied, not to what the probe says of it
    const same = join(tmp, "review-same.mp4"), lav = (c: string) => spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${c}:size=320x240:rate=30:duration=2`, "-pix_fmt", "yuv420p", same]);
    lav("red");
    wait = ask([{ op: "import_media", path: same, id: "sm", copy: true }], r2);
    v = await shown();
    const probed = JSON.stringify(await callA("probe_media", { path: same }).then((x) => ({ ...x.json, path: 0 })));
    lav("blue");
    const sameMeta = JSON.stringify(await callA("probe_media", { path: same }).then((x) => ({ ...x.json, path: 0 }))) === probed;
    const swap = await post("/api/chat/approve", { id: v.id }), swapped = await wait;
    check("approved after the copied file's bytes changed with the same metadata: a conflict, nothing saved, no copy left in media/",
      sameMeta && swap.status === 409 && swapped.ok === false && swapped.error.code === "conflict" && disk().revision === r2 && !readdirSync(join(RP, "media")).some((f) => f.startsWith("review-same")),
      { sameMeta, swap: swap.j, swapped, media: readdirSync(join(RP, "media")) });

    // speech: a dry run and a proposal speak nothing (no request to the provider: no charge, no download); only the approved batch calls it, once
    const vos = () => readdirSync(join(RP, "media")).filter((f) => f.startsWith("vo-"));
    const say = [{ op: "add_voiceover", text: "Hello there.", voice: "openai:alloy" }];
    const dryVo = await callA("apply_ops", { dry_run: true, ops: say });
    check("a dry run of add_voiceover: no request to the speech provider, the result says the length is estimated, nothing written",
      dryVo.json.ok === true && dryVo.json.speech_estimated === true && ttsHits === 0 && vos().length === 0 && disk().revision === r2, { dryVo: dryVo.json, ttsHits });
    wait = ask(say, r2);
    v = await shown();
    const hitsShown = ttsHits;
    await post("/api/chat/reject", { id: v.id });
    const sayNo = await wait;
    check("  proposed and rejected: the provider got no request, nothing written", hitsShown === 0 && ttsHits === 0 && sayNo.error?.code === "rejected" && vos().length === 0 && disk().revision === r2, { hitsShown, ttsHits, sayNo });
    wait = ask(say, r2);
    v = await shown();
    const hitsBefore = ttsHits, sayOk = await post("/api/chat/approve", { id: v.id }), said = await wait;
    check("  proposed and approved: the provider gets exactly one request, at approval, and the voiceover is saved",
      hitsBefore === 0 && ttsHits === 1 && sayOk.j.ok === true && said.ok === true && said.revision === r2 + 1 && disk().revision === r2 + 1 && vos().length === 1, { hitsBefore, ttsHits, sayOk: sayOk.j, said, vos: vos() });

    // large deletions: the person's own edit is theirs, and a reviewed batch is approved by the person
    const many = [0, 1, 2, 3].map((i) => ({ op: "add_clip", track: "main", type: "color", color: `#00000${i}`, duration: 1, id: `m${i}` })), cut = many.map((a) => ({ op: "remove_clip", id: a.id }));
    const added = await post("/api/ops", { ops: many, revision: await rev() });
    const byHand = await post("/api/ops", { ops: cut, revision: added.j.revision });
    check("the person's own large deletion in the editor is not stopped", byHand.j.ok === true, byHand.j);
    const re = await post("/api/ops", { ops: many, revision: byHand.j.revision });
    wait = ask(cut, re.j.revision);
    v = await shown();
    const okd = await post("/api/chat/approve", { id: v.id }), done2 = await wait;
    check("  a large deletion in review mode is shown, clip by clip, and applies on approval", v.alternatives[0].changes.filter((c: any) => c.kind === "removed").length === 4 && okd.j.ok === true && done2.ok === true, { v: v.alternatives[0].changes, okd: okd.j, done2 });

    // alternatives: 2-4 labelled batches on one revision; the person compares their pictures and changes, chooses one (one undo step), the others are dropped
    {
      const choose = (alts: unknown, revision: number) => agent.callTool({ name: "propose_alternatives", arguments: { alternatives: alts, revision } }).then((r: any) => JSON.parse(r.content[0].text));
      const ra = await rev(), ua = undoCount(), media0 = readdirSync(join(RP, "media")).join();
      const asrc = join(tmp, "alt-src.mp4");
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=yellow:size=320x240:rate=30:duration=2", "-pix_fmt", "yuv420p", asrc]);
      const three = [
        { label: "red", ops: [{ op: "update_clip", id: "c1", set: { color: "#ff0000" } }] },
        { label: "blue + title", ops: [{ op: "update_clip", id: "c1", set: { color: "#0000ff" } }, { op: "add_clip", track: "text", text: "ALT", at: 0, duration: 1 }] },
        { label: "imported", ops: [{ op: "import_media", path: asrc, id: "alt", copy: true }] },
      ];
      let wait = choose(three, ra);
      let v = await shown();
      const pics = await Promise.all([-1, 0, 1].map(async (k) => { const r = await fetch(ed.url + `api/chat/preview?id=${v.id}&alt=${k}&t=0.5`); return { status: r.status, type: r.headers.get("content-type"), bytes: Buffer.from(await r.arrayBuffer()) }; }));
      const fresh = await callA("preview_frame", { t: 0.5, scale: 0.25 });
      const past = await fetch(ed.url + `api/chat/preview?id=${v.id}&alt=0&t=${v.alternatives[0].after.duration}`);
      check("  a picture at or past a version's end is refused with the reason, not its last frame shown as that time", past.status === 422 && /no frame at/.test(((await past.json()) as any).error?.message ?? ""), past.status);
      const badAlt = await post("/api/chat/approve", { id: v.id }), outOf = await post("/api/chat/approve", { id: v.id, alt: 3 });
      check("alternatives wait as one proposal on one revision: each with its label, ops, change and validation; the pictures of each (and of now) are drawn from the unsaved states; nothing is written",
        v.alternatives.length === 3 && v.revision === ra && v.alternatives.map((a: any) => a.label).join() === "red,blue + title,imported" && v.alternatives[1].changes.length === 2
        && v.alternatives.every((a: any) => a.errors === 0 && a.before.revision === ra && a.expect === undefined && a.states === undefined)
        && pics.every((p) => p.status === 200 && p.type === "image/jpeg") && pics[0].bytes.equals(Buffer.from(fresh.images[0].data, "base64")) && !pics[1].bytes.equals(pics[0].bytes) && !pics[2].bytes.equals(pics[1].bytes)
        && disk().revision === ra && undoCount() === ua && readdirSync(join(RP, "media")).join() === media0,
        { v, pics: pics.map((p) => [p.status, p.bytes.length]) });
      check("  approving needs a choice: no alt, or one past the list, is bad_request and the proposal still waits", badAlt.status === 400 && outOf.status === 400 && (await chat()).proposal?.id === v.id, { badAlt: badAlt.j, outOf: outOf.j });
      const ap = await post("/api/chat/approve", { id: v.id, alt: 1 }), got = await wait, again = await post("/api/chat/approve", { id: v.id, alt: 0 });
      const h = (await (await fetch(ed.url + "api/state")).json() as any).history.undo.at(-1), after = disk();
      const late = await fetch(ed.url + `api/chat/preview?id=${v.id}&alt=0&t=0.5`);
      check("  chosen: exactly that batch applies, as one undo step by the agent; the agent's call returns it with the choice; the siblings are gone (a second approval and their pictures are refused)",
        ap.j.ok && got.ok === true && got.revision === ra + 1 && got.chosen?.alternative === 1 && got.chosen?.label === "blue + title" && after.revision === ra + 1 && undoCount() === ua + 1
        && h.author === "chat-agent" && h.label === "update_clip, add_clip" && /0000ff/i.test(JSON.stringify(after.tracks)) && !/ff0000/i.test(JSON.stringify(after.tracks.find((t: any) => t.id === "main")))
        && again.status === 409 && late.status === 404 && readdirSync(join(RP, "media")).join() === media0, { ap: ap.j, got, h, again: again.j, late: late.status });
      const u1 = await callA("undo", { revision: ra + 1 });
      check("  ...and the chosen batch is undoable as one step (here by the person: the agent's undo is refused in review mode)", u1.json.error?.code === "forbidden" && (await post("/api/undo", { revision: ra + 1 })).j.ok && disk().revision === ra + 2 && !/ALT/.test(JSON.stringify(disk().tracks)));
      const rb = await rev();
      wait = choose(three.slice(0, 2), rb);
      v = await shown();
      const rejAll = await post("/api/chat/reject", { id: v.id }), rejected = await wait;
      check("  Reject all: the call fails as rejected, nothing is written", rejAll.j.ok && rejected.ok === false && rejected.error.code === "rejected" && /all its alternatives/.test(rejected.error.message) && disk().revision === rb, rejected);
      // replay: the same alternatives again on the same revision are a fresh proposal; a person's edit meanwhile expires it (no lock), and no choice applies
      wait = choose(three.slice(0, 2), rb);
      v = await shown();
      const mine = await post("/api/ops", { ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.7 } }], revision: rb });
      const stale = await wait, staleOk = await post("/api/chat/approve", { id: v.id, alt: 0 });
      check("  replayed on the same revision it shows again; the person's own edit expires it as a conflict and no alternative applies", mine.j.ok && stale.ok === false && stale.error.code === "conflict" && staleOk.status === 409 && disk().revision === rb + 1, { stale, staleOk: staleOk.j });
      // stale media: an alternative's copied input changes before the choice: conflict, no copy left
      const rc = await rev();
      wait = choose([three[0], three[2]], rc);
      v = await shown();
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=purple:size=320x240:rate=30:duration=3", "-pix_fmt", "yuv420p", asrc]);
      const drift = await post("/api/chat/approve", { id: v.id, alt: 1 }), drifted = await wait;
      check("  an alternative whose input file changed after it was shown is a conflict when chosen: nothing saved, no copy left in media/", drift.status === 409 && drifted.ok === false && drifted.error.code === "conflict" && disk().revision === rc && readdirSync(join(RP, "media")).join() === media0, { drift: drift.j, drifted });
      // a race: two pages choose different alternatives at once; exactly one applies, the other is a conflict
      const rd = await rev();
      wait = choose(three.slice(0, 2), rd);
      v = await shown();
      const [x, y] = await Promise.all([post("/api/chat/approve", { id: v.id, alt: 0 }), post("/api/chat/approve", { id: v.id, alt: 1 })]), raced = await wait;
      check("  two choices sent at once: exactly one applies (one revision, one undo step), the other is a conflict", [x, y].filter((q) => q.j.ok).length === 1 && [x, y].filter((q) => q.status === 409).length === 1
        && raced.ok === true && disk().revision === rd + 1 && raced.chosen.alternative === (x.j.ok ? 0 : 1), { x: x.j, y: y.j, raced });
      // malformed and invalid: refused before they are shown, naming the alternative
      const re = await rev(), teal = { label: "teal", ops: [{ op: "update_clip", id: "c1", set: { color: "#008080" } }] }; // c1 is red by now: "red" would change nothing
      const one = await choose([teal], re), invalid = await choose([teal, { label: "bad", ops: [{ op: "update_clip", id: "nope", set: { opacity: 1 } }] }], re);
      check("  one alternative is bad_request; an alternative that fails its check fails the call naming it, and none is shown", one.error?.code === "bad_request" && /alternative 2 \(bad\)/.test(invalid.error?.message) && (await chat()).proposal === null && disk().revision === re, { one, invalid });
      const empty = await choose([{ label: "nothing", ops: [] }, teal], re), noop = await choose([{ label: "same", ops: [{ op: "update_clip", id: "c1", set: { color: disk().tracks[0].clips[0].color } }] }, teal], re);
      check("  an alternative that changes nothing (no ops, or ops that leave the timeline as it is) is refused before it is shown: choosing it would apply no undo step",
        empty.error?.code === "bad_request" && /alternative 1 \(nothing\)/.test(empty.error?.message) && noop.error?.code === "bad_request" && /alternative 1 \(same\)/.test(noop.error?.message) && (await chat()).proposal === null && disk().revision === re, { empty, noop });
    }
    { // whole versions to watch and hear: each option (and the project as it is) as a preview .mp4 with its own length, sound, loudness and QA; nothing is written
      const choose = (alts: unknown, revision: number) => agent.callTool({ name: "propose_alternatives", arguments: { alternatives: alts, revision } }).then((r: any) => JSON.parse(r.content[0].text));
      const getJob = async (id: string) => (await (await fetch(ed.url + "api/jobs/" + id)).json()) as any;
      const finished = async (id: string) => { let j = await getJob(id); for (let n = 0; n < 600 && j.status === "running"; n++) { await new Promise((r) => setTimeout(r, 100)); j = await getJob(id); } return j; };
      const audition = (id: string, alt: number, more: Record<string, unknown> = {}) => post("/api/chat/audition", { id, alt, ...more });
      const tone = join(tmp, "audition-tone.wav"), rw = await rev(), uw = undoCount();
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=3", "-ar", "48000", tone]);
      const dur0 = disk().tracks.find((t: any) => t.id === "main").clips.reduce((n: number, c: any) => n + c.duration, 0);
      const versions = [
        { label: "shorter", ops: [{ op: "update_clip", id: "c1", set: { duration: 1 } }] },
        { label: "longer with sound", ops: [{ op: "update_clip", id: "c1", set: { duration: 3 } }, { op: "add_clip", track: "music", src: tone, at: 0, duration: 3 }] },
        { label: "very long", ops: [{ op: "update_clip", id: "c1", set: { duration: 900 } }] },
      ];
      const files = () => readdirSync(join(RP, "previews", "chat")).filter((f) => /^audition-.*\.mp4$/.test(f)).length;
      let wait = choose(versions, rw);
      let v = await shown();
      const a0 = await audition(v.id, 0), j0 = await finished(a0.j.id), a1 = await audition(v.id, 1), j1 = await finished(a1.j.id), now = await audition(v.id, -1), jn = await finished(now.j.id);
      const [m0, m1] = await Promise.all([j0, j1].map(async (j) => { const r = await fetch(ed.url + j.url.slice(1)); return { status: r.status, type: r.headers.get("content-type"), bytes: (await r.arrayBuffer()).byteLength }; }));
      check("a version is drawn whole as a preview video: each option has its own length, sound, loudness and output QA, and the project as it is is one too; the file plays from /files",
        [a0, a1, now].every((a) => a.status === 200 && a.j.ok === true && a.j.kind === "audition") && [j0, j1, jn].every((j) => j.status === "done" && j.result.qa.ok === true) && j0.result.duration === 1 && j1.result.duration === 3 && Math.abs(jn.result.duration - dur0) < 0.05
        && j0.result.has_audio === true && j1.result.has_audio === true && j0.result.loudness.integrated_lufs !== j1.result.loudness.integrated_lufs && typeof j1.result.loudness.integrated_lufs === "number" && m0.status === 200 && m0.type === "video/mp4" && m0.bytes > 1000 && m1.bytes > 1000,
        { j0, j1, jn, dur0, m0, m1 });
      check("  looking writes nothing of the project: no revision, no undo step, the edit still waits", disk().revision === rw && undoCount() === uw && (await chat()).proposal?.id === v.id && files() === 3, { rev: disk().revision, rw, files: files() });
      { // a kept take is a file the page can play again until the edit is answered: a cleanup of previews/ leaves it and its facts
        const api = await import("../src/api.ts");
        const takes = readdirSync(join(RP, "previews", "chat")).filter((f) => f.startsWith("audition-")).length;
        const pr: any = await api.cache.prune(RP, { area: "previews" });
        const left = readdirSync(join(RP, "previews", "chat")).filter((f) => f.startsWith("audition-")).length;
        check("  a cleanup of previews/ while the edit waits leaves every kept take (its video and its facts) and names them held", takes === 6 && left === takes && pr.held.filter((f: string) => f.includes("/audition-")).length === takes, { takes, left, held: pr.held, removed: pr.files });
      }
      const again = await audition(v.id, 1), jAgain = await getJob(again.j.id);
      check("  watching a version again is served from its kept take: done at once, the same file", again.status === 200 && jAgain.status === "done" && jAgain.url === j1.url, { again: again.j, jAgain });
      const part = await audition(v.id, 1, { start: 0.5, end: 1.5 }), jp = await finished(part.j.id);
      check("  a stretch of one version is drawn by the version's own time, in whole frames; a stretch outside it has no frames, and says so", part.status === 200 && jp.status === "done" && jp.result.duration === 1 && jp.result.range[0] === 0.5
        && (await audition(v.id, 0, { start: 1, end: 2 })).status === 422 && (await audition(v.id, 0, { start: 5 })).status === 422 && (await audition(v.id, 1, { start: -1 })).status === 422, { jp });
      const bad = [await audition(v.id, 7), await audition(v.id, 0.5), await audition("nope", 0), await post("/api/chat/audition", { id: v.id })];
      check("  an option that is not offered, a fraction, an edit that is not waiting and no choice are refused with their reasons", bad[0].status === 400 && bad[1].status === 400 && bad[2].status === 404 && bad[3].status === 400, bad.map((b) => [b.status, b.j.error?.code]));
      // one at a time: a version asked for while another is drawn cancels the first; its take is not kept
      const long = await audition(v.id, 2), jl = await getJob(long.j.id);
      const quick = await audition(v.id, 0, { start: 0, end: 0.5 }), jl2 = await finished(long.j.id), jq = await finished(quick.j.id);
      check("  a new version asked for while one is drawn cancels the running one (one draw at a time); the new one completes", jl.status === "running" && jl2.status === "cancelled" && jq.status === "done", { jl: jl.status, jl2: jl2.status, jq: jq.status });
      // replaying a kept version while another is drawn abandons the drawn one: it is cancelled, not left to run for nobody
      const long2 = await audition(v.id, 2), jl3 = await getJob(long2.j.id), replay = await audition(v.id, 1), jl4 = await finished(long2.j.id);
      check("  replaying a kept version while a long one is drawn cancels the long one at once (the kept take answers done)", jl3.status === "running" && replay.status === 200 && replay.j.status === "done" && jl4.status === "cancelled", { jl3: jl3.status, replay: replay.j.status, jl4: jl4.status });
      // the edit is answered while a version is drawn: the draw stops, files go, the choice is one revision and one undo step
      const slow = await audition(v.id, 2), js = await getJob(slow.j.id);
      const ap = await post("/api/chat/approve", { id: v.id, alt: 1 }), got = await wait, js2 = await finished(slow.j.id);
      const gone = await fetch(ed.url + j1.url.slice(1)), late = await audition(v.id, 1);
      check("  choosing while a version is drawn: the draw is cancelled, every take's file is removed, the choice is one revision, one undo step; a version of the answered edit cannot be asked for",
        js.status === "running" && ap.j.ok && got.ok === true && got.revision === rw + 1 && js2.status === "cancelled" && gone.status === 404 && late.status === 404 && files() === 0 && disk().revision === rw + 1 && undoCount() === uw + 1,
        { js: js.status, js2: js2.status, gone: gone.status, late: late.status, files: files(), rev: disk().revision });
      await post("/api/undo", { revision: rw + 1 });
      // a file the version plays changes after the options were shown: that version is not drawn (a conflict); the one with no such file is
      const rx = await rev();
      wait = choose([versions[1], versions[0]], rx);
      v = await shown();
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=3", "-ar", "48000", tone]);
      const drifted = await audition(v.id, 0), calm = await audition(v.id, 1);
      await finished(calm.j.id);
      const none = await post("/api/chat/reject", { id: v.id }); await wait;
      check("  a version whose file changed after the options were shown is not drawn (conflict, nothing rendered); the one with no such file is", drifted.status === 409 && drifted.j.error.code === "conflict" && calm.status === 200 && none.j.ok && files() === 0, { drifted: drifted.j, calm: calm.status, files: files() });
      // an edit of the person's own expires the waiting one: nothing of it is kept
      const ry = await rev();
      wait = choose(versions.slice(0, 2), ry);
      v = await shown();
      const k = await finished((await audition(v.id, 0)).j.id), had = files();
      const mine2 = await post("/api/ops", { ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.9 } }], revision: ry });
      const expired = await wait;
      check("  the person's own edit expires the waiting one: its takes are removed and no version of it can be asked for", k.status === "done" && had === 1 && mine2.j.ok && expired.ok === false && files() === 0 && (await audition(v.id, 0)).status === 404, { had, files: files(), expired: expired.error });
    }
    { // a kept version that cannot be removed after the answer: the approval stands for both sides, the leftover is reported on its own
      const choose = (alts: unknown, revision: number) => agent.callTool({ name: "propose_alternatives", arguments: { alternatives: alts, revision } }).then((r: any) => JSON.parse(r.content[0].text));
      const rq = await rev(), uq = undoCount();
      const wait = choose([{ label: "dim", ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.8 } }] }, { label: "dimmer", ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.6 } }] }], rq);
      const v = await shown(), d = await post("/api/chat/audition", { id: v.id, alt: 0 });
      let jd = (await (await fetch(ed.url + "api/jobs/" + d.j.id)).json()) as any;
      for (let n = 0; n < 600 && jd.status === "running"; n++) { await new Promise((r) => setTimeout(r, 100)); jd = (await (await fetch(ed.url + "api/jobs/" + d.j.id)).json()) as any; }
      const take = jd.result.output as string;
      rmSync(take, { force: true }); mkdirSync(take); writeFileSync(join(take, "keep"), "x"); // a directory where the file was: rm without recursion refuses it
      const ap = await post("/api/chat/approve", { id: v.id, alt: 1 }), got = await wait;
      rmSync(take, { recursive: true, force: true });
      check("  an approved edit whose kept version cannot be removed is still approved for the person and the agent: one revision, one undo step, the same revision on both sides", ap.status === 200 && ap.j.ok === true && got.ok === true && got.revision === rq + 1 && ap.j.revision === rq + 1 && disk().revision === rq + 1 && undoCount() === uq + 1 && (await chat()).proposal === null, { ap: ap.j, got });
      await post("/api/undo", { revision: rq + 1 });
    }
    { // media used by reference (no copy): the reviewed bytes bind the approval, though the file's probe (size in pixels, codec) is the same
      const refImg = join(tmp, "ref-img.png"), rr = await rev(), ur = undoCount();
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:size=160x120", "-frames:v", "1", refImg]);
      const wait = ask([{ op: "add_clip", track: "overlay", src: refImg, at: 0, duration: 1 }], rr);
      const v = await shown();
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:size=160x120", "-frames:v", "1", refImg]);
      const ap = await post("/api/chat/approve", { id: v.id }), got = await wait;
      check("a proposal's file used by reference that changes before approval (same probe, other picture) is a conflict: nothing saved, no undo step",
        ap.status === 409 && got.ok === false && got.error.code === "conflict" && disk().revision === rr && undoCount() === ur, { ap: ap.j, got });
    }
    { // media a batch makes (a sound effect, a copied import, speech): held outside media/ while the edit waits, so every version can be watched, and gone with the answer
      const { sweepStale } = await import("../src/cache.ts"), { Project } = await import("../src/project.ts");
      const scratch = join(RP, ".agentcut", "tmp");
      const held = () => (existsSync(scratch) ? readdirSync(scratch).filter((d) => d.startsWith("proposal-")) : []);
      const media = () => readdirSync(join(RP, "media")).sort();
      const choose = (alts: unknown, revision: number) => agent.callTool({ name: "propose_alternatives", arguments: { alternatives: alts, revision } }).then((r: any) => JSON.parse(r.content[0].text));
      const getJob = async (id: string) => (await (await fetch(ed.url + "api/jobs/" + id)).json()) as any;
      const take = async (id: string, alt: number) => {
        const a = await post("/api/chat/audition", { id, alt });
        let j = await getJob(a.j.id);
        for (let n = 0; n < 600 && j.status === "running"; n++) { await new Promise((r) => setTimeout(r, 100)); j = await getJob(a.j.id); }
        return j;
      };
      const peak = (file: string) => Number(/max_volume: (-?[\d.]+) dB/.exec(spawnSync("ffmpeg", ["-hide_banner", "-i", file, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr)?.[1] ?? -Infinity);
      const still = async (id: string, alt: number) => { const r = await fetch(ed.url + `api/chat/preview?id=${id}&alt=${alt}&t=0.5`); return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) }; };
      const tone = join(tmp, "held-tone.wav"), vid = join(tmp, "held-vid.mp4");
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=0.9*sin(2*PI*500*t):d=1:s=48000", tone]);
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=magenta:size=320x320:rate=30:duration=1", "-pix_fmt", "yuv420p", vid]);
      const alts = [
        { label: "effect", ops: [{ op: "add_sound_effect", kind: "hit", at: 0 }] },
        { label: "copies", ops: [{ op: "import_media", path: tone, id: "held_tone", copy: true }, { op: "add_clip", track: "music", asset: "held_tone", at: 0 },
          { op: "import_media", path: vid, id: "held_vid", copy: true }, { op: "add_clip", track: "overlay", asset: "held_vid", at: 0 }] },
        { label: "voice", ops: [{ op: "add_voiceover", text: "Hello there.", voice: "openai:alloy" }] },
      ];
      const media0 = media(), rh = await rev(), uh = undoCount();
      let wait = choose(alts, rh), v = await shown();
      const media1 = media(), holding = held();
      const pics = [await still(v.id, -1), await still(v.id, 1)];
      const now = await take(v.id, -1), fx = await take(v.id, 0), copies = await take(v.id, 1), voice = await take(v.id, 2);
      check("a waiting batch that makes media (a sound effect, copied imports, speech) can be watched: each version draws with its new sound and pictures, while media/ is as it was",
        media1.join() === media0.join() && holding.length > 0 && [now, fx, copies, voice].every((j) => j.status === "done") && peak(fx.result.output) > peak(now.result.output) + 10 && peak(copies.result.output) > peak(now.result.output) + 10
        && pics.every((p) => p.status === 200) && !pics[0].bytes.equals(pics[1].bytes),
        { media0, media1, holding, jobs: [now, fx, copies, voice].map((j) => j.error ?? [j.status, peak(j.result.output)]), pics: pics.map((p) => p.status === 200 ? p.status : p.bytes.toString()) });
      const crashed = join(scratch, "proposal-2147483646-abcdef"); // what an editor that was killed leaves: a pid no process has
      mkdirSync(crashed); writeFileSync(join(crashed, "sfx.wav"), "x");
      sweepStale(new Project(RP));
      check("  what is held for a waiting edit is scratch of its process: a sweep removes a dead one's and leaves this editor's", !existsSync(crashed) && held().join() === holding.join() && (await still(v.id, 1)).status === 200, { holding, held: held() });
      await post("/api/chat/reject", { id: v.id }); await wait;
      check("  rejected: nothing held, media/ as it was", await until(async () => held().length === 0, 5000) && media().join() === media0.join() && disk().revision === rh, { held: held(), media: media() });

      wait = choose(alts, rh); v = await shown();
      const had = held().length;
      const mine = await post("/api/ops", { ops: [{ op: "update_clip", id: "c1", set: { opacity: 0.4 } }], revision: rh });
      const expired = await wait;
      check("  expired by the person's own edit: nothing held, media/ as it was", had > 0 && mine.j.ok && expired.ok === false && await until(async () => held().length === 0, 5000) && media().join() === media0.join(), { had, held: held(), media: media() });

      const re = await rev();
      const bad = await choose([alts[0], { label: "bad", ops: [{ op: "add_sound_effect", kind: "pop", at: 0 }, { op: "update_clip", id: "nope", set: { opacity: 1 } }] }], re);
      check("  a proposal refused because a later alternative fails leaves nothing held and nothing in media/", /alternative 2/.test(bad.error?.message) && held().length === 0 && media().join() === media0.join(), { bad, held: held() });

      wait = choose(alts, re); v = await shown();
      const ap = await post("/api/chat/approve", { id: v.id, alt: 1 }), got = await wait;
      const added = media().filter((f) => !media0.includes(f));
      check("  approved: one undo step, one copy of each file in media/, nothing held and nothing of the other versions",
        ap.j.ok && got.ok === true && undoCount() === uh + 2 && added.join() === "held-tone.wav,held-vid.mp4" && await until(async () => held().length === 0, 5000), { ap: ap.j, added, held: held(), undo: undoCount() - uh });
      await post("/api/undo", { revision: re + 1 });
      const rf = await rev(), media2 = media();
      wait = ask([{ op: "add_sound_effect", kind: "whoosh", at: 1 }], rf); v = await shown();
      const one = await take(v.id, 0), heard = peak(one.result.output), ok1 = await post("/api/chat/approve", { id: v.id }), got1 = await wait;
      check("  a single waiting sound effect is heard before approval and saved once", one.status === "done" && heard > -12 && ok1.j.ok && got1.ok === true
        && media().filter((f) => !media2.includes(f)).join() === "sfx-whoosh-600ms-v1.wav" && await until(async () => held().length === 0, 5000), { one: one.error ?? [one.status, heard], ok1: ok1.j, got1, media: media() });
      await post("/api/undo", { revision: rf + 1 });
    }
    const r3 = await rev();

    // the agent gives up (its call is cancelled): the proposal expires
    const ac = new AbortController();
    const gone = agent.callTool({ name: "apply_ops", arguments: { ops: [{ op: "remove_clip", id: "c1" }], revision: r3 } }, undefined, { signal: ac.signal }).then(() => null, (e) => e);
    v = await shown();
    ac.abort();
    await gone;
    const left = await until(async () => (await chat()).proposal === null, 10_000), leftOk = await post("/api/chat/approve", { id: v.id });
    check("a proposal whose call the agent cancelled expires: it cannot be approved, and nothing is written", left && leftOk.status === 409 && disk().revision === r3, leftOk.j);

    // stop: the waiting call fails closed, and the stopped run's token proposes nothing more
    wait = ask([{ op: "remove_clip", id: "c1" }], r3);
    v = await shown();
    await stop();
    const stopped = await wait, afterStop = await ask([{ op: "remove_clip", id: "c1" }], r3);
    check("stopping the chat expires its waiting proposal (aborted) and the stopped run's server can propose nothing more (forbidden); nothing written",
      stopped.ok === false && stopped.error.code === "aborted" && afterStop.ok === false && afterStop.error.code === "forbidden" && disk().revision === r3 && (await chat()).proposal === null, { stopped, afterStop });
    await agent.close();
    // two pages: one turned review off while the other still shows it on; the other's send names the mode it shows and is refused, no run starts
    const seqOn = (await chat()).seq, offAgain = await post("/api/chat/review", { on: false }), bad = await post("/api/chat/review", { on: "yes" });
    rmSync(argsAt, { force: true });
    const staleMode = await post("/api/chat", { message: "edit", cli: "claude", review: true }), noMode = await post("/api/chat", { message: "edit", cli: "claude" });
    await new Promise((r) => setTimeout(r, 500));
    check("a send that names a review mode other than the current one is a conflict (one with none is bad_request): no run starts, nothing written",
      staleMode.status === 409 && staleMode.j.error.code === "conflict" && noMode.status === 400 && !existsSync(argsAt) && (await chat()).busy === false && offAgain.j.seq === seqOn + 1, { staleMode: staleMode.j, noMode: noMode.j, seqOn, off: offAgain.j });
    check("review mode turns off again; a mode that is not true/false is bad_request", offAgain.j.review === false && (await chat()).review === false && bad.status === 400, bad.j);
    for (const [how, close] of [["the chat run is stopped", stop], ["the editor closes", async () => { ed.server.closeAllConnections(); ed.server.close(); }]] as const) {
      await post("/api/chat/review", { on: true });
      const again = await launch(true), late = new Client({ name: "chat-agent", version: "1" });
      await late.connect(new StdioClientTransport({ command: again.server.command, args: again.server.args, env: { ...process.env as Record<string, string>, ...again.server.env } }));
      const scratch = join(RP, ".agentcut", "tmp"), held = () => readdirSync(scratch).filter((d) => d.startsWith("proposal-")), media0 = readdirSync(join(RP, "media")).join(), rz = disk().revision;
      const wait = late.callTool({ name: "apply_ops", arguments: { ops: [{ op: "add_sound_effect", kind: "riser", at: 3 }], revision: rz } }).then((r: any) => JSON.parse(r.content[0].text), (e) => ({ ok: false, error: String(e) }));
      await until(async () => (await chat()).proposal, 20_000);
      const had = held().length;
      await close();
      const res = await wait;
      check(`a waiting edit's held media goes when ${how}`, had > 0 && res.ok === false && await until(async () => held().length === 0, 5000) && readdirSync(join(RP, "media")).join() === media0 && disk().revision === rz, { had, res, held: held() });
      await late.close();
    }
  } finally { process.env.PATH = PATH; delete process.env.AGENTCUT_TTS_URL; for (const f of after) f(); ed.server.close(); }
  const noLock = spawnSync(cmd[0], cmd.slice(1), { env: { ...env, AGENTCUT_PROJECT: RP, AGENTCUT_REVIEW_URL: "http://127.0.0.1:9/api/chat/proposal" }, input: "", encoding: "utf8", timeout: 30_000 });
  check("a review address without the project lock refuses to start (exit 2): review is only for the editor's locked session", noLock.status === 2 && /AGENTCUT_LOCK_PROJECT/.test(noLock.stderr), { status: noLock.status, err: noLock.stderr.slice(-300) });
}
{ // the UI chat's limits and frame (opt-in): a scoped run's locked MCP server refuses edits outside them, and a pointed frame is shared only with consent
  const { startUi } = await import("../src/ui.ts");
  const SP = join(tmp, "scope-proj"), bin = join(tmp, "scope-bin"), argsAt = join(tmp, "scope.args"), pidAt = join(tmp, "scope.pid");
  const made = await call("create_project", { path: SP, preset: "square" });
  await call("apply_ops", { project: SP, revision: made.json.revision, ops: [
    { op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2, id: "s1" }, { op: "add_clip", track: "main", src: join(tmp, "a.mp4"), in: 1, duration: 2, speed: 2, id: "s2" },
    { op: "add_clip", track: "overlay", type: "color", color: "#ff0000", at: 2.5, duration: 1, id: "box", size: [200, 200], position: "top_left" },
  ] });
  const ed = await startUi(SP, { port: 0 }), post = async (path: string, body: unknown) => { const r = await fetch(ed.url + path.slice(1), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() as any }; };
  const chat = async () => (await (await fetch(ed.url + "api/chat")).json()) as any;
  const disk = () => JSON.parse(readFileSync(join(SP, "project.json"), "utf8"));
  fakeBin(bin, "claude", `${ARGS}fs.writeFileSync(${JSON.stringify(argsAt)}, JSON.stringify(args)); fs.writeFileSync(${JSON.stringify(argsAt + ".msg")}, fs.readFileSync(0)); await hold(${JSON.stringify(pidAt)});`);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  const stop = async () => { await post("/api/chat/stop", {}); await until(async () => !(await chat()).busy, 10_000); };
  try {
    const plain = await post("/api/chat", { message: "edit", cli: "claude", review: false });
    await until(() => argsWritten(argsAt), 20_000);
    const a0: string[] = JSON.parse(readFileSync(argsAt, "utf8")), env0 = mcpServer(a0).env;
    check("chat limits are off by default: no scope reaches the run's server or the agent", plain.j.ok && env0.AGENTCUT_SCOPE === undefined && !/limited this conversation/.test(a0[a0.indexOf("--append-system-prompt") + 1]), env0);
    const sent = async () => { await until(() => argsWritten(argsAt) && existsSync(argsAt + ".msg") && readFileSync(argsAt + ".msg", "utf8") !== "", 20_000); const args: string[] = JSON.parse(readFileSync(argsAt, "utf8")); return { msg: readFileSync(argsAt + ".msg", "utf8"), args, prompt: args[args.indexOf("--append-system-prompt") + 1] }; };
    const bare = await sent();
    check("  with nothing selected the message reaches the agent unchanged, and every run is told to change only what is mentioned, with only on each batch",
      bare.msg === "edit" && /Change only what the person mentions/.test(bare.prompt) && /only=\[/.test(bare.prompt), bare.msg);
    await stop(); rmSync(argsAt, { force: true }); rmSync(argsAt + ".msg", { force: true });
    const pickedRun = await post("/api/chat", { message: "make this brighter", cli: "claude", review: false, selection: { clips: ["s2", "s2"], range: [0.5, 1] } });
    const withSel = await sent();
    check("a selection goes after the message as context: the clip's type, track and times, the marked range and what plays in it; it is no limit",
      pickedRun.j.ok && withSel.msg.startsWith("make this brighter\n\n[") && /"s2" \(video on main, 2-4 s\)/.test(withSel.msg) && withSel.msg.match(/"s2"/g)!.length === 1
      && /range 0\.5-1 s[^\]]*"s1" \(color on main, 0-2 s\)/.test(withSel.msg) && !/"box"/.test(withSel.msg) && /not a limit/.test(withSel.msg) && mcpServer(withSel.args).env.AGENTCUT_SCOPE === undefined, withSel.msg);
    await stop(); rmSync(argsAt, { force: true }); rmSync(argsAt + ".msg", { force: true });
    const refusedSel = [];
    for (const selection of ["s2", [], {}, { clips: [] }, { clips: "s2" }, { clips: [1] }, { clips: [""] }, { range: [2, 1] }, { range: [0] }, { clips: ["s2"], tracks: [] }, { clips: Array.from({ length: 201 }, (_, i) => "c" + i) }])
      refusedSel.push((await post("/api/chat", { message: "x", cli: "claude", review: false, selection })).j.error?.code);
    const unknownSel = await post("/api/chat", { message: "x", cli: "claude", review: false, selection: { clips: ["s2", "gone"] } });
    check("  a malformed or oversized selection is bad_request, an id that is not on the timeline not_found; no run starts",
      refusedSel.every((c) => c === "bad_request") && unknownSel.j.error?.code === "not_found" && /gone/.test(unknownSel.j.error?.message) && !(await chat()).busy && !existsSync(argsAt), { refusedSel, unknownSel: unknownSel.j });
    const scope = { range: [2, 4], clips: ["box"] };
    const run = await post("/api/chat", { message: "edit within limits", cli: "claude", review: false, scope });
    await until(() => argsWritten(argsAt), 20_000);
    const a: string[] = JSON.parse(readFileSync(argsAt, "utf8")), server = mcpServer(a);
    check("a message with limits: the run's locked server gets them (AGENTCUT_SCOPE) and the agent is told", run.j.ok && JSON.parse(server.env.AGENTCUT_SCOPE).range.join() === "2,4"
      && server.env.AGENTCUT_LOCK_PROJECT === "1" && /limited this conversation's edits: only clips that play within 2-4 s/.test(a[a.indexOf("--append-system-prompt") + 1]), server.env);
    const agent = new Client({ name: "chat-agent", version: "1" });
    await agent.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...server.env } }));
    const callA = callOn(agent), rev = async () => (await callA("project_info")).json.revision as number;
    const r0 = await rev();
    const outRange = await callA("apply_ops", { revision: r0, ops: [{ op: "update_clip", id: "s1", set: { color: "#00ff00" } }] });
    const ripple = await callA("apply_ops", { revision: r0, ops: [{ op: "trim_clip", id: "s1", trim_end: 0.5 }] });
    const protectedClip = await callA("apply_ops", { revision: r0, ops: [{ op: "update_clip", id: "box", set: { opacity: 0.5 } }] });
    const bypass = [await callA("undo", { revision: r0 }), await callA("redo", { revision: r0 }), await callA("prepare", {})];
    check("the scoped run's server refuses a change outside the range, a ripple from inside it that moves a later clip, and the protected clip (out_of_scope); undo, redo and prepare are forbidden; nothing written",
      [outRange, ripple, protectedClip].every((x) => x.json.error?.code === "out_of_scope") && /'s2'/.test(ripple.json.error?.message) && bypass.every((b) => b.json.error?.code === "forbidden") && disk().revision === r0,
      { outRange: outRange.json.error, ripple: ripple.json.error, protectedClip: protectedClip.json.error, bypass: bypass.map((b) => b.json.error?.code) });
    const altsOff = await callA("propose_alternatives", { revision: r0, alternatives: [{ label: "a", ops: [] }, { label: "b", ops: [] }] });
    check("  outside review mode propose_alternatives is forbidden: there is no person choosing", altsOff.json.error?.code === "forbidden" && disk().revision === r0, altsOff.json);
    const okEdit = await callA("apply_ops", { revision: r0, ops: [{ op: "update_clip", id: "s2", set: { opacity: 0.9 } }] });
    check("  an edit inside the limits applies, once", okEdit.json.ok && okEdit.json.revision === r0 + 1 && disk().revision === r0 + 1, okEdit.json);
    { // a voiceover outside the limits: refused before any request to the speech provider (a stand-in counts them: each would be a charge)
      let hits = 0;
      const srv = (await import("node:http")).createServer((q, s) => { q.resume(); q.on("end", () => { hits++; s.writeHead(500); s.end(); }); });
      await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
      const ttsAgent = new Client({ name: "chat-agent", version: "1" });
      await ttsAgent.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...server.env, AGENTCUT_TTS_URL: `http://127.0.0.1:${(srv.address() as any).port}/v1` } }));
      const vo = await callOn(ttsAgent)("apply_ops", { revision: r0 + 1, ops: [{ op: "add_voiceover", text: "Hello there.", voice: "openai:alloy", at: 5 }] });
      await ttsAgent.close(); srv.close();
      const media = existsSync(join(SP, "media")) ? readdirSync(join(SP, "media")).filter((f) => f.startsWith("vo-")) : [];
      check("  a voiceover outside the limits is out_of_scope with no request to the speech provider and no file written", vo.json.error?.code === "out_of_scope" && hits === 0 && media.length === 0 && disk().revision === r0 + 1, { vo: vo.json.error ?? vo.json, hits, media });
    }
    { // only: the clips one batch may change; a refused batch that speaks makes no speech request either
      let hits = 0;
      const srv = (await import("node:http")).createServer((q, s) => { q.resume(); q.on("end", () => { hits++; s.writeHead(500); s.end(); }); });
      await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
      const { AGENTCUT_SCOPE: _scope, ...unscoped } = server.env;
      const namer = new Client({ name: "chat-agent", version: "1" });
      await namer.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...unscoped, AGENTCUT_TTS_URL: "http://127.0.0.1:" + (srv.address() as any).port + "/v1" } }));
      const named = callOn(namer), r1 = await rev();
      const limited = new Client({ name: "chat-agent", version: "1" });
      await limited.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...server.env } }));
      const shortsAt = join(SP, "renders", "shorts"), making = await callOn(limited)("make_shorts", { picks: [{ start: 0, end: 1 }], output: shortsAt });
      check("make_shorts is refused while the chat's edits are limited", making.json.error?.code === "forbidden" && /limited/.test(making.json.error.message) && !existsSync(shortsAt), making.json);
      await limited.close();
      const recolor = { op: "update_clip", id: "s1", set: { color: "#00ff00" } };
      const other = await named("apply_ops", { revision: r1, ops: [recolor], only: ["s2"] });
      const speaking = await named("apply_ops", { revision: r1, ops: [{ op: "add_voiceover", text: "Hello there.", voice: "openai:alloy", at: 5 }, recolor], only: [] });
      const dry = await named("apply_ops", { ops: [recolor], dry_run: true, only: ["s2"] });
      check("apply_ops only: a change to a clip not named is out_of_scope (a dry run too) with no request to the speech provider; nothing is written",
        [other, speaking, dry].every((x) => x.json.error?.code === "out_of_scope") && /'s1'/.test(other.json.error?.message) && hits === 0 && disk().revision === r1, { other: other.json, speaking: speaking.json, dry: dry.json, hits });
      const ok = await named("apply_ops", { revision: r1, ops: [recolor], only: ["s1"] });
      check("  a change to the named clip applies", ok.json.ok && disk().revision === r1 + 1, ok.json);
      await namer.close(); srv.close();
    }
    await agent.close(); await stop(); rmSync(argsAt, { force: true });
    // review mode with limits: an out-of-scope proposal is refused before the person sees it
    await post("/api/chat/review", { on: true });
    await post("/api/chat", { message: "review", cli: "claude", review: true, scope: { clips: ["box"] } });
    await until(() => argsWritten(argsAt), 20_000);
    const ar: string[] = JSON.parse(readFileSync(argsAt, "utf8")), rs = mcpServer(ar);
    const reviewer = new Client({ name: "chat-agent", version: "1" });
    await reviewer.connect(new StdioClientTransport({ command: rs.command, args: rs.args, env: { ...process.env as Record<string, string>, ...rs.env } }));
    const r1 = disk().revision, prop = await callOn(reviewer)("apply_ops", { revision: r1, ops: [{ op: "remove_clip", id: "box" }] });
    check("  in review mode the limits hold too: a proposal that touches a protected clip is out_of_scope and never shown", prop.json.error?.code === "out_of_scope" && (await chat()).proposal === null && disk().revision === r1, prop.json);
    const named = callOn(reviewer), recolor = [{ op: "update_clip", id: "s1", set: { color: "#0000ff" } }], title = [{ op: "add_clip", track: "text", text: "ONE", at: 0, duration: 1 }];
    const shortsAt = join(SP, "renders", "shorts"), making = await named("make_shorts", { picks: [{ start: 0, end: 1 }], output: shortsAt });
    check("  make_shorts is refused in review mode: the person starts a write", making.json.error?.code === "forbidden" && /review/.test(making.json.error.message) && !existsSync(shortsAt), making.json);
    const single = await named("apply_ops", { revision: r1, ops: recolor, only: ["s2"] });
    const alts = await named("propose_alternatives", { revision: r1, only: ["s2"], alternatives: [{ label: "title", ops: title }, { label: "blue", ops: recolor }] });
    check("  a review proposal and each alternative keep to only: refused before the person sees it, naming the alternative",
      [single, alts].every((x) => x.json.error?.code === "out_of_scope") && /alternative 2 \(blue\)/.test(alts.json.error?.message) && (await chat()).proposal === null && disk().revision === r1, { single: single.json, alts: alts.json });
    const waiting = named("apply_ops", { revision: r1, ops: recolor, only: ["s1"] });
    await until(async () => (await chat()).proposal, 20_000);
    const view = (await chat()).proposal, approved = await post("/api/chat/approve", { id: view?.id }), got = await waiting;
    check("  a proposal that keeps to only carries it, and approval applies it", view?.only?.join() === "s1" && approved.j.ok && got.json.ok && disk().revision === r1 + 1, { view, approved: approved.j, got: got.json });
    await reviewer.close(); await stop(); rmSync(argsAt, { force: true }); rmSync(argsAt + ".msg", { force: true });
    await post("/api/chat/review", { on: false });
    const badScope = await post("/api/chat", { message: "x", cli: "claude", review: false, scope: { range: [3, 1] } });
    check("a malformed scope is bad_request and starts no run", badScope.status === 400 && !existsSync(argsAt) && !(await chat()).busy, badScope.j);

    // frame feedback: the frame the person points at, its region, the clips drawn there with clip and source time; shared only with consent
    const r2 = disk().revision, region = [0, 0, 0.3, 0.3];
    const noConsent = await post("/api/chat", { message: "look", cli: "claude", review: false, frame: { revision: r2, t: 2.8, region } });
    const stale = await post("/api/chat", { message: "look", cli: "claude", review: false, frame: { revision: r2 - 1, t: 2.8, region, consent: true } });
    const badRegion = await post("/api/chat", { message: "look", cli: "claude", review: false, frame: { revision: r2, t: 2.8, region: [0.9, 0, 0.3, 0.3], consent: true } });
    const previews = () => (existsSync(join(SP, "previews", "chat")) ? readdirSync(join(SP, "previews", "chat")) : []);
    check("a frame without consent is bad_request; one of a revision that is not the project's is a conflict; a region past the frame is bad_request; no run starts and no picture is written",
      noConsent.status === 400 && /consent/.test(noConsent.j.error.message) && stale.status === 409 && stale.j.error.code === "conflict" && badRegion.status === 400 && !existsSync(argsAt) && previews().length === 0,
      { noConsent: noConsent.j, stale: stale.j, badRegion: badRegion.j });
    const pointed = await post("/api/chat", { message: "what is this red box?", cli: "claude", review: false, frame: { revision: r2, t: 2.8, region, consent: true } });
    await until(() => msgWritten(argsAt + ".msg"), 20_000);
    const f = pointed.j.frame, msg = readFileSync(argsAt + ".msg", "utf8"), img = f && readFileSync(f.image);
    const fresh = await call("preview_frame", { project: SP, t: 2.8, scale: 0.5 });
    check("a frame with consent: the exact picture of that revision and time is written to previews/chat and sent with the message, with the region and the clips there (top first) with their clip and source times",
      pointed.j.ok && f.revision === r2 && f.t === 2.8 && f.region.join() === region.join() && f.clips[0]?.id === "box" && f.clips[0].clip_t === 0.3 && f.clips[0].source_t === null
      && f.clips[1]?.id === "s2" && f.clips[1].clip_t === 0.8 && f.clips[1].source_t === 2.6 && img[0] === 0xff && img[1] === 0xd8 && f.image.startsWith(join(SP, "previews", "chat"))
      && Buffer.from(fresh.images[0].data, "base64").equals(img) && msg.startsWith("what is this red box?") && msg.includes(f.image) && /box \(color on overlay, clip time 0\.3 s\)/.test(msg) && /source time 2\.6 s/.test(msg),
      { f, msg });
    await stop();
  } finally { process.env.PATH = PATH; ed.server.close(); }
  const scopeNoLock = spawnSync(cmd[0], cmd.slice(1), { env: { ...env, AGENTCUT_PROJECT: SP, AGENTCUT_SCOPE: JSON.stringify({ clips: ["x"] }) }, input: "", encoding: "utf8", timeout: 30_000 });
  const scopeBad = spawnSync(cmd[0], cmd.slice(1), { env: { ...env, AGENTCUT_PROJECT: SP, AGENTCUT_LOCK_PROJECT: "1", AGENTCUT_SCOPE: "{not json" }, input: "", encoding: "utf8", timeout: 30_000 });
  check("a scope without the project lock, or one that is not a scope, refuses to start (exit 2)", scopeNoLock.status === 2 && /AGENTCUT_LOCK_PROJECT/.test(scopeNoLock.stderr) && scopeBad.status === 2 && /AGENTCUT_SCOPE/.test(scopeBad.stderr),
    { noLock: [scopeNoLock.status, scopeNoLock.stderr.slice(0, 300)], bad: [scopeBad.status, scopeBad.stderr.slice(0, 300)] });
}
{ // remove_fillers over a stand-in whisper.cpp: listed, and the same cut through the CLI and through MCP
  const dir = join(tmp, "fillers"), bin = join(dir, "bin"), heard = join(dir, "heard.json"), model = join(dir, "model.bin"), media = join(dir, "talk.wav");
  mkdirSync(bin, { recursive: true });
  writeFileSync(model, "");
  writeFileSync(heard, JSON.stringify({ result: { language: "en" }, transcription: ([["Hi", 200, 600], ["um,", 800, 1200], ["there", 1500, 2000], ["like", 2200, 2600]] as const).map(([text, from, to]) => ({ text: ` ${text}`, offsets: { from, to } })) }));
  fakeBin(bin, "whisper-cli", `${ARGS}fs.copyFileSync(${JSON.stringify(heard)}, after("-of") + ".json");`);
  // four bursts of sound between pauses; the engine times the words off their sound
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,0.2,0.6)+between(t,0.85,1.15)+between(t,1.45,2)+between(t,2.25,2.6))':s=48000:d=3", media]);
  const fenv: Record<string, string> = { ...env, PATH: `${bin}${delimiter}${process.env.PATH}`, AGENTCUT_WHISPER_MODEL: model, AGENTCUT_AUTHOR: "cli" };
  const cli = (args: string[]) => JSON.parse(spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), ...args], { encoding: "utf8", env: fenv }).stdout);
  const C = join(dir, "cli"), M = join(dir, "mcp");
  for (const P of [C, M]) {
    cli(["init", P, "--preset", "square"]);
    cli(["op", "add_clip", "track=voice", `src=${media}`, "id=talk", "-p", P, "--revision", "0"]);
  }
  const words = cli(["op", "remove_fillers", "id=talk", 'words=["there"]', "-p", C, "--revision", "1", "--dry-run"]);
  check("remove_fillers takes a words list on the CLI", words.results?.[0]?.removed?.map((w: any) => w.text).join() === "there", words);
  const listed: any = cli(["ops"]), viaCli = cli(["op", "remove_fillers", "id=talk", "-p", C, "--revision", "1"]);
  const c = new Client({ name: "agentcut-fillers-test", version: "1" });
  await c.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: fenv }));
  const callF = callOn(c), caps: any = (await callF("capabilities")).json;
  const viaMcp: any = (await callF("apply_ops", { project: M, revision: 1, ops: [{ op: "remove_fillers", id: "talk" }] })).json;
  await c.close();
  const want = { segments: 2, removed: [{ text: "um,", start: 0.85, end: 1.15 }], left_in: [], removed_seconds: 0.3 };
  const got = (r: any) => r && { segments: r.segments?.length, removed: r.removed?.map((w: any) => ({ text: w.text, start: +w.start.toFixed(2), end: +w.end.toFixed(2) })), left_in: r.left_in, removed_seconds: +r.removed_seconds?.toFixed(2) };
  check("remove_fillers is listed by capabilities and the ops reference", caps.ops.includes("remove_fillers") && JSON.stringify(listed).includes("remove_fillers"), listed.ok);
  check("remove_fillers cuts the same through the CLI and MCP", JSON.stringify(got(viaCli.results?.[0])) === JSON.stringify(want) && JSON.stringify(got(viaMcp.results?.[0])) === JSON.stringify(want), { viaCli, viaMcp });
}

{ // words and cut_words: the same words, takes and cut through the CLI and through MCP
  const dir = join(tmp, "takes"), bin = join(dir, "bin"), heard = join(dir, "heard.json"), model = join(dir, "model.bin"), media = join(dir, "talk.wav");
  mkdirSync(bin, { recursive: true });
  writeFileSync(model, "");
  const said = (text: string, from: number, to: number) => text.split(" ").map((w, i, all) => ({ text: ` ${w}`, offsets: { from: Math.round(from + ((to - from) * i) / all.length), to: Math.round(from + ((to - from) * (i + 1)) / all.length) } }));
  writeFileSync(heard, JSON.stringify({ result: { language: "en" }, transcription: [...said("So the first thing", 200, 1400), ...said("so the first thing is light.", 2100, 3900)] }));
  fakeBin(bin, "whisper-cli", `${ARGS}fs.copyFileSync(${JSON.stringify(heard)}, after("-of") + ".json");`);
  // one stretch of sound from 0.2 s to the end of the last word, but for the pause between the two takes: the words come back at these times
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*440*t)*(between(t,0.2,1.4)+between(t,2.1,3.9))':s=48000:d=4", media]);
  const wenv: Record<string, string> = { ...env, PATH: `${bin}${delimiter}${process.env.PATH}`, AGENTCUT_WHISPER_MODEL: model, AGENTCUT_AUTHOR: "cli" };
  const cli = (args: string[]) => JSON.parse(spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), ...args], { encoding: "utf8", env: wenv }).stdout);
  const C = join(dir, "cli"), M = join(dir, "mcp");
  for (const P of [C, M]) {
    cli(["init", P, "--preset", "square"]);
    cli(["op", "add_clip", "track=voice", `src=${media}`, "id=talk", "-p", P, "--revision", "0"]);
  }
  const c = new Client({ name: "agentcut-words-test", version: "1" });
  await c.connect(new StdioClientTransport({ command: cmd[0], args: cmd.slice(1), env: wenv }));
  const callF = callOn(c), viaCli = cli(["words", "talk", "-p", C]), viaMcp: any = (await callF("clip_words", { project: M, id: "talk" })).json;
  const read = (r: any) => r && { words: r.words?.map((w: any) => w.text).join(" "), takes: r.takes?.map((g: any) => ({ cut: g.cut, stays: g.stays, say: g.takes.map((x: any) => x.text), reason: g.takes[0].reason })) };
  const want = { words: "So the first thing so the first thing is light.", takes: [{ cut: [[0, 3]], stays: 1, say: ["So the first thing", "so the first thing is light."], reason: "restart" }] };
  check("words and clip_words give the same words and takes", JSON.stringify(read(viaCli)) === JSON.stringify(want) && JSON.stringify(read(viaMcp)) === JSON.stringify(want) && !!viaCli.transcript && !!viaMcp.transcript, { viaCli, viaMcp });
  const cutCli = cli(["op", "cut_words", "id=talk", `transcript=${viaCli.transcript}`, "ranges=[[0,3]]", "-p", C, "--revision", "1"]);
  const cutMcp: any = (await callF("apply_ops", { project: M, revision: 1, ops: [{ op: "cut_words", id: "talk", transcript: viaMcp.transcript, ranges: [[0, 3]] }] })).json;
  const got = (r: any) => r?.results?.[0] && { cut: r.results[0].cut?.map((x: any) => x.text), removed: r.results[0].removed_seconds, restore: r.results[0].restore?.map((x: any) => [x.op, x.from]) };
  check("cut_words cuts the same through the CLI and MCP, with the call that puts it back", JSON.stringify(got(cutCli)) === JSON.stringify(got(cutMcp)) && JSON.stringify(got(cutCli)) === JSON.stringify({ cut: ["So the first thing"], removed: 2, restore: [["restore_range", 0]] }), { cutCli, cutMcp });
  const stale: any = (await callF("apply_ops", { project: M, revision: cutMcp.revision, ops: [{ op: "cut_words", id: "talk", transcript: "0".repeat(16), ranges: [[4, 5]] }] })).json;
  check("words that are not the ones read are refused with a hint through MCP", stale.ok === false && stale.error?.code === "stale_transcript" && !!stale.error.hint, stale);

  // the rough cut of the same file: the same list, arguments and cut through both
  const C2 = join(dir, "cli-rough"), M2 = join(dir, "mcp-rough");
  for (const P of [C2, M2]) {
    cli(["init", P, "--preset", "square"]);
    cli(["op", "add_clip", "track=voice", `src=${media}`, "id=talk", "-p", P, "--revision", "0"]);
  }
  const listCli = cli(["suggest-cuts", "talk", "--min-silence", "0.5", "--keep-silence", "0.3", "--fillers", "light", "-p", C2]);
  const listMcp: any = (await callF("suggest_cuts", { project: M2, id: "talk", min_silence: 0.5, keep_silence: 0.3, fillers: ["light"] })).json;
  const listed2 = (r: any) => r && { list: typeof r.list, cuts: r.cuts?.map((x: any) => [x.cut, x.kind, x.text, x.saves_seconds]), not: r.not_proposed?.map((x: any) => [x.kind, x.text]), saves: r.saves_seconds };
  check("suggest-cuts and suggest_cuts give the same list for the same settings", JSON.stringify(listed2(listCli)) === JSON.stringify(listed2(listMcp)) && listCli.cuts?.map((x: any) => x.kind).join() === "take,silence" && listCli.not_proposed?.[0]?.text === "light.", { listCli, listMcp });
  const settings = { min_silence: 0.5, keep_silence: 0.3, fillers: ["light"] };
  const roughCli = cli(["op", "rough_cut", "id=talk", `list=${listCli.list}`, "cuts=[1,2]", "min_silence=0.5", "keep_silence=0.3", 'fillers=["light"]', "-p", C2, "--revision", "1"]);
  const roughMcp: any = (await callF("apply_ops", { project: M2, revision: 1, ops: [{ op: "rough_cut", id: "talk", list: listMcp.list, cuts: [1, 2], ...settings }] })).json;
  const done = (r: any) => r?.results?.[0] && { cut: r.results[0].cut?.map((x: any) => [x.cut, x.kind]), removed: r.results[0].removed_seconds, restore: r.results[0].restore?.map((x: any) => [x.op, x.from]) };
  check("  and rough_cut cuts them the same", !!done(roughCli) && JSON.stringify(done(roughCli)) === JSON.stringify(done(roughMcp)), { roughCli, roughMcp });
  const badCli = cli(["suggest-cuts", "talk", "--keep-silence", "5", "-p", C2]), badMcp: any = (await callF("suggest_cuts", { project: M2, id: "talk", keep_silence: 5 })).json;
  check("  and both refuse the same settings the same way", badCli.error?.code === "bad_value" && !!badCli.error.hint && JSON.stringify(badCli.error) === JSON.stringify(badMcp.error), { badCli, badMcp });
  await c.close();
}

// ---------------------------------------------------------------- large deletion guard: the agent entry points
console.log("large deletion");
{
  const P = join(tmp, "large-proj"), made = await call("create_project", { path: P, preset: "square" });
  const ids = ["k0", "k1", "k2", "k3", "k4"], add = ids.map((id, i) => ({ op: "add_clip", track: "main", type: "color", color: `#${i}${i}${i}${i}${i}${i}`, duration: 1, id }));
  const built = (await call("apply_ops", { project: P, revision: made.json.revision, ops: add })).json, drop = ids.slice(1).map((id) => ({ op: "remove_clip", id }));
  const disk = () => readFileSync(join(P, "project.json"), "utf8"), saved = disk();
  const no = (await call("apply_ops", { project: P, revision: built.revision, ops: drop })).json;
  const dry = (await call("apply_ops", { project: P, dry_run: true, ops: drop })).json;
  check("apply_ops refuses a large deletion (large_delete, a dry run too) and saves nothing", no.error?.code === "large_delete" && dry.error?.code === "large_delete" && no.error.deleted?.clips === 4 && /allow_large_delete/.test(no.error.hint) && disk() === saved, { no, dry });
  const yes = (await call("apply_ops", { project: P, revision: built.revision, ops: drop, allow_large_delete: true })).json;
  check("  allow_large_delete applies it at the revision the refusal did not use", yes.ok === true && yes.revision === built.revision + 1, yes);
  const back = (await call("undo", { project: P, revision: yes.revision })).json;
  const named = (await call("apply_ops", { project: P, revision: back.revision, ops: drop, only: ids.slice(1) })).json;
  check("  undo is not stopped, and only naming the deleted clips applies it", back.ok === true && named.ok === true, { back, named });
  const again = (await call("undo", { project: P, revision: named.revision })).json;

  const run = (args: string[]) => runCli([...args, "-p", P], { author: "cli" });
  const rev = String(again.revision), before = disk(), ops = JSON.stringify(drop);
  const refused = [run(["apply", "--ops", ops, "--revision", rev]), run(["apply", "--ops", ops, "--dry-run"]), run(["op", "remove_track", "id=main", "--revision", rev])];
  check("the CLI's apply and op refuse it too and save nothing", refused.every((r) => r.status !== 0 && r.json?.error?.code === "large_delete") && disk() === before, refused.map((r) => r.json ?? r.stderr));
  const applied = run(["apply", "--ops", ops, "--revision", rev, "--allow-large-delete"]);
  run(["undo", "--revision", String(applied.json?.revision)]);
  const op = run(["op", "remove_track", "id=main", "--revision", String(Number(applied.json?.revision) + 1), "--allow-large-delete"]);
  check("  --allow-large-delete applies it", applied.json?.ok === true && op.json?.ok === true, [applied.json ?? applied.stderr, op.json ?? op.stderr]);
}

await client.close();
console.log(`${failures() ? `✗ ${failures()} failed` : "OK - MCP checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
