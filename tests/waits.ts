// Waiting for the project lock, the feedback lock or a project.json in use leaves the event loop free: the UI and MCP servers answer other
// requests meanwhile, a cancelled wait writes nothing, and the lock still gives one writer at a time inside one process too.
// Run: bun tests/waits.ts            (needs ffmpeg on PATH)
import "./read-gate.ts"; // first: in place before src/ loads node:fs/promises. A server started with --preload on it also records synchronous reads
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { fakeBin } from "./fake-bin.ts";
import { check, failures, ff, makeTmp, MCP_TS, removeTmp, sleep } from "./harness.ts";

const tmp = makeTmp("waits");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { startUi } = await import("../src/ui.ts");
const source = (f: string) => JSON.stringify(resolve(import.meta.dir, "../src", f));
const worker = resolve(import.meta.dir, "lock-worker.ts");

const media = join(tmp, "still.png");
ff("-f", "lavfi", "-i", "color=c=red:size=64x64", "-frames:v", "1", media);

const project = async (name: string) => {
  const d = join(tmp, name);
  api.create(d, { preset: "square" });
  await api.apply(d, [{ op: "add_marker", t: 1 }], { revision: 0 });
  return d;
};
const lockOf = (d: string) => join(d, ".agentcut", "lock");
const revision = async (d: string) => (await api.info(d)).revision as number;
const entries = (d: string) => api.history(d).undo.length;
/** another process takes the lock and keeps it until the returned function kills it (the dead holder's lock is then reclaimed) */
async function hold(file: string) {
  const ch = spawn(process.execPath, ["--no-install", worker, "hold", file], { stdio: ["ignore", "pipe", "inherit"] });
  await within(10_000, new Promise((ok, no) => { ch.stdout.once("data", ok); ch.once("exit", () => no(new Error("the holder exited"))); }));
  return async () => { if (ch.exitCode !== null || ch.signalCode !== null) return; const gone = new Promise((ok) => ch.once("exit", ok)); ch.kill("SIGKILL"); await gone; };
}
/** `p`, or an error after ms: no row waits without a bound */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`not done in ${ms} ms`)), ms); })]).finally(() => clearTimeout(t));
}
/** a promise, and whether it has ended */
const tracked = <T>(p: Promise<T>) => { const s = { done: false, p: p.then((v) => v, (e: any) => ({ ok: false, error: { code: e.code ?? e.message } }) as T).finally(() => { s.done = true; }) }; return s; };
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: any) => e.code ?? e.message);

console.log("the UI server, while another process holds the project lock");
{
  const d = await project("ui"), ui = await startUi(d, { port: 0 }), rev = await revision(d);
  const call = async (path: string, body?: unknown) => (await fetch(ui.url.replace(/\/$/, "") + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
  for (const [what, path, body, want] of [["an edit", "/api/ops", { ops: [{ op: "add_marker", t: 2 }], revision: rev }, rev + 1], ["an undo", "/api/undo", { revision: rev + 1 }, rev + 2], ["a redo", "/api/redo", { revision: rev + 2 }, rev + 3]] as const) {
    const release = await hold(lockOf(d));
    const write = tracked(call(path, body));
    await sleep(200);
    const read = await within(20_000, call("/api/state")), pending = !write.done;
    await release();
    const done = await within(20_000, write.p);
    check(`${what} that waits: another request is answered meanwhile, then the write is saved`, read.revision === want - 1 && pending && done.ok === true && done.revision === want && (await revision(d)) === want, { pending, read: read.revision, done });
  }
  ui.server.closeAllConnections?.();
  await new Promise((ok) => ui.server.close(ok));
}

console.log("the MCP server, while another process holds a lock");
{
  const d = await project("mcp"), d2 = await project("mcp-cancel");
  await api.apply(d2, [{ op: "add_marker", t: 2 }], { revision: 1 });
  await api.undo(d2, 1, 2); // a redo to give up on, whatever the rows before did
  const client = new Client({ name: "waits-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", MCP_TS], env: process.env as Record<string, string> }));
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const r: any = await client.callTool({ name, arguments: args }, undefined, { signal });
    return JSON.parse(r.content.find((c: any) => c.type === "text").text);
  };
  const feedbackLock = join(process.env.AGENTCUT_HOME!, "feedback", "lock");
  mkdirSync(join(process.env.AGENTCUT_HOME!, "feedback"), { recursive: true });
  const rows = [
    ["an edit (the project lock)", lockOf(d), "apply_ops", { project: d, revision: 1, ops: [{ op: "add_marker", t: 2 }] }, (r: any) => r.revision === 2],
    ["an undo (the project lock)", lockOf(d), "undo", { project: d, revision: 2 }, (r: any) => r.revision === 3 && r.done === 1],
    ["a feedback note (the feedback lock)", feedbackLock, "report_feedback", { kind: "idea", title: "waits" }, (r: any) => r.id === "fb001"],
    ["a feedback summary (the feedback lock)", feedbackLock, "feedback_summary", {}, (r: any) => r.open_notes.length === 1],
    ["resolving a note (the feedback lock)", feedbackLock, "resolve_feedback", { id: "fb001" }, (r: any) => r.status === "resolved"],
  ] as const;
  for (const [what, lock, tool, args, good] of rows) {
    const release = await hold(lock);
    const write = tracked(call(tool, args));
    await sleep(200);
    const read = await within(20_000, call("project_info", { project: d })), pending = !write.done;
    await release();
    const done = await within(20_000, write.p);
    check(`${what} that waits: another call is answered meanwhile, then it succeeds`, read.ok === true && pending && done.ok === true && good(done), { pending, done });
  }
  { // the client gives the call up while it waits: the server stops waiting and writes nothing, also once the lock is free
    const release = await hold(lockOf(d2)), ctl = new AbortController(), rev = await revision(d2), n = entries(d2);
    const write = tracked(call("redo", { project: d2, revision: rev }, ctl.signal));
    await sleep(300);
    ctl.abort();
    await within(20_000, write.p);
    await sleep(300);
    await release(); // well inside the wait limit: a server that had not stopped waiting would take the lock now and write
    await within(20_000, call("project_info", { project: d2 }));
    await sleep(300);
    check("a cancelled call that waits writes nothing", (await revision(d2)) === rev && entries(d2) === n, { rev: await revision(d2) });
  }
  await client.close();
}

console.log("one writer at a time inside one process");
{
  const d = await project("two"), release = await hold(lockOf(d)), dir = join(d, "media");
  const op = [{ op: "import_media", path: media, copy: true }];
  const both = [0, 1].map(() => code(api.apply(d, op, { revision: 1 })));
  await sleep(500);
  const waiting = readdirSync(dir).sort();
  await release();
  const got = (await within(20_000, Promise.all(both))).sort(), left = readdirSync(dir);
  const assets = Object.values((await api.info(d, "json")).timeline!.assets) as any[], asset = assets[0];
  check("two writes at once on one revision: one is saved, the other is a conflict, the history holds one new entry", got.join() === "conflict,ok" && entries(d) === 2 && assets.length === 1, { got, n: entries(d) });
  check("  each waited with its own copy in media/; only the saved one's stays, and it is the one the project names", waiting.length === 2 && left.length === 1 && asset?.path === `media/${left[0]}`, { waiting, left, path: asset?.path });
}

console.log("a cancelled wait");
{
  const d = await project("cancel");
  await api.apply(d, [{ op: "add_marker", t: 2 }], { revision: 1 });
  await api.undo(d, 1, 2);
  const writes: [string, (signal: AbortSignal) => Promise<unknown>][] = [
    ["an edit", (signal: AbortSignal) => api.apply(d, [{ op: "import_media", path: media, copy: true }], { revision: 3, signal })],
    ["an undo", (signal: AbortSignal) => api.undo(d, 1, 3, undefined, signal)],
    ["a redo", (signal: AbortSignal) => api.redo(d, 1, 3, undefined, signal)],
  ];
  for (const [what, run] of writes) {
    const release = await hold(lockOf(d)), ctl = new AbortController(), n = entries(d);
    setTimeout(() => ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })), 300);
    const t = performance.now(), got = await within(20_000, code(Promise.resolve().then(() => run(ctl.signal)))), ms = performance.now() - t;
    await release();
    check(`${what} cancelled while it waits ends early and writes nothing`, got === "aborted" && ms < 5000 && (await revision(d)) === 3 && entries(d) === n && readdirSync(join(d, "media")).length === 0, { got, ms: Math.round(ms) });
  }
  const release = await hold(lockOf(d)), t = performance.now();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 100);
  const got = await within(30_000, code(Promise.resolve().then(() => api.apply(d, [{ op: "add_marker", t: 3 }], { revision: 3 }))));
  clearInterval(timer);
  const ms = performance.now() - t;
  await release();
  check("a lock held past the limit is still `locked` after about 10 s, and timers ran during the wait", got === "locked" && ms >= 9000 && ms < 20_000 && ticks > 40, { got, ms: Math.round(ms), ticks });
}

/** run `body` in a process presented as win32, after `stubs` (they may replace node:fs functions: `fs`, the originals in `real`) */
function child(name: string, stubs: string, body: string) {
  const script = join(tmp, `${name}.ts`);
  writeFileSync(script, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), real = { ...fs };
const busy = (p) => Object.assign(new Error("EPERM: operation not permitted, " + p), { code: "EPERM", path: p });
${stubs}
Object.defineProperty(process, "platform", { value: "win32" });
${body}
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 60_000, env: process.env });
  try { return JSON.parse(r.stdout.trim().split("\n").pop()!); } catch { return { status: r.status, out: r.stdout.slice(-400), err: r.stderr.slice(-800) }; }
}

console.log("project.json in use (Windows)");
{
  const d = await project("in-use");
  await api.apply(d, [{ op: "add_marker", t: 2 }], { revision: 1 });
  await api.undo(d, 1, 2);
  const file = join(d, "project.json");
  const j = child("in-use", `let refusing = false, fail = new Set(), calls = 0;
fs.renameSync = (a, b) => { if (b === ${JSON.stringify(file)}) { calls++; if (refusing || fail.has(calls)) throw busy(b); } return real.renameSync(a, b); };`,
    `const api = await import(${source("api.ts")});
const d = ${JSON.stringify(d)}, rev = async () => (await api.info(d)).revision, n = () => { const h = api.history(d); return [h.undo.length, h.redo.length]; };
const run = async (f) => { try { return { ok: await f() }; } catch (e) { return { code: e.code }; } };
const marker = (t, revision) => api.apply(d, [{ op: "add_marker", t }], { revision, author: "a" });
const out = {};
let at = await rev(), h, r;
refusing = true; setTimeout(() => { refusing = false; }, 300);
r = await run(() => marker(3, at)); out.saved = { code: r.code, at, revision: await rev(), history: n() };
at = await rev(); h = n(); refusing = true; const t = performance.now(); r = await run(() => marker(4, at)); out.kept = { code: r.code, ms: performance.now() - t, same: (await rev()) === at && String(n()) === String(h) };
h = n(); setTimeout(() => { const p = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8")); p.revision = 20; fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(p)); refusing = false; }, 300);
r = await run(() => marker(5, at)); out.overtaken = { code: r.code, revision: await rev(), same: String(n()) === String(h) };
at = await rev(); h = n(); refusing = true; setTimeout(() => { refusing = false; }, 300);
r = await run(() => api.undo(d, 1, at, "a")); out.undone = { code: r.code, at, revision: await rev(), before: h, history: n() };
await run(async () => marker(6, await rev())); await run(async () => marker(7, await rev()));
at = await rev(); h = n(); calls = 0; fail = new Set([2]);
r = await run(() => api.undo(d, 2, at, "a")); out.two = { code: r.code, done: r.ok?.done, at, revision: await rev(), before: h, history: n(), calls };
console.log(JSON.stringify(out));`);
  const moved = (x: any, k: number) => x?.history?.[0] === x?.before?.[0] - k && x?.history?.[1] === x?.before?.[1] + k;
  check("a save over a project.json in use waits without stopping timers, then is saved once: one new entry, the redo stack cleared", j.saved && j.saved.code === undefined && j.saved.revision === j.saved.at + 1 && String(j.saved.history) === "2,0", j);
  check("  one in use past the limit is not_writable after about 5 s, the project and its history unchanged", j.kept?.code === "not_writable" && j.kept.ms >= 4500 && j.kept.ms < 15_000 && j.kept.same, j);
  check("  a project that another writer saved during the wait is a conflict, not overwritten", j.overtaken?.code === "conflict" && j.overtaken.revision === 20 && j.overtaken.same, j);
  check("  an undo over a project.json in use waits the same way, then undoes one step", j.undone && j.undone.code === undefined && j.undone.revision === j.undone.at + 1 && moved(j.undone, 1), j);
  check("  an undo of two steps with the second in use finishes both, once each", j.two?.done === 2 && j.two.revision === j.two.at + 2 && moved(j.two, 2) && j.two.calls === 3, j);
}

console.log("releasing a lock that is held a moment (Windows)");
{
  const lock = join(tmp, "release", "lock");
  mkdirSync(join(tmp, "release"));
  const j = child("release", `let refusing = 0; const intervals = [];
globalThis.setInterval = (cb) => { const t = { cb, cleared: false, unref() { return t; } }; intervals.push(t); return t; };
globalThis.clearInterval = (t) => { if (t) t.cleared = true; };
process.stderr.write = () => true;
fs.rmSync = (p, ...a) => { if (p === ${JSON.stringify(lock)} && refusing) { refusing--; throw busy(p); } return real.rmSync(p, ...a); };`,
    `const { withLock } = await import(${source("project.ts")});
const L = ${JSON.stringify(lock)}, out = {};
refusing = Infinity; const a = withLock(L, () => "a", 300);
refusing = 0; const b = withLock(L, () => { refusing = Infinity; return "b"; }, 300);
out.got = await Promise.all([a, b]);
const running = intervals.filter((t) => !t.cleared);
out.running = running.length; out.held = fs.existsSync(L);
refusing = 0; for (const t of running) t.cb();
out.left = fs.existsSync(L);
const ctl = new AbortController();
refusing = 4;
const c = withLock(L, () => { setTimeout(() => ctl.abort(), 0); return "c"; }, 1000, ctl.signal);
try { out.c = await c; } catch (e) { out.c = "threw " + e.name; }
out.aborted = ctl.signal.aborted; out.after = fs.existsSync(L);
console.log(JSON.stringify(out));`);
  check("a release that waits while this process takes the lock again leaves the newer lock to its own release: one retry runs, and it removes the lock", String(j.got) === "a,b" && j.running === 1 && j.held === true && j.left === false, j);
  check("an abort after the guarded call ran does not turn its result into an error, and the lock is removed", j.c === "c" && j.aborted === true && j.after === false, j);
}

// ---------------------------------------------------------------- waits for a file in use
// Windows refuses to replace or delete a file another process holds open. The refusals are injected, and the process is presented as win32 only
// while one is in force, so the rows run on every OS; the rows at the end hold real files on Windows.

/** run `body` in its own process: refuse("rename" | "rm", path => bool) makes those calls fail as for a file in use until .release() */
function inUse(name: string, body: string) {
  const script = join(tmp, `${name}.ts`);
  writeFileSync(script, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), real = { ...fs };
const { join, dirname, basename } = createRequire(import.meta.url)("node:path");
const platform = process.platform, as = (value) => Object.defineProperty(process, "platform", { value, configurable: true });
const rules = [];
const refuse = (op, match) => { const r = { op, match, on: true, hits: 0, release() { r.on = false; if (!rules.some((x) => x.on && x.hits)) as(platform); } }; rules.push(r); return r; };
const hit = (op, p) => { const r = rules.find((x) => x.op === op && x.on && x.match(String(p))); if (!r) return; r.hits++; as("win32"); const code = op === "rm" ? "EBUSY" : "EPERM"; throw Object.assign(new Error(code + ": " + p), { code, path: String(p) }); };
fs.renameSync = (a, b) => { hit("rename", b); return real.renameSync(a, b); };
fs.rmSync = (p, o) => { hit("rm", p); return real.rmSync(p, o); };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (f) => { const end = Date.now() + 20_000; while (!f()) { if (Date.now() > end) throw new Error("waited too long"); await sleep(5); } };
const run = async (f) => { try { return { ok: await f() }; } catch (e) { return { code: e.code ?? e.message, hint: e.hint }; } };
const parts = (d) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter((f) => String(f).includes(".part-")) : [];
/** start an operation whose refusal \`r\` is released by a timer 200 ms after the first refused try: only a wait that leaves the loop free sees it */
const waited = async (r, start, meanwhile) => {
  let ticks = 0, seen;
  const timer = setInterval(() => ticks++, 20);
  const released = (async () => { await until(() => r.hits > 0 || !r.on); await sleep(200); if (meanwhile) seen = await meanwhile(); r.release(); })();
  const got = await run(start);
  clearInterval(timer);
  r.on = false; await released; r.release();
  return { got, ticks, hits: r.hits, seen };
};
const api = await import(${source("api.ts")});
${body}
process.exit(0);
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 90_000, env: process.env });
  try { return JSON.parse(r.stdout.trim().split("\n").pop()!); } catch { return { status: r.status, out: r.stdout.slice(-600), err: r.stderr.slice(-1500) }; }
}
const lit = (v: unknown) => JSON.stringify(v);
/** the wait succeeded: the refusal was met, timers ran while it lasted, then the operation ended well */
const freed = (x: any) => !!x && x.hits > 0 && x.ticks >= 3 && x.got.code === undefined;

const clip = join(tmp, "clip.mp4");
ff("-f", "lavfi", "-i", "color=c=blue:size=64x64:rate=10", "-f", "lavfi", "-i", "sine=duration=1", "-t", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", clip);
const media1 = async (name: string) => {
  const d = await project(name);
  await api.apply(d, [{ op: "add_clip", track: "main", src: clip, duration: 1 }, { op: "add_clip", track: "text", type: "captions", words: [{ text: "hi", start: 0, end: 0.8 }] }], { revision: 1 });
  return d;
};

console.log("a file in use is waited for with the event loop free: every writer");
{
  const d = await media1("writers"), out = join(tmp, "writers-out");
  mkdirSync(out);
  const j = inUse("writers", `const d = ${lit(d)}, out = ${lit(out)}, SUB = await import(${source("subtitles.ts")});
fs.copyFileSync(${lit(clip)}, join(out, "mux.mp4"));
const rows = {
  frame: ["f.png", (f) => api.frame(d, 0.5, { out: f })],
  captions: ["c.srt", (f) => api.exportCaptions(d, { out: f })],
  timeline: ["t.otio", (f) => api.exportTimeline(d, { out: f })],
  audio: ["a.wav", (f) => api.render(d, { out: f })],
  video: ["v.mp4", (f) => api.render(d, { out: f, draft: true, sheet: false, workers: 1 })],
  still: ["s.png", (f) => api.render(d, { out: f, start: 0.5 })],
  scopes: ["sc.jpg", (f) => api.scopes(d, 0.5, { out: f })],
  feedback: ["r.md", (f) => api.feedback.report(f)],
  subtitles: ["mux.mp4", (f) => SUB.embedSubtitles(f, [{ start: 0, end: 0.8, text: "hi", clip: "x" }])],
  package: ["project.json", () => api.packageProject(d, { out: join(out, "pkg") })],
  catalog: [".json", async () => { const r = await api.moments.index(d, {}); if (r.failed.length || !r.indexed.length) throw Object.assign(new Error("not indexed"), { code: "not_indexed" }); }],
};
const res = {};
for (const [k, [name, act]] of Object.entries(rows)) {
  const f = join(out, name), match = k === "package" ? (p) => basename(p) === name && p.includes("pkg") : k === "catalog" ? (p) => basename(p).startsWith("moments-") : (p) => p === f;
  const x = await waited(refuse("rename", match), () => act(f));
  res[k] = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code } };
}
res.parts = parts(out).concat(parts(d));
console.log(JSON.stringify(res));`);
  for (const k of ["frame", "captions", "timeline", "audio", "video", "still", "scopes", "feedback", "subtitles", "package", "catalog"])
    check(`${k}: timers run while its write waits, then it succeeds`, freed(j[k]), j[k] ?? j);
  check("  no part file is left", j.parts?.length === 0, j.parts ?? j);
}

console.log("a wait that runs out, is cancelled, or ends with the server");
{
  const d = await media1("ends"), out = join(tmp, "ends-out");
  mkdirSync(out);
  const j = inUse("ends", `const d = ${lit(d)}, out = ${lit(out)}, safe = await import(${source("safe-write.ts")});
const res = {}, keep = (name) => { const f = join(out, name); fs.writeFileSync(f, "old"); return f; };
{
  const f = keep("limit.srt"), r = refuse("rename", (p) => p === f), t = performance.now();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 100), got = await run(() => api.exportCaptions(d, { out: f }));
  clearInterval(timer); r.release();
  res.limit = { code: got.code, hint: got.hint, ms: performance.now() - t, ticks, old: fs.readFileSync(f, "utf8") === "old", parts: parts(out) };
}
for (const [key, name, act] of [["captions", "cancel.srt", (f, signal) => api.exportCaptions(d, { out: f, signal })], ["timeline", "cancel.otio", (f, signal) => api.exportTimeline(d, { out: f, signal })],
  ["audio", "cancel.wav", (f, signal) => api.render(d, { out: f, signal })], ["video", "cancel.mp4", (f, signal) => api.render(d, { out: f, signal, draft: true, sheet: false, workers: 1 })]]) {
  const f = keep(name), r = refuse("rename", (p) => p === f), ctl = new AbortController(), t = performance.now();
  const stop = (async () => { await until(() => r.hits > 0 || !r.on); await sleep(100); ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })); })();
  const got = await run(() => act(f, ctl.signal));
  r.on = false; await stop; r.release();
  res[key] = { code: got.code, ms: performance.now() - t, old: fs.readFileSync(f, "utf8") === "old", parts: parts(out) };
}
{ // the MCP server's stop: it removes the listed temps and exits, the wait still pending
  const f = keep("stop.srt"), r = refuse("rename", (p) => p === f);
  let before, after;
  const stop = (async () => { await until(() => r.hits > 0); await sleep(100); before = parts(out).length; safe.removeLiveTemps(Date.now()); after = parts(out).length; r.release(); })();
  await run(() => api.exportCaptions(d, { out: f }));
  r.on = false; await stop;
  res.stop = { before, after, parts: parts(out) };
}
{ // two writes of one output wait at once
  const f = join(out, "both.wav"), r = refuse("rename", (p) => p === f);
  const x = await waited(r, () => Promise.all([api.render(d, { out: f }), api.render(d, { out: f })]), async () => ({ waiting: parts(out).length, there: fs.existsSync(f) }));
  res.both = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, seen: x.seen, bytes: fs.existsSync(f) ? fs.statSync(f).size : 0, parts: parts(out) };
}
console.log(JSON.stringify(res));`);
  check("a file in use past the limit: not_writable after about 5 s with timers running, the old file kept, no part", j.limit?.code === "not_writable" && !!j.limit.hint && j.limit.ms >= 4500 && j.limit.ms < 20_000 && j.limit.ticks > 20 && j.limit.old && !j.limit.parts.length, j.limit ?? j);
  for (const k of ["captions", "timeline", "audio", "video"])
    check(`${k} cancelled while its output waits: ends with the cancel, the old output kept, no part`, j[k]?.code === "aborted" && j[k].old && !j[k].parts.length, j[k] ?? j);
  check("a server that stops during the wait removes the temp that waits", j.stop?.before === 1 && j.stop.after === 0 && j.stop.parts.length === 0, j.stop ?? j);
  check("two renders of one output waiting at once: both end well, one whole file, no part", freed(j.both) && j.both.bytes > 1000 && !j.both.parts.length, j.both ?? j);
}

console.log("cache prune while a file is in use");
{
  const d = await media1("prune"), area = await project("prune-link");
  await api.apply(d, [{ op: "separate_audio", id: "vid1", stem: "voice" }], { revision: 2 });
  const j = inUse("prune", `const d = ${lit(d)}, holds = await import(${source("holds.ts")}), PREP = await import(${source("prepare.ts")});
const { withHashes } = await import(${source("file-hash.ts")});
const { startUi } = await import(${source("ui.ts")});
const res = {}, prev = join(d, "previews"), cache = join(d, ".agentcut", "cache");
fs.mkdirSync(prev, { recursive: true }); fs.mkdirSync(cache, { recursive: true });
const plant = (f) => { fs.writeFileSync(f, "x"); return f; };
const busy = (f) => refuse("rm", (p) => basename(p) === basename(f));
const row = async (name, meanwhile, o = {}, f = plant(join(prev, name + ".bin"))) => {
  const x = await waited(busy(f), () => api.cache.prune(d, o), meanwhile && (() => meanwhile(f)));
  const got = x.got.ok ?? {};
  res[name] = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, there: fs.existsSync(f), files: got.files, held: got.held, in_use: got.in_use };
  fs.rmSync(f, { force: true });
};
await row("free");
await row("held", (f) => holds.holdFile(fs.realpathSync(f)));
await row("rewritten", (f) => { const t = new Date(Date.now() + 60_000); fs.utimesSync(f, t, t); });
{ // a save during the wait makes the timeline use the file
  const u = await run(() => api.undo(d, 1, (api.openProject(d).load()).revision, "a"));
  const before = await withHashes(() => PREP.referencedFiles(api.openProject(d)).files);
  await api.redo(d, 1, api.openProject(d).load().revision, "a");
  const used = [...(await withHashes(() => PREP.referencedFiles(api.openProject(d)).files))].find((f) => !before.has(f) && f.endsWith(".voice.flac"));
  await api.undo(d, 1, api.openProject(d).load().revision, "a");
  res.found = !!used;
  if (used) await row("used", () => api.redo(d, 1, api.openProject(d).load().revision, "a"), {}, plant(used));
}
{
  const f = plant(join(prev, "limit.bin")), r = busy(f), t = performance.now(), got = await run(() => api.cache.prune(d));
  r.release();
  res.limit = { ms: performance.now() - t, in_use: got.ok?.in_use, there: fs.existsSync(f) };
  fs.rmSync(f, { force: true });
}
{
  const f = plant(join(prev, "cancel.bin")), r = busy(f), ctl = new AbortController(), t = performance.now();
  const stop = (async () => { await until(() => r.hits > 0); await sleep(100); ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })); })();
  const got = await run(() => api.cache.prune(d, { signal: ctl.signal }));
  r.on = false; await stop; r.release();
  res.cancel = { code: got.code, ms: performance.now() - t, there: fs.existsSync(f) };
  fs.rmSync(f, { force: true });
}
{ // the shared area: a reader takes the LUT during the wait
  const luts = join(process.env.AGENTCUT_CACHE, "luts"); fs.mkdirSync(luts, { recursive: true });
  await row("shared", (f) => holds.holdFile(fs.realpathSync(f)), { area: "shared" }, plant(join(luts, "a".repeat(64) + ".cube")));
}
{ // the editor's Storage button
  const ui = await startUi(d, { port: 0 }), call = async (path, body) => (await fetch(ui.url.replace(/[/]$/, "") + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})).json();
  await call("/api/state"); // loads the native modules before the process is presented as win32
  const f = plant(join(prev, "route.bin")), x = await waited(busy(f), () => call("/api/storage/clean", {}), () => call("/api/state"));
  res.route = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, answered: x.seen?.revision !== undefined, there: fs.existsSync(f) };
}
{ // the folder becomes a link during the wait: the next try refuses
  const p = ${lit(area)}, sub = join(p, "previews", "sub"), outside = join(${lit(tmp)}, "prune-outside");
  fs.mkdirSync(sub, { recursive: true }); fs.mkdirSync(outside); fs.writeFileSync(join(outside, "old.bin"), "keep");
  const f = plant(join(sub, "old.bin"));
  const x = await waited(busy(f), () => api.cache.prune(p), () => { real.renameSync(sub, sub + ".real"); fs.symlinkSync(outside, sub, "junction"); });
  res.link = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, outside: fs.existsSync(join(outside, "old.bin")) };
}
console.log(JSON.stringify(res));
process.exit(0);`);
  check("timers run while prune waits for a file in use, then it is deleted", freed(j.free) && !j.free.there && j.free.files?.includes("previews/free.bin"), j.free ?? j);
  check("  a reader that holds the file during the wait keeps it, listed in held", freed(j.held) && j.held.there && j.held.held?.includes("previews/held.bin"), j.held ?? j);
  check("  a file written again during the wait stays", freed(j.rewritten) && j.rewritten.there && !j.rewritten.files?.length, j.rewritten ?? j);
  check("  a file a save makes the timeline use during the wait stays", freed(j.used) && j.used.there && !j.used.files?.length, j.used ?? j);
  check("  one in use past the limit stays, listed in in_use, after about 5 s", j.limit?.there && String(j.limit.in_use) === "previews/limit.bin" && j.limit.ms >= 4500 && j.limit.ms < 20_000, j.limit ?? j);
  check("  a cancel ends the wait, the file stays", j.cancel?.code === "aborted" && j.cancel.ms < 4000 && j.cancel.there, j.cancel ?? j);
  check("  the shared area: a LUT a reader takes during the wait stays, listed in held", freed(j.shared) && j.shared.there && j.shared.held?.length === 1, j.shared ?? j);
  check("  the UI's Storage clean-up answers other requests while it waits", freed({ ...j.route }) && j.route.answered === true && !j.route.there, j.route ?? j);
  check("  a folder swapped for a link during the wait is refused (unsafe_cache_dir), nothing outside is removed", j.link?.hits > 0 && j.link.got.code === "unsafe_cache_dir" && j.link.outside, j.link ?? j);
}

console.log("a stem pair, a proxy build and a project copy that wait");
{
  const dash = join(tmp, "dash");
  mkdirSync(dash);
  const src = join(dash, "one");
  api.create(src, { preset: "square" });
  writeFileSync(join(src, "note.txt"), "beside the timeline");
  const uv = fakeBin(join(tmp, "uv-bin"), "uv", `import { writeFileSync } from "node:fs";
const job = JSON.parse(process.argv.at(-1));
writeFileSync(job.out, "voice"); writeFileSync(job.out_music, "music");
process.stdout.write(JSON.stringify({ samples: 1 }));`);
  const j = inUse("others", `const V = await import(${source("vision.ts")}), P = await import(${source("proxy.ts")});
const res = {};
process.env.AGENTCUT_UV = ${lit(uv)};
for (const m of V.STEM_MODELS) { const d = join(process.env.AGENTCUT_CACHE, "models", m.name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(join(d, m.name + ".onnx"), ""); }
const { hashFile } = await import(${source("file-hash.ts")});
await hashFile(${lit(clip)});
const root = ${lit(src)}, job = () => V.stemsJob(${lit(clip)}, { duration: 1, root });
{ // the voice file waits, the music already committed; then the call is cancelled
  const d = job(), r = refuse("rename", (p) => p === d.file), ctl = new AbortController();
  let mid;
  const stop = (async () => { await until(() => r.hits > 0 || !r.on); await sleep(100); mid = { ready: V.isReady(d), music: fs.existsSync(V.stemFile(d, "music")) }; ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" })); })();
  const got = await run(() => V.compute(d, undefined, ctl.signal));
  r.on = false; await stop; r.release();
  res.cancelled = { code: got.code, mid, ready: V.isReady(d), left: parts(join(root, ".agentcut", "cache")) };
  const x = await waited(refuse("rename", (p) => p === d.file), () => V.compute(d));
  res.pair = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, ready: V.isReady(d), left: parts(join(root, ".agentcut", "cache")) };
}
{
  const s = { path: ${lit(clip)}, w: 64, h: 64, seconds: 1, matrix: "bt709", version: "t", hw: async () => false };
  const isProxy = (p) => p.includes("proxies") && p.endsWith(".mp4") && !p.includes(".part-");
  const r = refuse("rename", isProxy);
  P.proxyFor(s);
  await until(() => r.hits > 0);
  const t = performance.now();
  await P.stopProxyBuild();
  const ms = performance.now() - t, dir = join(process.env.AGENTCUT_CACHE, "proxies");
  r.release();
  const left = fs.readdirSync(dir);
  P.proxyFor(s); // a stopped build is not a failed one: it is built again
  const again = !!P.proxyBuilding();
  await P.proxyBuilding();
  res.proxy = { ms, left, again, built: fs.readdirSync(dir).filter((f) => f.endsWith(".mp4")).length };
}
{
  const { startDashboard } = await import(${source("ui.ts")});
  const ui = await startDashboard(${lit(dash)}, { port: 0 }), call = async (path, body) => (await fetch(ui.url.replace(/[/]$/, "") + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})).json();
  const x = await waited(refuse("rename", (p) => basename(p) === "note.txt"), () => call("/api/duplicate", { name: "one", as: "two" }),
    async () => ({ listed: (await call("/api/projects")).projects.map((p) => p.name), open: (await call("/api/open", { name: "two" })).error?.code }));
  res.copy = { hits: x.hits, ticks: x.ticks, got: { code: x.got.code }, seen: x.seen, after: (await call("/api/projects")).projects.map((p) => p.name).sort() };
}
console.log(JSON.stringify(res));`);
  check("a stem pair cancelled while its voice file waits is not ready and leaves no temp", j.cancelled?.code === "aborted" && j.cancelled.mid?.ready === false && j.cancelled.mid.music === true && !j.cancelled.ready && !j.cancelled.left.length, j.cancelled ?? j);
  check("  the voice file is committed last: waited for, then the pair is ready", freed(j.pair) && j.pair.ready && !j.pair.left.length, j.pair ?? j);
  check("a proxy build stopped while its file waits ends at once, leaves no file, and is built again later", j.proxy?.ms < 2000 && !j.proxy.left.length && j.proxy.again && j.proxy.built === 1, j.proxy ?? j);
  check("a project copy that waits is not listed or opened until it is whole", freed(j.copy) && String(j.copy.seen?.listed) === "one" && j.copy.seen.open === "not_found" && String(j.copy.after) === "one,two", j.copy ?? j);
}

console.log("a contact sheet, a motion strip, a frame and the subject helper, while the caller waits or has gone");
{
  const R = await import("../src/render.ts"), proto = R.Renderer.prototype as any;
  const { onCanvas, frame, close } = proto;
  const d = await project("sheet");
  const shot = (i: number) => ({ op: "add_clip" as const, track: "main", src: media, duration: 1, ...(i ? { transition: "crossfade" } : {}) });
  await api.apply(d, [...[0, 1, 2, 3, 4, 5].map(shot),
    { op: "add_clip", track: "text", text: "seen", at: 0.5, duration: 2 },
    { op: "add_clip", track: "text", text: "never", at: 1, duration: 1, x: -5000 }], { revision: 1 }); // a title no frame shows: every one of its frames is probed
  const spin = () => { for (const end = performance.now() + 15; performance.now() < end;); }; // each probe and tile takes longer than a slice of work, on any machine
  let probes: string[] = [], tiles = 0, turns = 0, turnsAt: number[] = [], drew = new Set<any>(), onProbe = () => {}, onTile = () => {};
  proto.onCanvas = function (this: any, L: any, t: number, prev?: any) {
    turnsAt.push(turns);
    probes.push(`${L.c.id}|${prev?.c.id ?? ""}|${t}`);
    setImmediate(() => turns++); // runs before the next probe only if the loop is free between the two
    onProbe();
    spin();
    return onCanvas.call(this, L, t, prev);
  };
  proto.frame = function (this: any, ...a: any[]) { tiles++; drew.add(this); onTile(); spin(); return frame.apply(this, a); };
  const reset = () => { probes = []; turnsAt = []; turns = tiles = 0; drew = new Set(); onProbe = onTile = () => {}; };
  /** abort from the loop's next turn: a caller that goes away is only heard when the loop is free */
  const leave = (ctl: AbortController) => () => { setImmediate(() => ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" }))); };
  const files = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
  const closed = () => [...drew].every((r) => r.closed);
  try {
    const out = join(tmp, "sheet-out");
    mkdirSync(out);
    reset();
    await within(60_000, api.sheet(d, { out: join(out, "all.jpg") }));
    const all = probes.length, between = turnsAt.slice(1).filter((n, i) => n > turnsAt[i]).length;
    check("while a sheet is planned the loop turns between one probe and the next", all > 30 && between === all - 1, { probes: all, between });
    check("  each title and transition is probed at most once at each frame", new Set(probes).size === all, { probes: all, frames: new Set(probes).size });

    reset();
    let ctl = new AbortController();
    onProbe = () => { if (probes.length === 2) leave(ctl)(); };
    let got = await within(60_000, code(api.sheet(d, { out: join(out, "planning.jpg"), signal: ctl.signal })));
    check("a sheet cancelled while it is planned stops at the next probe: aborted, nothing drawn, no file", got === "aborted" && probes.length <= 3 && tiles === 0 && !files(out).includes("planning.jpg"), { got, probes: probes.length, all, tiles });

    for (const [what, run] of [
      ["a sheet cancelled while it is drawn", (signal: AbortSignal) => api.sheet(d, { out: join(out, "drawing.jpg"), times: Array.from({ length: 12 }, (_, i) => 0.1 + i / 4), signal })],
      ["a motion strip cancelled while it is drawn", (signal: AbortSignal) => api.motion(d, { out: join(out, "strip.jpg"), signal })],
    ] as const) {
      reset();
      ctl = new AbortController();
      onTile = () => { if (tiles === 1) leave(ctl)(); };
      got = await within(60_000, code(run(ctl.signal)));
      check(`${what} stops at the next tile: aborted, every Renderer closed, no file`, got === "aborted" && tiles <= 4 && drew.size > 0 && closed() && String(files(out)) === "all.jpg", { got, tiles, renderers: drew.size, closed: closed(), files: files(out) });
    }

    reset();
    ctl = new AbortController();
    onProbe = () => { if (probes.length === 2) leave(ctl)(); };
    const mp4 = join(out, "cut.mp4"), before = files(join(d, "previews")).length;
    const r: any = await within(120_000, api.render(d, { out: mp4, draft: true, signal: ctl.signal }));
    check("a render cancelled while its sheet is planned is done: the sheet is skipped at the next probe and marked, no sheet file", existsSync(mp4) && /^skipped/.test(r.contact_sheet_error) && !r.contact_sheet && probes.length <= 3 && files(join(d, "previews")).length === before, { r: r.contact_sheet_error, probes: probes.length });

    reset();
    ctl = new AbortController();
    onTile = () => ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
    got = await within(60_000, code(api.frame(d, 0.5, { out: join(out, "frame.jpg"), signal: ctl.signal })));
    check("a preview frame cancelled while it is drawn writes no file", got === "aborted" && !existsSync(join(out, "frame.jpg")) && closed(), { got });

    // the chat's frame note: the person's page goes away, or the editor closes, while the frame is drawn
    const bin = join(tmp, "chat-bin"), ran = join(tmp, "chat-ran");
    fakeBin(bin, "claude", `(await import("node:fs")).appendFileSync(${JSON.stringify(ran)}, "run\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "ok" }) + "\\n");`);
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path}`;
    try {
      for (const how of ["the page goes away", "the editor closes", "Stop is pressed"]) {
        rmSync(ran, { force: true });
        reset();
        const ui = await startUi(d, { port: 0 }), rev = await revision(d), notes = join(d, "previews", "chat");
        const sockets: Promise<unknown>[] = [];
        ui.server.on("connection", (s) => sockets.push(new Promise((ok) => s.once("close", ok))));
        let open = () => {}, reached = () => {};
        const held = new Promise<void>((ok) => (open = ok)), at = new Promise<void>((ok) => (reached = ok));
        let drawn: Promise<unknown> = Promise.resolve();
        const spy = proto.frame;
        proto.frame = function (this: any, ...a: any[]) { reached(); return (drawn = held.then(() => frame.apply(this, a))); };
        const body = JSON.stringify({ message: "what is this?", review: false, cli: "claude", frame: { revision: rev, t: 0.5, region: [0, 0, 1, 1], consent: true } });
        const rq = request({ agent: false, host: "127.0.0.1", port: ui.port, path: "/api/chat", method: "POST", headers: { "content-type": "application/json" } });
        rq.on("error", () => {});
        const answered = new Promise<any>((ok) => rq.on("response", (r) => { let s = ""; r.on("data", (c) => (s += c)); r.on("end", () => ok(JSON.parse(s))); }));
        rq.end(body);
        await within(20_000, at);
        let during: any, stopped: any;
        if (how === "the page goes away") rq.destroy();
        else if (how === "the editor closes") { ui.server.closeAllConnections(); ui.server.close(); }
        else {
          during = await (await fetch(`${ui.url}api/chat`)).json();
          stopped = await (await fetch(`${ui.url}api/chat/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
        }
        if (how !== "Stop is pressed") await within(20_000, Promise.all(sockets));
        open();
        const ended = await within(20_000, drawn.then(() => "drawn", (e) => e.name)); // the request that is gone stops its own draw
        await sleep(500); // long enough for a stand-in agent that had been started to have written
        proto.frame = spy;
        const sent = existsSync(ran), left = files(notes);
        if (how === "Stop is pressed") {
          const told = await within(20_000, answered), after: any = await (await fetch(`${ui.url}api/chat`)).json();
          check("  while the frame is drawn the chat is busy, and Stop ends it: the message is refused as aborted", during.busy === true && stopped.stopping === true && told.error?.code === "aborted" && after.busy === false && after.seq > during.seq, { during, stopped, told, after });
        }
        let again: any = { ok: true };
        if (how !== "the editor closes") {
          again = await (await fetch(`${ui.url}api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "again", review: false, cli: "claude" }) })).json();
          await within(20_000, (async () => { while (!existsSync(ran)) await sleep(20); })());
          ui.server.closeAllConnections();
          await new Promise((ok) => ui.server.close(ok));
        }
        check(`a chat message with a frame, when ${how} while it is drawn: the draw is stopped, no agent is started, no picture is left, the chat is not left busy`, ended === "AbortError" && !sent && !left.length && again.ok === true && closed(), { ended, sent, left, again });
        rmSync(notes, { recursive: true, force: true });
      }
    } finally { process.env.PATH = path; }
  } finally { Object.assign(proto, { onCanvas, frame, close }); }

  // analyze_subject: the helper is a stand-in uv that never answers
  const pidFile = join(tmp, "subject-pid");
  const uv = fakeBin(join(tmp, "subject-uv"), "uv", `(await import("node:fs")).writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await new Promise((r) => setTimeout(r, 60000));`);
  const model = join(process.env.AGENTCUT_CACHE!, "models", "face_detection_yunet_2023mar", "face_detection_yunet_2023mar.onnx");
  mkdirSync(join(model, ".."), { recursive: true });
  writeFileSync(model, "");
  const was = process.env.AGENTCUT_UV, ctl = new AbortController();
  process.env.AGENTCUT_UV = uv;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let pid = 0;
  try {
    const run = tracked(code(api.analyze.subject(media, undefined, false, undefined, ctl.signal)));
    await within(20_000, (async () => { while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) await sleep(20); })());
    pid = Number(readFileSync(pidFile, "utf8"));
    ctl.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
    const got = await within(10_000, run.p).catch((e) => e.message);
    const end = Date.now() + 10_000;
    while (alive(pid) && Date.now() < end) await sleep(20);
    check("a cancelled analyze_subject is aborted and its helper process is gone", got === "aborted" && !alive(pid), { got, alive: alive(pid) });
  } finally {
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    if (was === undefined) delete process.env.AGENTCUT_UV; else process.env.AGENTCUT_UV = was;
  }
}

// ---------------------------------------------------------------- hashing a media file, and listing the system voices
// A file of any size is hashed with the event loop free. The reads of a held file wait until the row lets them go (tests/read-gate.ts), so a row
// does not depend on speed; a synchronous read of one is recorded, which is what stops the loop.
console.log("hashing a media file");
{
  const gates = join(tmp, "gates");
  mkdirSync(gates);
  process.env.AC_GATE_DIR = gates;
  const GATE = resolve(import.meta.dir, "read-gate.ts");
  const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
  const flag = (f: string, what: string) => join(gates, `${basename(f)}.${what}`);
  const opens = (f: string) => (existsSync(flag(f, "opens")) ? readFileSync(flag(f, "opens"), "utf8").split("\n").length - 1 : 0);
  const hold = (...files: string[]) => { for (const f of files) { for (const w of ["go", "reached", "sync", "opens", "closed"]) rmSync(flag(f, w), { force: true }); writeFileSync(flag(f, "hold"), ""); } };
  const letGo = (...files: string[]) => { for (const f of files) writeFileSync(flag(f, "go"), ""); };
  const drop = (...files: string[]) => { for (const f of files) rmSync(flag(f, "hold"), { force: true }); };
  const until = async (f: () => boolean) => { for (const end = Date.now() + 20_000; !f();) { if (Date.now() > end) throw new Error("waited too long"); await sleep(10); } };
  /** start an operation that must hash `file`; while its read is held, timers must run and `meanwhile` be answered; then let it go */
  const gated = async (file: string, start: () => Promise<any>, meanwhile?: () => Promise<any>) => {
    hold(file);
    let ticks = 0, seen: any;
    const op = tracked(start());
    await until(() => existsSync(flag(file, "reached")) || op.done);
    const reached = existsSync(flag(file, "reached"));
    const timer = setInterval(() => ticks++, 10);
    if (reached) { await sleep(100); seen = meanwhile && (await within(20_000, meanwhile())); }
    const pending = !op.done;
    clearInterval(timer);
    letGo(file);
    const got: any = await within(60_000, op.p);
    const r = { reached, sync: existsSync(flag(file, "sync")), pending, ticks, opens: opens(file), seen, got };
    drop(file);
    return r;
  };
  const free = (r: { reached: boolean; sync: boolean; pending: boolean; ticks: number }) => r.reached && !r.sync && r.pending && r.ticks >= 3;
  const shown = (r: any) => ({ reached: r.reached, sync: r.sync, pending: r.pending, ticks: r.ticks, error: r.got?.error });

  // a project with a vision clip: separated stems, made by a stand-in for uv
  const flac = join(tmp, "stem.flac"), song = join(tmp, "song.mp4");
  ff("-f", "lavfi", "-i", "sine=duration=2", "-ac", "2", "-ar", "44100", flac);
  ff("-f", "lavfi", "-i", "color=c=green:size=64x64:rate=10", "-f", "lavfi", "-i", "sine=duration=2", "-t", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", song);
  const uv = fakeBin(join(tmp, "stems-uv"), "uv", `import { copyFileSync } from "node:fs";
const job = JSON.parse(process.argv.at(-1));
copyFileSync(${JSON.stringify(flac)}, job.out); copyFileSync(${JSON.stringify(flac)}, job.out_music);
process.stdout.write(JSON.stringify({ samples: 88200 }));`);
  const uvWas = process.env.AGENTCUT_UV;
  process.env.AGENTCUT_UV = uv;
  const V = await import("../src/vision.ts"), { VISION_PY } = await import("../src/vision-py.ts");
  for (const m of V.STEM_MODELS) { const d = join(process.env.AGENTCUT_CACHE!, "models", m.name); mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${m.name}.onnx`), ""); }
  const vis = join(tmp, "vis");
  api.create(vis, { preset: "square" });
  await api.apply(vis, [{ op: "add_clip", track: "main", src: song, duration: 2, id: "a" }, { op: "add_clip", track: "music", src: song, at: 0, duration: 2, id: "b" }, { op: "separate_audio", id: "a", stem: "voice" }], { revision: 0 });
  await api.prepare(vis);
  // the key as it was made before the hash moved: the file's sha256, the helper's, the job's parameters
  const key = sha(`${sha(readFileSync(song))}|${sha(VISION_PY).slice(0, 12)}|${JSON.stringify({ cmd: "separate", models: V.STEM_MODELS.map((m) => m.sha256.slice(0, 12)) })}`).slice(0, 20);
  check("the cache key of a file is its sha256, the helper's and the job's parameters, as before: existing caches stay valid",
    existsSync(join(vis, ".agentcut", "cache", `stems-${key}.voice.flac`)), readdirSync(join(vis, ".agentcut", "cache")));
  /** a new change time: the file's hash is not known any more, its bytes and so its cache files are the same */
  const touch = (f: string) => { const t = new Date(); utimesSync(f, t, t); };

  const ui = await startUi(vis, { port: 0 }), url = ui.url.replace(/\/$/, "");
  const state = async () => (await (await fetch(url + "/api/state")).json() as any).revision;
  const get = async (path: string) => { const r = await fetch(url + path); return { status: r.status, bytes: (await r.arrayBuffer()).byteLength }; };
  const post = async (path: string, body: unknown) => (await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
  const rows: [string, () => Promise<any>, (r: any) => boolean][] = [
    ["the UI's first frame", () => get("/api/frame?t=0.5&scale=0.25"), (r) => r.status === 200 && r.bytes > 100],
    ["a contact sheet", () => api.sheet(vis, { count: 2 }), (r) => !!r.image],
    ["a render", () => api.render(vis, { out: join(tmp, "vis.mp4"), draft: true, sheet: false, workers: 1 }), (r) => r.has_audio === true],
    ["prepare", () => api.prepare(vis), (r) => r.ready === true],
    ["the UI's Storage panel (cache info)", async () => (await fetch(url + "/api/storage")).json(), (r) => r.cache?.referenced?.files === 2],
    ["the UI's Storage clean-up (prune)", () => post("/api/storage/clean", {}), (r) => r.ok === true && r.removed_referenced === 0],
    ["a vision op", async () => api.apply(vis, [{ op: "separate_audio", id: "b", stem: "music" }], { revision: await state() }), (r) => r.ok === true && !r.results[0].pending],
  ];
  for (const [what, start, ok] of rows) {
    touch(song);
    const r = await gated(song, start, state);
    check(`${what} of a project with a vision clip: timers and other requests go on while its media is hashed`, free(r) && r.seen !== undefined && ok(r.got), shown(r));
  }

  // files of one size are compared by their bytes: an import plan, a portable copy
  const pics = join(tmp, "pics"), one = join(pics, "one.png"), two = join(pics, "two.png");
  mkdirSync(pics);
  writeFileSync(one, readFileSync(media)); writeFileSync(two, readFileSync(media));
  {
    const r = await gated(one, () => post("/api/import/plan", { paths: [pics] }), state);
    check("the UI's import plan: requests go on while files are hashed, and the same bytes are still a duplicate", free(r) && r.got.counts?.new === 1 && r.got.counts?.duplicate === 1, { ...shown(r), counts: r.got.counts });
  }
  {
    const d = await project("pack");
    await api.apply(d, [{ op: "add_clip", track: "main", src: one, duration: 1 }, { op: "add_clip", track: "main", src: two, duration: 1 }], { revision: 1 });
    touch(one);
    const r = await gated(one, () => api.packageProject(d, { out: join(tmp, "packed") }), state);
    check("packaging: requests go on while files are hashed, and the same bytes are copied once", free(r) && r.got.files === 1 && r.got.shared === 1, { ...shown(r), files: r.got.files, shared: r.got.shared });
    touch(one); touch(two); // `one` is placed first: while the read of `two` is held, its hash is already taken
    const late = await gated(two, () => api.packageProject(d, { out: join(tmp, "packed-late") }), async () => { writeFileSync(one, readFileSync(media)); return true; });
    check("  a file written after its hash placed it: conflict, no copy is left", free(late) && late.got.error?.code === "conflict" && !existsSync(join(tmp, "packed-late")), { ...shown(late), got: late.got.error ?? late.got.files });
  }

  // a proposal hashes what it copies and what the batch uses; its approval compares the bytes
  const big = join(tmp, "proposed.png");
  writeFileSync(big, readFileSync(media));
  {
    const d = await project("propose-copy");
    const r = await gated(big, () => api.propose(d, [{ op: "import_media", path: big, copy: true }], { revision: 1, author: "a" }), state);
    check("a proposal that copies an import: requests go on while the copy is hashed", free(r) && r.got.expect?.copies?.["media/proposed.png"] === sha(readFileSync(big)), shown(r));
  }
  {
    const d = await project("propose-media");
    await api.apply(d, [{ op: "add_clip", track: "main", src: big, duration: 1, id: "p" }], { revision: 1 });
    const ops = [{ op: "update_clip", id: "p", set: { opacity: 0.5 } }];
    const changedBytes = Buffer.concat([readFileSync(media), Buffer.from("changed")]);
    const r = await gated(big, () => api.propose(d, ops, { revision: 2, author: "a" }), async () => { writeFileSync(big, changedBytes); return true; });
    const bound = Object.values(r.got.expect?.copies ?? {});
    check("a file changed while a proposal hashes it: the hash bound is the new bytes', never a mix or the old", free(r) && bound.length === 1 && bound[0] === sha(changedBytes), { ...shown(r), bound });
    const approve = await gated(big, () => api.apply(d, ops, { revision: 2, author: "a", expect: r.got.expect }), async () => { writeFileSync(big, readFileSync(media)); return true; });
    check("  a file changed while its approval hashes it: conflict, nothing is saved", free(approve) && approve.got.error?.code === "conflict" && (await revision(d)) === 2, shown(approve));
  }

  // one read however many callers, and a cancel ends only its own wait
  {
    const d = await project("callers"), dir = join(tmp, "shared"), a = join(dir, "a.png"), b = join(dir, "b.png");
    mkdirSync(dir);
    writeFileSync(a, readFileSync(media)); writeFileSync(b, readFileSync(media));
    let other: Promise<any> | undefined;
    const r = await gated(a, () => api.importPlan(d, { paths: [dir] }), async () => { other = api.importPlan(d, { paths: [dir] }); await sleep(100); return true; });
    check("two callers of one file at once read it once, and both get the result", free(r) && r.opens === 1 && r.got.counts?.duplicate === 1 && (await within(20_000, other!)).counts.duplicate === 1, { ...shown(r), opens: r.opens });

    touch(a);
    hold(a);
    const stop = new AbortController(), cancelled = tracked(api.importPlan(d, { paths: [dir], signal: stop.signal } as any));
    await until(() => existsSync(flag(a, "reached")) || cancelled.done);
    const stays = tracked(api.importPlan(d, { paths: [dir] }) as Promise<any>);
    await sleep(100);
    stop.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
    await sleep(100);
    const early = { cancelled: cancelled.done, stays: stays.done };
    letGo(a);
    const gone: any = await within(20_000, cancelled.p), kept: any = await within(20_000, stays.p);
    check("  a cancelled caller ends with its cancel while the read goes on for the other, which gets its hash from that one read",
      early.cancelled && !early.stays && gone.error?.code === "aborted" && kept.counts?.duplicate === 1 && opens(a) === 1, { early, gone: gone.error, kept: kept.counts, opens: opens(a) });
    drop(a);

    touch(a);
    hold(a);
    const only = new AbortController(), alone = tracked(api.importPlan(d, { paths: [dir], signal: only.signal } as any));
    await until(() => existsSync(flag(a, "reached")) || alone.done);
    only.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
    letGo(a);
    const ended: any = await within(20_000, alone.p);
    check("  a cancel with no other caller ends the read: the file is closed by the time the call ends", ended.error?.code === "aborted" && existsSync(flag(a, "closed")), { ended, closed: existsSync(flag(a, "closed")) });
    drop(a);

    // a review check does not rest on a read that began before it
    const bound = await project("bound");
    await api.apply(bound, [{ op: "add_clip", track: "main", src: a, duration: 1, id: "p" }], { revision: 1 });
    touch(a);
    hold(a);
    const first = tracked(api.importPlan(bound, { paths: [dir] }) as Promise<any>);
    await until(() => existsSync(flag(a, "reached")) || first.done);
    const second = tracked(api.propose(bound, [{ op: "update_clip", id: "p", set: { opacity: 0.5 } }], { revision: 2, author: "a" }) as Promise<any>);
    await until(() => opens(a) === 2 || second.done).catch(() => {});
    const reads = opens(a);
    letGo(a);
    const planned: any = await within(20_000, first.p), proposed: any = await within(20_000, second.p);
    check("  a proposal reads a file for itself though a read of it is running", reads === 2 && !planned.error && !proposed.error, { reads, planned: planned.error, proposed: proposed.error });
    drop(a);
  }
  for (const [what, start] of [
    ["contact sheet", (signal: AbortSignal) => api.sheet(vis, { count: 2, signal })],
    ["analyze_subject", (signal: AbortSignal) => api.analyze.subject(song, undefined, false, vis, signal)],
  ] as const) {
    touch(song);
    hold(song);
    const stop = new AbortController(), op = tracked(start(stop.signal) as Promise<any>);
    await until(() => existsSync(flag(song, "reached")) || op.done);
    stop.abort(Object.assign(new Error("cancelled"), { code: "aborted" }));
    letGo(song);
    const got: any = await within(20_000, op.p);
    check(`  a cancelled ${what} ends the read of its media: aborted, the file closed`, got.error?.code === "aborted" && existsSync(flag(song, "closed")), { got: got.error, closed: existsSync(flag(song, "closed")) });
    drop(song);
  }

  ui.server.closeAllConnections?.();
  await new Promise((ok) => ui.server.close(ok));

  { // the same over MCP, in the server's own process
    const client = new Client({ name: "waits-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", "--preload", GATE, MCP_TS], env: process.env as Record<string, string> }));
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as any[]).find((c) => c.type === "text").text);
    for (const [what, file, name, args, ok] of [
      ["an import plan", one, "import_files", { project: vis, paths: [pics], plan_only: true }, (r: any) => r.counts?.duplicate === 1],
      ["cache info", song, "cache", { project: vis }, (r: any) => r.cache?.referenced?.files === 2],
      ["a preview frame", song, "preview_frame", { project: vis, t: 0.5 }, (r: any) => r.ok !== false],
    ] as const) {
      touch(file);
      const r = await gated(file, () => call(name, args), () => call("project_info", { project: vis }));
      check(`MCP, ${what}: another call is answered while media is hashed`, free(r) && r.seen !== undefined && ok(r.got), shown(r));
    }
    await client.close();
  }
  if (uvWas === undefined) delete process.env.AGENTCUT_UV; else process.env.AGENTCUT_UV = uvWas;
  delete process.env.AC_GATE_DIR;
}

console.log("listing the system voices");
{
  // `say` is run on macOS only: presented as macOS, with a stand-in, the rows run on every OS
  const bin = join(tmp, "say-bin"), log = join(tmp, "say.log"), go = join(tmp, "say.go"), wav = join(tmp, "say.wav");
  ff("-f", "lavfi", "-i", "sine=duration=0.2", wav);
  fakeBin(bin, "say", `import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.join(" ") === "-v ?") {
  fs.appendFileSync(${JSON.stringify(log)}, "list\\n");
  for (let i = 0; i < 300 && !fs.existsSync(${JSON.stringify(go)}); i++) await new Promise((ok) => setTimeout(ok, 10));
  process.stdout.write("Linh                vi_VN    # Xin chao\\n");
} else { fs.appendFileSync(${JSON.stringify(log)}, "speak\\n"); fs.copyFileSync(${JSON.stringify(wav)}, args[args.indexOf("-o") + 1]); }`);
  if (process.platform === "win32") writeFileSync(join(bin, "say"), ""); // presented as macOS, the lookup asks for the name with no .exe
  const AN = await import("../src/analyze.ts"), platform = Object.getOwnPropertyDescriptor(process, "platform")!, path = process.env.PATH;
  const listings = () => readFileSync(log, "utf8").split("\n").filter((l) => l === "list").length;
  process.env.PATH = `${bin}${delimiter}${path}`;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    for (const [what, start, ok] of [["listing voices", () => Promise.resolve(api.voices()), (r: any) => r.voices?.some((v: any) => v.name === "Linh")],
      ["speech of three sentences", () => AN.tts("Một. Hai. Ba.", join(tmp, "speech.wav"), "Linh"), (r: any) => r.sentences?.length === 3]] as const) {
      rmSync(log, { force: true }); rmSync(go, { force: true });
      let ticks = 0, early = false;
      const timer = setInterval(() => ticks++, 10), op = tracked(start() as Promise<any>);
      // only a wait that leaves the loop free lets this run before the stand-in gives up (3 s)
      const release = sleep(200).then(() => { early = !op.done; writeFileSync(go, ""); });
      const got: any = await within(30_000, op.p);
      clearInterval(timer);
      await release;
      check(`${what}: timers run while \`say\` lists the voices, which it does once`, early && ticks >= 3 && listings() === 1 && ok(got), { early, ticks, listings: listings(), error: got.error });
    }
    const bad: any = await within(30_000, tracked(AN.tts("Một. Hai.", join(tmp, "bad.wav"), "Lin")).p);
    check("  a voice that is not installed is refused as before, naming the near one", bad.error?.code === "bad_voice", bad);
  } finally { Object.defineProperty(process, "platform", platform); process.env.PATH = path; }
}

// the same with real handles: what Windows refuses is not injected
if (process.platform === "win32") {
  console.log("real files held by another process (Windows)");
  const d = await media1("real");
  const hold = async (file: string, share: string) => {
    const h = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$h = [IO.File]::Open($env:AC_HOLD, 'Open', 'Read', $env:AC_SHARE); 'ready'; [void][Console]::In.ReadLine()"], { env: { ...process.env, AC_HOLD: file, AC_SHARE: share }, stdio: ["pipe", "pipe", "inherit"] });
    await within(30_000, new Promise((ok, no) => { h.stdout.once("data", ok); h.once("exit", () => no(new Error("the holder exited"))); }));
    return async () => { if (h.exitCode !== null) return; const gone = new Promise((ok) => h.once("exit", ok)); h.stdin.end("\n"); await within(30_000, gone); };
  };
  for (const [what, share, name, act] of [
    ["a write over a file held open", "ReadWrite", join(tmp, "held.srt"), (f: string): Promise<any> => api.exportCaptions(d, { out: f })],
    ["a prune of a file held open", "None", join(d, "previews", "held.bin"), (): Promise<any> => api.cache.prune(d)],
  ] as const) {
    mkdirSync(join(d, "previews"), { recursive: true });
    writeFileSync(name, "old");
    const release = await hold(name, share);
    let ticks = 0, released: Promise<void> | undefined;
    const timer = setInterval(() => ticks++, 100);
    setTimeout(() => { released = release(); }, 700); // only a wait that leaves the loop free lets this run
    const got: any = await within(30_000, Promise.resolve().then((): Promise<any> => act(name)).then((r: any) => ({ r }), (e: any) => ({ code: e.code })));
    clearInterval(timer);
    await (released ?? release());
    const done = what.startsWith("a write") ? readFileSync(name, "utf8") !== "old" : !existsSync(name) && !got.r?.in_use.length;
    check(`Windows: ${what}: timers run while it waits, then it succeeds`, got.code === undefined && ticks >= 3 && done, { code: got.code, ticks, done });
  }
}

if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log(failures() ? `\n${failures()} check(s) failed` : "\nall wait checks passed");
process.exit(failures() ? 1 : 0);
