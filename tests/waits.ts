// Waiting for the project lock, the feedback lock or a project.json in use leaves the event loop free: the UI and MCP servers answer other
// requests meanwhile, a cancelled wait writes nothing, and the lock still gives one writer at a time inside one process too.
// Run: bun tests/waits.ts            (needs ffmpeg on PATH)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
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

// What Windows refuses while a file is open, with real handles: logged for the run.
if (process.platform === "win32") {
  console.log("measurements: real handles (Windows)");
  const dir = join(tmp, "measure");
  mkdirSync(dir);
  const attempt = (f: () => void) => { try { f(); return "ok"; } catch (e: any) { return e.code ?? e.message; } };
  const powershell = async (file: string, share: string) => {
    const h = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$h = [IO.File]::Open($env:AC_HOLD, 'Open', 'Read', $env:AC_SHARE); 'ready'; [void][Console]::In.ReadLine()"], { env: { ...process.env, AC_HOLD: file, AC_SHARE: share }, stdio: ["pipe", "pipe", "inherit"] });
    await within(30_000, new Promise((ok, no) => { h.stdout.once("data", ok); h.once("exit", () => no(new Error("the holder exited"))); }));
    return async () => { const gone = new Promise((ok) => h.once("exit", ok)); h.stdin.end("\n"); await within(30_000, gone); };
  };
  const ffmpegReads = async (file: string) => {
    const h = spawn("ffmpeg", ["-v", "error", "-nostdin", "-re", "-stream_loop", "-1", "-i", file, "-f", "null", "-"], { stdio: ["ignore", "ignore", "inherit"] });
    await sleep(1500);
    return async () => { const gone = new Promise((ok) => h.once("exit", ok)); h.kill("SIGKILL"); await within(30_000, gone); };
  };
  const holders: [string, (file: string) => Promise<() => Promise<unknown>>][] = [
    ["this process, fs/promises open (play-session)", async (f) => { const h = await open(f, "r"); await h.read(Buffer.alloc(16), 0, 16, 0); return () => h.close(); }],
    ["this process, a paused createReadStream (ui sendFile)", async (f) => { const rs = createReadStream(f, { highWaterMark: 1024 }); await new Promise((ok) => rs.once("readable", () => ok(null))); return () => new Promise<void>((ok) => rs.close(() => ok())); }],
    ["another process, powershell sharing Read|Write|Delete", (f) => powershell(f, "ReadWrite, Delete")],
    ["another process, powershell sharing Read|Write", (f) => powershell(f, "ReadWrite")],
    ["another process, powershell sharing nothing", (f) => powershell(f, "None")],
    ["another process, ffmpeg -re reading it", ffmpegReads],
  ];
  let n = 0;
  for (const [who, hold] of holders) {
    const file = () => { const f = join(dir, `f${n++}.mp4`); ff("-f", "lavfi", "-i", "color=c=red:size=64x64:rate=10", "-t", "1", f); return f; };
    const part = file(), dest = file(), other = file(), gone = file();
    let release = await hold(part);
    const a = attempt(() => renameSync(part, join(dir, `renamed${n}.mp4`)));
    await release();
    release = await hold(dest);
    const b = attempt(() => renameSync(other, dest));
    await release();
    release = await hold(gone);
    const c = attempt(() => rmSync(gone, { force: true }));
    await release();
    console.log(`measure: held by ${who}: rename the held file ${a}; replace the held file ${b}; delete the held file ${c}`);
  }
}

if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log(failures() ? `\n${failures()} check(s) failed` : "\nall wait checks passed");
process.exit(failures() ? 1 : 0);
