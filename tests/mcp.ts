// MCP end-to-end: spawns the server over stdio, exercises the main tools like an agent would.
// Run: bun tests/mcp.ts
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { check, failures, ff, removeTmp } from "./harness.ts";

const cmd = process.env.AGENTCUT_MCP ? [process.env.AGENTCUT_MCP] : [process.execPath, resolve(import.meta.dir, "../src/mcp.ts")];
const tmp = mkdtempSync(join(tmpdir(), "agentcut-mcp-"));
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
const sh = await call("contact_sheet", { count: 6 });
check("contact_sheet returns image", sh.images.length === 1);
const rd = await call("render", { draft: true, wait_seconds: 60 });
check("render draft", rd.json.ok && rd.json.status === "done" && rd.json.result.frames > 0, rd.json);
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
const gone = await call("render_status", { job_id: "nope", wait_seconds: 0 });
check("render_status of an unknown job: not_found with a hint to re-run prepare/render", !gone.json.ok && gone.json.error.code === "not_found" && /prepare|render/.test(gone.json.error.hint ?? ""), gone.json);
const V = (await call("timeline_schema")).json.timeline.version;
check("timeline_schema reports the version a new project carries", Number.isInteger(V) && JSON.parse(readFileSync(join(tmp, "p", "project.json"), "utf8")).version === V, V);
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
  await c2.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", "--preload", stub, resolve(import.meta.dir, "../src/mcp.ts")], env: { ...env, AGENTCUT_UV: uv2 } }));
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
  fakeBin(bin, "whisper-cli", `${ARGS}fs.appendFileSync(${JSON.stringify(join(tmp, "asr.runs"))}, "run\\n");
if (after("-m")) fs.writeFileSync(${JSON.stringify(join(tmp, "asr.model"))}, after("-m") + "\\n");
if (after("-of")) fs.writeFileSync(after("-of") + ".json", after("-l") === "en"
  ? '{"transcription":[{"text":"um","offsets":{"from":200,"to":300}},{"text":"uh","offsets":{"from":700,"to":800}}]}'
  : ${JSON.stringify('{"result":{"language":"vi"},"transcription":[{"text":" Hi","offsets":{"from":200,"to":500}}]}')});`);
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
  const talk = await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "voice", id: "dialogue", src: join(tmp, "talk.wav") }] });
  const base = talk.json.revision, before = readFileSync(join(TP, "project.json"), "utf8");
  const tc = (await call6("transcript_cues", { id: "dialogue", language: "vi", model })).json;
  const tc2 = (await call6("transcript_cues", { asset: tc.asset, language: "vi", model, offset: 1 })).json;
  const cap = (await call6("capabilities", {})).json;
  check("the transcript tools and ops are discoverable; cue and word IDs are stable across views and pages",
    ["transcript_cues", "rough_cut", "shortlist_to_ops"].every((n) => names.includes(n) && cap.transcript_tools?.[n])
    && cap.ops.includes("remove_words") && cap.ops.includes("shortlist_to_ops") && tc.revision === base && tc.cues[0].id === "c1" && tc.cues[0].words[0].index === 0
    && tc.cues[0].words[0].on === true && tc2.cues.length === 0 && tc2.fingerprint === tc.fingerprint, { tc, tc2 });
  const refined = (await call6("transcript_cues", { id: "dialogue", language: "vi", model, refine: true })).json;
  const refined2 = (await call6("transcript_cues", { id: "dialogue", language: "vi", model, refine: { search_ms: 120, noise_db: -38 } })).json;
  check("equivalent refinement parameters reuse a stable fingerprint distinct from the raw transcript", refined.ok && refined.fingerprint !== tc.fingerprint
    && refined2.fingerprint === refined.fingerprint && refined.cues[0].words[0].index === 0, { refined, refined2 });
  const rough = (await call6("rough_cut", { id: "dialogue", model, language: "vi", options: { fillers: ["hi"] } })).json;
  const edit = { op: "remove_words", id: "dialogue", from: 0, to: 0, fingerprint: tc.fingerprint, model, language: "vi" };
  const rr = (await call6("apply_ops", { dry_run: true, revision: base, ops: rough.ops })).json;
  const rw = (await call6("apply_ops", { dry_run: true, revision: base, ops: [edit] })).json;
  check("rough_cut returns an applicable proposal; remove_words cuts the equivalent span without writing on dry-run",
    rough.revision === base && rough.cuts[0].reasons[0].kind === "filler" && rr.ok && rw.ok && rw.results[0].segments.length === 2
    && rr.results[0].removed_seconds === rw.results[0].removed_seconds && readFileSync(join(TP, "project.json"), "utf8") === before, { rough, rr, rw });
  const broken = (await call6("apply_ops", { revision: base, ops: [edit, { ...edit, to: 99 }] })).json;
  check("an invalid word index rolls back the entire batch", broken.error?.code === "out_of_range" && readFileSync(join(TP, "project.json"), "utf8") === before, broken);
  const request = { asset: tc.asset, model, language: "vi", fingerprint: tc.fingerprint, selections: [{ start_cue: "c1", end_cue: "c1", title: "Hook", reason: "standalone" }] };
  const draft = (await call6("shortlist_to_ops", request)).json;
  const badCue = (await call6("shortlist_to_ops", { ...request, selections: [{ ...request.selections[0], end_cue: "c9" }], dry_run: false, revision: base })).json;
  const stale = (await call6("shortlist_to_ops", { ...request, fingerprint: refined.fingerprint, dry_run: false, revision: base })).json;
  check("cue shortlist dry-runs by default and invalid cues or mismatched fingerprints leave the timeline alone",
    draft.dry_run && draft.ops[0].op === "add_clip" && draft.ops[0].track === "voice" && draft.revision === base && badCue.error?.code === "out_of_range"
    && stale.error?.code === "stale_source" && readFileSync(join(TP, "project.json"), "utf8") === before, { draft, badCue, stale });
  const saved = (await call6("shortlist_to_ops", { ...request, dry_run: false, revision: draft.revision })).json;
  const conflict = (await call6("shortlist_to_ops", { ...request, dry_run: false, revision: draft.revision })).json;
  check("the reviewed cue shortlist saves once; replay against the dry-run revision conflicts", saved.ok && saved.revision === base + 1 && conflict.error?.code === "conflict", { saved, conflict });
  const video = join(tmp, "dialogue.mkv");
  spawnSync("ffmpeg", ["-v", "error", "-y", "-i", join(tmp, "a.mp4"), "-i", join(tmp, "talk.wav"), "-c", "copy", "-shortest", video]);
  await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "main", type: "color", color: "#222222", duration: 2 },
    { op: "add_clip", track: "main", id: "with-transition", src: video, duration: 2, transition: { type: "crossfade", duration: 1 } }] });
  const transition = (await call6("rough_cut", { id: "with-transition", model, language: "en" })).json;
  const transitionDry = (await call6("apply_ops", { dry_run: true, revision: transition.revision, ops: transition.ops })).json;
  check("rough_cut adjusts earlier ops when a later cut shortens the incoming magnetic transition",
    transition.cuts.length === 2 && transition.ops[0].start === 1.7 && transition.ops[1].start === 1.5 && transitionDry.ok
    && transitionDry.results.every((x: any) => x.removed_seconds === 0.1), { transition, transitionDry });
  writeFileSync(join(tmp, "a-staged.wav"), readFileSync(join(tmp, "talk.wav")));
  // zed counts the stand-in engine's runs (asr.runs) during the batch: each round copies the file anew, so a round that analysed the copy instead of the original
  // would miss every time and never settle; at a second run the call is cancelled, so such a batch is a failed row, not a hung suite
  const asrRuns = () => (existsSync(join(tmp, "asr.runs")) ? readFileSync(join(tmp, "asr.runs"), "utf8").split("\n").length - 1 : 0), runs0 = asrRuns();
  const cancel = new AbortController();
  let settled = false;
  const stagedCall = c6.callTool({ name: "apply_ops", arguments: { revision: (await call6("project_info")).json.revision, ops: [
    { op: "import_media", path: join(tmp, "a-staged.wav"), copy: true, id: "staged" },
    { op: "add_clip", track: "voice", asset: "staged", id: "copied-clip" },
    { ...edit, id: "copied-clip", fingerprint: undefined },
  ] } }, undefined, { signal: cancel.signal }).then((r: any) => JSON.parse(r.content.find((x: any) => x.type === "text").text), (e) => ({ cancelled: String(e) })).finally(() => { settled = true; });
  while (!settled && asrRuns() < runs0 + 2) await new Promise((r) => setTimeout(r, 25));
  if (!settled) cancel.abort();
  const staged = { json: await stagedCall };
  check("remove_words can analyze and cut media copied by the same batch",
    staged.json.ok && staged.json.results[2].removed_seconds === 0.3 && existsSync(join(TP, "media", "a-staged.wav")), staged.json);
  check("  the batch transcribes the copy's original once: every round's fresh copy reuses that analysis", asrRuns() === runs0 + 1, { runs: asrRuns() - runs0, result: staged.json });
  const delayed = join(tmp, "delayed.mkv");
  ff("-i", join(tmp, "a.mp4"), "-itsoffset", "1", "-i", join(tmp, "talk.wav"), "-map", "0:v", "-map", "1:a", "-c", "copy", delayed);
  await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "main", src: delayed, id: "delayed" }] });
  const delayedCues = (await call6("transcript_cues", { id: "delayed", model })).json;
  check("clip transcripts preserve the audio stream's lead-in relative to the picture",
    Math.abs(delayedCues.cues?.[0]?.words[0]?.start - 1.1) < 0.02, delayedCues);
  const multistream = join(tmp, "multistream.mkv");
  ff("-i", join(tmp, "a.mp4"), "-i", join(tmp, "talk.wav"), "-itsoffset", "1", "-i", join(tmp, "talk.wav"),
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-disposition:a:0", "0", "-disposition:a:1", "default", "-c", "copy", multistream);
  await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "main", src: multistream, id: "multistream" }] });
  const multiCues = (await call6("transcript_cues", { id: "multistream", model })).json;
  check("clip transcripts use the first audio stream even if a later stream is marked default",
    multiCues.cues?.[0]?.words[0]?.start === 0.2, multiCues);
  const pause = join(tmp, "pause.wav");
  ff("-f", "lavfi", "-i", "aevalsrc=if(between(t\\,1\\,4)\\,0\\,0.1*sin(2000*t)):d=5", pause);
  await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "voice", src: pause, id: "trimmed-pause", in: 0.5, duration: 1.7 }] });
  const trimmed = (await call6("rough_cut", { id: "trimmed-pause", model })).json;
  check("rough_cut leaves a pause alone when the clip plays less than max_silence",
    trimmed.ok && trimmed.cuts.length === 0 && trimmed.ops.length === 0, trimmed);
  const slow = join(tmp, "slow-pause.wav");
  ff("-f", "lavfi", "-i", "aevalsrc=if(between(t\\,1\\,2.2)\\,0\\,0.1*sin(2000*t)):d=4", slow);
  await writeLatest(call6, "apply_ops", { ops: [{ op: "add_clip", track: "voice", src: slow, id: "slow-pause", at: 0, in: 0.5, duration: 4, speed: 0.5 }] });
  const slowed = (await call6("rough_cut", { id: "slow-pause", model })).json;
  check("rough_cut measures the pause threshold and breath margins in timeline seconds at half speed",
    slowed.ok && slowed.ops.length === 1 && Math.abs(slowed.ops[0].start - 1.4) < 0.01 && Math.abs(slowed.ops[0].end - 3) < 0.01, slowed);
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
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const until = async (cond: () => unknown, ms: number) => { const t = performance.now(); for (;;) { const ok = !!cond(); if (ok || performance.now() - t >= ms) return ok; await sleep(25); } };
  const waitPid = async () => { await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0, 10_000); return existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) || 0 : 0; };
  // the stand-in sleeps 60 s, so a child gone within 5 s shows the server stopped it
  const stopped = async (pid: number) => { const ok = pid > 0 && (await until(() => !alive(pid), 5000)); if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL"); return ok; };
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
  await cLocked.close();
  for (const project of [undefined, ""]) { // a lock with no project to lock to fails closed: the server does not start
    const e: Record<string, string> = { ...env, AGENTCUT_LOCK_PROJECT: "1" };
    delete e.AGENTCUT_PROJECT;
    if (project !== undefined) e.AGENTCUT_PROJECT = project;
    for (const [how, launch] of [["mcp server", cmd], ["agentcut mcp", [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "mcp"]]] as const) {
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
    for (const [how, launch] of [["mcp server", cmd], ["agentcut mcp", [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "mcp"]]] as const) for (const reads of [true, false]) {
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
await client.close();
console.log(`${failures() ? `✗ ${failures()} failed` : "OK - MCP checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
