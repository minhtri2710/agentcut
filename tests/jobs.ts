// Slow work off the edit path + bounded caches: project lock under concurrent processes (stale-lock reclaim race),
// prepare as an MCP background job with progress (render_status), not_prepared fail-fast, cache info/prune, previews cap.
// The vision helper is a fake `uv` (AGENTCUT_UV) so this runs offline. Run: bun tests/jobs.ts [--keep]   (needs ffmpeg)
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { freemem, hostname, loadavg, totalmem } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyLatest, check, cliEnv, failures, ff, isAlive, makeTmp, MCP_TS, probeValue, removeTmp, runCli, sleep, SRC_CLI, undoLatest, until } from "./harness.ts";
import { descendants } from "../scripts/proc-table.ts";

const tmp = makeTmp("jobs");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.XDG_RUNTIME_DIR = join(tmp, "run"); // the reapers' child lists (proc.ts childrenDir) of every process this suite starts, apart from the host's
mkdirSync(process.env.XDG_RUNTIME_DIR);
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
mkdirSync(join(tmp, "cache", "models", "u2netp"), { recursive: true }); writeFileSync(join(tmp, "cache", "models", "u2netp", "u2netp.onnx"), ""); // the default matte model is cached
const t0 = performance.now();
const worker = resolve(import.meta.dir, "lock-worker.ts");
const run = (...a: string[]) => new Promise<number>((res) => spawn(process.execPath, [worker, ...a], { stdio: "inherit" }).on("close", (c) => res(c ?? 1)));
/** pid of a process that has exited */
const deadPid = () => { const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }); return Number(r.stdout); };

/** a lock body as AgentCut writes it: "<pid> <16 hex> <host>" */
const lockBody = (pid: number, id = "a".repeat(16), host = hostname()) => `${pid} ${id} ${host}`;

// ---------------------------------------------------------------- lock
console.log("project lock (concurrent processes)");
{
  const D = join(tmp, "lock1"), N = 8, K = 40;
  mkdirSync(D);
  writeFileSync(join(D, "counter"), "0");
  const codes = await Promise.all(Array.from({ length: N }, () => run("count", D, String(K))));
  check(`${N} processes x ${K} locked increments: no lost update`, codes.every((c) => c === 0) && readFileSync(join(D, "counter"), "utf8") === String(N * K), { codes, n: readFileSync(join(D, "counter"), "utf8") });

  // a crashed holder (SIGKILL inside the lock) leaves a stale lock; many processes reclaim it at once
  const D2 = join(tmp, "lock2");
  mkdirSync(D2);
  writeFileSync(join(D2, "counter"), "0");
  const holder = spawn(process.execPath, [worker, "hold", join(D2, "lock")], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((res) => holder.stdout!.once("data", () => res()));
  holder.kill("SIGKILL");
  await new Promise((r) => holder.on("close", r));
  check("killed holder left its lock behind", existsSync(join(D2, "lock")));
  const codes2 = await Promise.all(Array.from({ length: N }, () => run("count", D2, String(K))));
  check("stale lock reclaimed by racing processes: still mutual exclusion", codes2.every((c) => c === 0) && readFileSync(join(D2, "counter"), "utf8") === String(N * K), readFileSync(join(D2, "counter"), "utf8"));
  check("no lock or reclaim tokens left over", readdirSync(D2).join() === "counter", readdirSync(D2));

  // a reclaimer that itself crashed mid-reclaim (token left, lock still stale) must not wedge the project
  writeFileSync(join(D2, "lock"), lockBody(deadPid()));
  await run("claim", join(D2, "lock"));
  const before = readdirSync(D2).length;
  const codes3 = await Promise.all(Array.from({ length: 4 }, () => run("count", D2, "5")));
  check("crashed reclaimer's token is reclaimed too", before === 3 && codes3.every((c) => c === 0) && readFileSync(join(D2, "counter"), "utf8") === String(N * K + 20) && readdirSync(D2).join() === "counter", readdirSync(D2));

  // the old race: reclaimer B read lock L (dead holder) and stalls; A reclaims L and takes a NEW lock; B then resumes its
  // reclaim with the stale view. The old check-then-unlink deleted A's live lock here.
  const { reclaim, withLock } = await import("../src/project.ts");
  const L = join(tmp, "lock3", "lock"), stale = lockBody(deadPid());
  mkdirSync(join(tmp, "lock3"));
  writeFileSync(L, stale);
  await withLock(L, () => {
    const mine = readFileSync(L, "utf8");
    reclaim(L, stale, lockBody(process.pid, "b".repeat(16)));
    check("a late reclaimer with a stale view cannot delete a live lock", readFileSync(L, "utf8") === mine && mine !== stale && readdirSync(join(tmp, "lock3")).join() === "lock");
  });
  // reclaim that cannot make progress (claim held by a live process that is not reclaiming: pid reuse, another user's
  // pid, a stopped reclaimer) must still give up after waitMs with `locked` instead of spinning. Run in a child under a
  // wall-clock kill so a regression fails this check instead of hanging the suite.
  {
    const D4 = join(tmp, "lock4"), L4 = join(D4, "lock"), id = "d".repeat(16);
    mkdirSync(D4);
    writeFileSync(L4, lockBody(deadPid(), id));
    writeFileSync(`${L4}.reclaim-${id}`, lockBody(process.pid, "e".repeat(16)));
    const child = spawn(process.execPath, [worker, "wait", L4, "300"], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "", killed = false;
    child.stdout.on("data", (d) => (out += d));
    const timer = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, 8000);
    await new Promise((r) => child.on("close", r));
    clearTimeout(timer);
    const r = out ? JSON.parse(out) : {};
    check("claim held by a live non-reclaimer: waiter gets `locked` within a bound (no spin), and the lock and claim are left alone", !killed && r.code === "locked" && r.ms >= 250 && r.ms < 5000 && existsSync(L4) && existsSync(`${L4}.reclaim-${id}`), { killed, out });
  }

  // locks AgentCut did not write in this format, or whose holder cannot be judged (other host), are never reclaimed
  {
    const D5 = join(tmp, "lock5"), L5 = join(D5, "lock"), code = async (fn: () => unknown) => { try { await fn(); } catch (e: any) { return e.code; } };
    mkdirSync(D5);
    const dead = deadPid();
    const cases: Record<string, string> = {
      garbage: "garbage",
      "pid only": String(dead),
      "old <pid> <token> format": `${dead} ${"a".repeat(16)}`,
      "path-like id": `${dead} ../../escape ${hostname()}`,
      "non-hex id": `${dead} ${"z".repeat(16)} ${hostname()}`,
      "trailing newline": `${lockBody(dead)}\n`,
      "dead pid on another host": lockBody(dead, "a".repeat(16), `${hostname()}-other host`),
      "impossible pid on this host": lockBody(99999999999),
    };
    for (const [name, body] of Object.entries(cases)) {
      writeFileSync(L5, body);
      const c = await code(() => withLock(L5, () => {}, 200));
      check(`lock '${name}': locked, file kept, nothing created beside it`, c === "locked" && readFileSync(L5, "utf8") === body && readdirSync(D5).join() === "lock", { c, files: readdirSync(D5) });
    }
    // a stale lock whose reclaim claim is malformed / from another host is not reclaimed either
    const id = "f".repeat(16);
    for (const [name, body] of [["malformed", "crashed"], ["other host", lockBody(deadPid(), "c".repeat(16), "elsewhere")]] as const) {
      writeFileSync(L5, lockBody(deadPid(), id));
      writeFileSync(`${L5}.reclaim-${id}`, body);
      const c = await code(() => withLock(L5, () => {}, 200));
      check(`stale lock with a ${name} claim: locked, both files kept`, c === "locked" && existsSync(L5) && readFileSync(`${L5}.reclaim-${id}`, "utf8") === body, c);
      rmSync(`${L5}.reclaim-${id}`, { force: true });
    }
    rmSync(L5, { force: true });
  }
  // child(stubs, body): run `body` in a child process after `stubs` (it may replace node:fs functions, as `fs`; `real` keeps the originals), with
  // withLock, createExclusive and `attempt(file, platform)` (withLock presented as running on `platform`: its error code, or "acquired", and the ms
  // it took). Injected errors make each row run the same on every host and as any user
  const child = (name: string, stubs: string, body: string) => {
    const script = join(tmp, `${name}.ts`);
    writeFileSync(script, `import { createRequire } from "node:module";
const fs = createRequire(import.meta.url)("node:fs"), real = { ...fs };
${stubs}
const { withLock } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/project.ts"))});
const { createExclusive } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/safe-write.ts"))});
const attempt = async (file, platform) => {
  const was = Object.getOwnPropertyDescriptor(process, "platform"), t = performance.now();
  Object.defineProperty(process, "platform", { value: platform });
  let code; try { await withLock(file, () => {}, 300); code = "acquired"; } catch (e) { code = e.code; } finally { Object.defineProperty(process, "platform", was); }
  return { code, ms: Math.round(performance.now() - t) };
};
${body}
`);
    const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
    try { return JSON.parse(r.stdout); } catch { return { out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) }; }
  };
  const fail = (code: string, what: string) => `Object.assign(new Error("${code}: ${what}"), { code: "${code}" })`;
  // a held lock that cannot be read (on Windows: delete pending, EPERM/EACCES) is waited out on Windows, and its deadline says `locked` (retry), not the
  // read error; elsewhere the read error is thrown at once
  {
    const D6 = join(tmp, "lock6"), L6 = join(D6, "lock");
    mkdirSync(D6);
    writeFileSync(L6, lockBody(process.pid));
    const j = child("lock-unreadable", `fs.readFileSync = (f, ...a) => { if (f === ${JSON.stringify(L6)}) throw ${fail("EACCES", "permission denied, open")}; return real.readFileSync(f, ...a); };`,
      `console.log(JSON.stringify({ onWin: await attempt(${JSON.stringify(L6)}, "win32"), off: await attempt(${JSON.stringify(L6)}, "linux") }));`);
    check("a held lock that cannot be read: Windows waits it out and its deadline reports `locked`; elsewhere the read error comes at once",
      j.onWin?.code === "locked" && j.onWin.ms >= 250 && j.off?.code === "EACCES" && j.off.ms < 250 && readFileSync(L6, "utf8") === lockBody(process.pid), j);
  }
  // a volume that refuses every hard link with EPERM (a share without them): on Windows that EPERM is also what a delete pending lock gives, so a link
  // made beside the lock settles it: refused, the lock reports unsupported_fs at once, not after its wait nor as `locked`; creating a project too
  {
    const D7 = join(tmp, "lock7");
    mkdirSync(D7);
    const j = child("link-refused", `fs.linkSync = () => { throw ${fail("EPERM", "operation not permitted, link")}; };`,
      `const lock = await attempt(${JSON.stringify(join(D7, "lock"))}, "win32");
let made; try { made = createExclusive(${JSON.stringify(join(D7, "project.json"))}, "{}"); } catch (e) { made = e.code; }
console.log(JSON.stringify({ lock, made }));`);
    check("a volume that refuses hard links (EPERM): on Windows the lock reports unsupported_fs at once, not `locked`; createExclusive reports it too",
      j.lock?.code === "unsupported_fs" && j.lock.ms < 250 && j.made === "unsupported_fs" && !readdirSync(D7).length, { j, files: readdirSync(D7) });
  }
  // the lock's own name refuses the link with EPERM (on Windows: delete pending, just released by another process) while links work beside it: the lock
  // is waited out and its deadline says `locked` (retry), never that the volume lacks hard links
  {
    const D8 = join(tmp, "lock8"), L8 = join(D8, "lock");
    mkdirSync(D8);
    const j = child("lock-delete-pending", `fs.linkSync = (a, b) => { if (b === ${JSON.stringify(L8)}) throw ${fail("EPERM", "operation not permitted, link")}; return real.linkSync(a, b); };`,
      `console.log(JSON.stringify({ lock: await attempt(${JSON.stringify(L8)}, "win32") }));`);
    check("a lock name still delete pending where hard links work: Windows waits it out and reports `locked`, not unsupported_fs",
      j.lock?.code === "locked" && j.lock.ms >= 250 && !readdirSync(D8).length, { j, files: readdirSync(D8) });
  }
  // releasing the lock after the guarded call: on Windows another process (a scanner without delete sharing) may hold the lock file, so its delete
  // fails with EPERM. The call's outcome stands (its result, or its own error); the delete is retried, and a lock still held then is removed by a
  // retry in the background, not left with this live pid. Presented as win32, the lock's delete refused while `refusing` says so
  {
    const D9 = join(tmp, "lock9"), L9 = join(D9, "lock");
    mkdirSync(D9);
    const j = child("lock-release-held", `let refusing = 0; const notices = [], write = process.stderr.write.bind(process.stderr);
process.stderr.write = (s, ...a) => { notices.push(String(s)); return write(s, ...a); };
fs.rmSync = (p, ...a) => { if (p === ${JSON.stringify(L9)} && refusing && refusing--) throw ${fail("EPERM", "operation not permitted, unlink")}; return real.rmSync(p, ...a); };
Object.defineProperty(process, "platform", { value: "win32" });`,
      `const run = async (fn) => { const t = performance.now(); let out; try { out = await withLock(${JSON.stringify(L9)}, fn, 300); } catch (e) { out = "threw " + (e.message ?? e); } return { out, ms: Math.round(performance.now() - t), left: fs.existsSync(${JSON.stringify(L9)}) }; };
refusing = 3; const brief = await run(() => "done");
refusing = 3; const failed = await run(() => { throw new Error("boom"); });
refusing = Infinity; const long = await run(() => "done");
const told = notices.some((n) => n.includes(${JSON.stringify(L9)}));
refusing = 0; const next = await run(() => "next");
refusing = Infinity; const again = await run(() => "again");
refusing = 0; const t = performance.now(); while (fs.existsSync(${JSON.stringify(L9)}) && performance.now() - t < 5000) await new Promise((r) => setTimeout(r, 50));
console.log(JSON.stringify({ brief, failed, long, told, next, again, later: fs.existsSync(${JSON.stringify(L9)}) }));`);
    check("Windows, a lock file held briefly at release: the call's result stands and the lock is removed once free",
      j.brief?.out === "done" && !j.brief.left, j);
    check("Windows, the same when the guarded call threw: its own error comes out, not the release's, and the lock is removed",
      j.failed?.out === "threw boom" && !j.failed.left, j);
    check("Windows, a lock file held past the wait at release: the call's result stands and a notice names the lock",
      j.long?.out === "done" && j.long.left && j.told, j);
    // a long-lived process (the MCP server) does not exit to free its lock: its next call
    // removes the lock it left once the file is free and takes it; a lock left again is removed by the background retry
    check("Windows, the next call in the same process takes the lock it left, without the process exiting",
      j.next?.out === "next" && !j.next.left, j);
    check("Windows, a lock left by a release is removed by the background retry once the file is free",
      j.again?.out === "again" && j.again.left && j.later === false, j);
    check("Windows, the release waits for a held lock file no longer than the call's own lock wait (300 ms here), not the 5 s write wait",
      j.long?.out === "done" && j.long.ms < 2000, j);
  }
  // the background retries, driven by hand (setInterval replaced) so their order is fixed: a retry left from an earlier release must not touch a
  // later release's lock. Release A cannot remove its lock; the next call takes it back and its own release B is refused too. A's retry, if still
  // running, then meets an error that is not a held file; B's retry, once the file is free, must still remove B's lock. While this process's own
  // leftover is held, a call that waits it out is told so, not that another process holds it
  {
    const D10 = join(tmp, "lock10"), L10 = join(D10, "lock");
    mkdirSync(D10);
    const j = child("lock-release-retries", `let mode = "free"; const timers = [];
globalThis.setInterval = (cb) => { const t = { cb, cleared: false, unref() { return t; } }; timers.push(t); return t; };
globalThis.clearInterval = (t) => { if (t) t.cleared = true; };
process.stderr.write = () => true;
fs.rmSync = (p, ...a) => { if (p === ${JSON.stringify(L10)} && mode !== "free") throw mode === "eio" ? ${fail("EIO", "i/o error, unlink")} : ${fail("EPERM", "operation not permitted, unlink")}; return real.rmSync(p, ...a); };
Object.defineProperty(process, "platform", { value: "win32" });`,
      `const lock = async (fn) => { try { return await withLock(${JSON.stringify(L10)}, fn, 300); } catch (e) { return { code: e.code, message: e.message }; } };
mode = "held"; await lock(() => "a");
const waited = await lock(() => "never");
mode = "free"; const b = await lock(() => { mode = "held"; return "b"; });
const [ta, tb] = timers;
mode = "eio"; if (ta && !ta.cleared) ta.cb();
mode = "free"; if (tb && !tb.cleared) tb.cb();
console.log(JSON.stringify({ waited, b, retries: timers.length, aCleared: !!ta?.cleared, left: fs.existsSync(${JSON.stringify(L10)}) }));`);
    check("Windows, a retry left from an earlier release does not drop a later release's lock: that later retry still removes it once the file is free",
      j.b === "b" && j.retries === 2 && j.left === false, j);
    check("Windows, a call that waits out this process's own lock it could not remove is told so, not that another process holds it",
      j.waited?.code === "locked" && /this process/.test(j.waited.message) && !/another AgentCut process/.test(j.waited.message), j);
  }
  // a temp the lock code made is briefly held by another program (a scanner) when it is removed: the removal is retried, so the outcome stands
  // (here `locked`), nothing is left beside the lock and nothing is reported. The first removal of each temp fails with EBUSY or EPERM
  const once = (code: string, match: string) => `const tried = new Set();
fs.rmSync = (f, ...a) => { if (String(f).includes(${JSON.stringify(match)}) && !tried.has(f)) { tried.add(f); throw ${fail(code, "resource busy or locked, unlink")}; } return real.rmSync(f, ...a); };
let notices = 0; const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (t, ...a) => { if (String(t).includes("could not remove")) notices++; return write(t, ...a); };`;
  { // the probe a refused lock link makes: its cleanup failing must not escape as the lock's error
    const D11 = join(tmp, "lock11"), L11 = join(D11, "lock");
    mkdirSync(D11);
    const j = child("probe-busy", `fs.linkSync = (a, b) => { if (b === ${JSON.stringify(L11)}) throw ${fail("EPERM", "operation not permitted, link")}; return real.linkSync(a, b); };
${once("EPERM", "link-probe")}`, `console.log(JSON.stringify({ lock: await attempt(${JSON.stringify(L11)}, "win32"), notices }));`);
    check("Windows, a lock name delete pending whose link probe is briefly held on removal: still `locked` at the deadline, no probe file left, no notice",
      j.lock?.code === "locked" && j.notices === 0 && !readdirSync(D11).length, { j, files: readdirSync(D11) });
  }
  { // every try at a held lock makes a temp beside it: each one briefly held on removal must not be left behind, nor reported, try after try
    const D12 = join(tmp, "lock12"), L12 = join(D12, "lock");
    mkdirSync(D12);
    writeFileSync(L12, lockBody(process.pid));
    const j = child("temp-busy", once("EBUSY", ".part-"), `console.log(JSON.stringify({ lock: await attempt(${JSON.stringify(L12)}, "linux"), notices }));`);
    check("a held lock whose temps are briefly held on removal: `locked` at the deadline, only the lock left, no notice",
      j.lock?.code === "locked" && j.notices === 0 && readdirSync(D12).join() === "lock", { j, files: readdirSync(D12) });
  }
}

// ---------------------------------------------------------------- media + fake uv
const m = join(tmp, "media");
mkdirSync(m);
ff("-f", "lavfi", "-i", "color=c=0x00ff00:s=320x180:r=30:d=2", "-pix_fmt", "yuv420p", join(m, "green.mp4"));
ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-pix_fmt", "yuv420p", join(m, "src.mp4"));
const calls = join(tmp, "calls.log"), fake = fakePath(join(tmp, "fake-uv"));
// matte = left half transparent; emits progress lines like the real helper, and is slow enough to outlive a 0 s wait
writeFake(fake, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const job = JSON.parse(process.argv.at(-1));
appendFileSync(${JSON.stringify(calls)}, job.cmd + "\\n");
if (job.cmd !== "matte") { process.stdout.write(JSON.stringify({ samples: [{ t: 0, x: 0.5, y: 0.5, kind: "face" }] })); process.exit(0); }
const vf = "scale=" + job.w + ":" + job.h + ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,W/2),0,255)'";
const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", job.path, "-an", "-vf", vf, "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { encoding: "utf8" });
if (r.status) { process.stderr.write(r.stderr); process.exit(1); }
for (let i = 1; i <= 60; i += 10) { process.stderr.write("AGENTCUT_PROGRESS " + i + "\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120); }
process.stdout.write(JSON.stringify({ out: job.out, frames: 60 }));
`);
const nCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);

// ---------------------------------------------------------------- prepare as an MCP job
console.log("prepare (MCP background job)");
const P = join(tmp, "proj");
let extraCalls = 0; // helper runs of the model projects in the MCP block below, not of P
{
  const env = { ...(process.env as Record<string, string>), AGENTCUT_UV: fake };
  // the server runs with a stub fetch loaded by --preload (the test's own file), so nothing touches the network. Every download attempt is recorded.
  // Default: answered 404. While the file `slowFlag` exists: a 3000-byte body (every matte pin is patched to it in the server) whose first 1000 bytes arrive
  // at once and the rest only when the file `releaseFlag` exists; an abort of the request ends the body.
  const fetchLog = join(tmp, "jobs-fetch.log"), fetchStub = join(tmp, "jobs-fetch-stub.ts"), slowFlag = join(tmp, "jobs-fetch-slow"), releaseFlag = join(tmp, "jobs-fetch-release");
  writeFileSync(fetchStub, `import { appendFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { MATTE_PINS } from ${JSON.stringify(resolve(import.meta.dir, "../src/model.ts"))};
const parts = [97, 98, 99].map((b) => Buffer.alloc(1000, b)), body = Buffer.concat(parts);
for (const pin of Object.values(MATTE_PINS)) Object.assign(pin, { sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length });
globalThis.fetch = (async (u: unknown, init?: { signal?: AbortSignal }) => {
  appendFileSync(${JSON.stringify(fetchLog)}, String(u) + "\\n");
  if (!existsSync(${JSON.stringify(slowFlag)})) return new Response("no", { status: 404 });
  let i = 0;
  return new Response(new ReadableStream({ async pull(c) {
    if (i > 0) while (!existsSync(${JSON.stringify(releaseFlag)})) { if (init?.signal?.aborted) return c.error(init.signal.reason); await new Promise((r) => setTimeout(r, 20)); }
    if (i < parts.length) c.enqueue(parts[i++]); else c.close();
  } }));
}) as typeof fetch;
`);
  const client = new Client({ name: "jobs-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", "--preload", fetchStub, MCP_TS], env }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return JSON.parse(r.content.find((c: any) => c.type === "text").text);
  };
  const created = await call("create_project", { path: P, preset: "720p" });
  const t1 = performance.now();
  const ap = await call("apply_ops", { revision: created.revision, ops: [
    { op: "add_clip", track: "main", src: join(m, "green.mp4"), duration: 2 },
    { op: "add_clip", track: "overlay", src: join(m, "src.mp4"), at: 0, duration: 2 },
    { op: "remove_background", id: "vid2" }] });
  check("apply_ops returns at once, tells the agent to prepare", ap.ok && ap.prepare_needed && ap.results[2].pending && performance.now() - t1 < 2000 && nCalls() === 0, ap);
  const pv = await call("preview_frame", { t: 1 });
  check("preview_frame before prepare -> not_prepared", !pv.ok && pv.error.code === "not_prepared" && /prepare/.test(pv.error.hint), pv);
  const st = await call("prepare", { status_only: true });
  check("prepare status_only lists the missing matte", st.ok && !st.ready && st.missing[0].kind === "matte" && st.missing[0].frames === 60 && nCalls() === 0, st);
  const job = await call("prepare", { wait_seconds: 0 });
  check("prepare returns a running job", job.ok && job.status === "running" && job.kind === "prepare" && /render_status/.test(job.hint), job);
  let seen = 0, last: any;
  for (let i = 0; i < 100; i++) {
    last = await call("render_status", { job_id: job.job_id, wait_seconds: 0.2 });
    if (last.status === "running" && last.progress > 0 && last.progress < 1) seen++;
    if (last.status !== "running") break;
  }
  check("render_status shows partial progress, then done with the matte", seen > 0 && last.status === "done" && last.progress === 1 && last.result.computed[0].kind === "matte", { seen, last });
  const pv2 = await call("preview_frame", { t: 1 });
  check("preview works after prepare", pv2.ok, pv2);
  const again = await call("prepare", {});
  check("second prepare: nothing to compute", again.status === "done" && again.result.computed.length === 0 && nCalls() === 1, again);
  // a model that is not cached: the MCP prepare tool refuses it, and allow_download lets the job reach the model download
  const Q = join(tmp, "proj-model");
  const madeQ = await call("create_project", { path: Q, preset: "720p" });
  await call("apply_ops", { project: Q, revision: madeQ.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), duration: 2 }, { op: "remove_background", id: "vid1", model: "silueta" }] });
  const qs = await call("prepare", { project: Q, status_only: true }), calls0 = nCalls();
  check("MCP prepare status_only lists the model to download", qs.ok && qs.models_to_download?.[0]?.model === "silueta" && qs.models_to_download[0].approx_mb === 44, qs);
  const q1 = await call("prepare", { project: Q, wait_seconds: 10 });
  check("MCP prepare without allow_download: model_not_cached, the helper never runs", q1.status === "failed" && q1.error?.code === "model_not_cached" && nCalls() === calls0, q1);
  const q2 = await call("prepare", { project: Q, allow_download: true, wait_seconds: 10 });
  const fetched = existsSync(fetchLog) ? readFileSync(fetchLog, "utf8").split("\n").filter(Boolean) : [];
  check("MCP prepare allow_download=true passes the gate and reaches the pinned download (stub 404 -> model_download_failed), the helper never runs",
    q2.status === "failed" && q2.error?.code === "model_download_failed" && fetched.join() === (await import("../src/model.ts")).MATTE_PINS.silueta.url && nCalls() === calls0, { q2, fetched });
  { // byte progress: a running prepare that downloads shows download {model, bytes, total_bytes}; a settled job (done or cancelled) shows none
    const dlProject = async (dir: string, model: string) => {
      const madeDir = await call("create_project", { path: dir, preset: "720p" });
      await call("apply_ops", { project: dir, revision: madeDir.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), duration: 2 }, { op: "remove_background", id: "vid1", model }] });
    };
    const poll = async (id: string, until: (r: any) => boolean) => { let r: any; for (let i = 0; i < 200; i++) { r = await call("render_status", { job_id: id, wait_seconds: 0 }); if (until(r)) break; await new Promise((ok) => setTimeout(ok, 50)); } return r; };
    writeFileSync(slowFlag, "1");
    const D1 = join(tmp, "proj-dl-done"), D2 = join(tmp, "proj-dl-cancel");
    await dlProject(D1, "isnet-general-use");
    const runs0 = nCalls(), started = await call("prepare", { project: D1, allow_download: true, wait_seconds: 0 });
    const held = await poll(started.job_id, (r) => r.download?.bytes >= 1000);
    check("render_status during a download: running, with download.model, total_bytes the pin's size and 0 <= bytes < total_bytes", held.status === "running" && held.download?.model === "isnet-general-use" && held.download.total_bytes === 3000 && held.download.bytes >= 0 && held.download.bytes < held.download.total_bytes, held);
    writeFileSync(releaseFlag, "1");
    const done = await call("render_status", { job_id: started.job_id, wait_seconds: 10 });
    check("the done reply of a prepare that downloaded has no download field, and the helper ran once", done.status === "done" && !("download" in done) && done.result?.computed?.[0]?.kind === "matte" && nCalls() === runs0 + 1, done);
    rmSync(releaseFlag, { force: true });
    await dlProject(D2, "u2net_human_seg");
    const s2 = await call("prepare", { project: D2, allow_download: true, wait_seconds: 0 });
    await poll(s2.job_id, (r) => r.download?.bytes >= 1000);
    const stopped = await call("cancel_job", { job_id: s2.job_id }), after = await call("render_status", { job_id: s2.job_id, wait_seconds: 0 });
    check("a prepare cancelled mid-download is cancelled and shows no download field, in the cancel reply or later", stopped.status === "cancelled" && !("download" in stopped) && after.status === "cancelled" && !("download" in after) && nCalls() === runs0 + 1, { stopped, after });
    { // a long session does not keep every finished job: past JOBS_KEPT the earliest-ended ones answer not_found; a running one is never dropped
      const { JOBS_KEPT } = await import("../src/jobs.ts");
      const D3 = join(tmp, "proj-dl-keep");
      await dlProject(D3, "silueta");
      const held = await call("prepare", { project: D3, allow_download: true, wait_seconds: 0 }); // the oldest job, running throughout
      await poll(held.job_id, (r) => r.download?.bytes >= 1000);
      const ids: string[] = [];
      for (let i = 0; i < JOBS_KEPT + 2; i++) ids.push((await call("prepare", { project: P, wait_seconds: 10 })).job_id); // nothing is pending, so each settles at once
      const [oldest, newest, running] = [await call("render_status", { job_id: ids[0], wait_seconds: 0 }), await call("render_status", { job_id: ids.at(-1), wait_seconds: 0 }), await call("render_status", { job_id: held.job_id, wait_seconds: 0 })];
      check(`the oldest of ${JOBS_KEPT + 2} finished jobs is forgotten: render_status answers not_found`, oldest.ok === false && oldest.error?.code === "not_found", oldest);
      check("  the newest finished job is kept", newest.ok === true && newest.status === "done", newest);
      check("  a job still running is kept, older than all of them", running.ok === true && running.status === "running", running);
      const stopped = await call("cancel_job", { job_id: held.job_id }); // the job that started first now ends last
      await call("prepare", { project: P, wait_seconds: 10 }); // a job that starts and ends after it must not push it out
      const ended = await call("render_status", { job_id: held.job_id, wait_seconds: 0 });
      check("a job is kept by when it ended: the first started, ended after the others, still answers", stopped.status === "cancelled" && ended.status === "cancelled", { stopped, ended });
    }
    rmSync(slowFlag, { force: true });
    extraCalls = nCalls() - 1; // the one helper run of the download project (P ran it once)
  }
  await client.close();
}

// ---------------------------------------------------------------- render + cache via api
console.log("render + cache");
process.env.AGENTCUT_UV = fake;
const api = await import("./author-api.ts");
// this suite's rows are about jobs, prepare and the history files, not concurrency: a call reads the project's revision (info) and uses it
const out = join(tmp, "out.mp4");
const rr: any = await api.render(P, { out, quality: "draft", sheet: false });
check("render uses the prepared matte (no helper call)", rr.frames === 60 && nCalls() - extraCalls === 1, rr);
const png = join(tmp, "f.png");
await api.frame(P, 1, { out: png, scale: 0.5 });
const pix = (x: number) => [...spawnSync("ffmpeg", ["-v", "error", "-i", png, "-vf", `crop=1:1:${x}:180`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout];
check("matte composited: left half shows the green background", pix(40)[1] > 200 && pix(40)[0] < 60, pix(40));

const cache = join(P, ".agentcut", "cache");
const matte = readdirSync(cache).find((f) => f.startsWith("matte-"))!;
// an orphan analysis (no clip needs it) and an old preview
writeFileSync(join(cache, "subject-0123456789abcdef0123.json"), JSON.stringify({ samples: [] }).padEnd(4096));
const info0: any = await api.cache.info(P);
check("cache info: sizes per area, the matte referenced, the orphan not", info0.cache.files === 2 && info0.cache.referenced.files === 1 && info0.previews.files >= 1, info0);
const pr1: any = await api.cache.prune(P);
check("prune (default): removes only unreferenced cache files", pr1.removed.files >= 2 && existsSync(join(cache, matte)) && !existsSync(join(cache, "subject-0123456789abcdef0123.json")) && pr1.removed_referenced === 0, pr1);
check("prepared project still previews after a default prune", !!(await api.frame(P, 1, { out: png })).image);
const pr2: any = await api.cache.prune(P, { maxMb: 0 });
check("prune max_mb=0 removes referenced files too, with a prepare hint", !existsSync(join(cache, matte)) && pr2.removed_referenced >= 1 && /prepare/.test(pr2.hint), pr2);
const nf: any = await api.frame(P, 1, { out: png }).catch((e) => e);
check("after pruning the matte, preview asks for prepare again", nf.code === "not_prepared", nf);
await api.prepare(P);
check("prepare rebuilds it", existsSync(join(cache, matte)) && nCalls() - extraCalls === 2);
const bad = await (async () => { try { await api.cache.prune(P, { olderThan: "soon" }); } catch (e: any) { return e.code; } })();
check("bad older_than -> bad_value", bad === "bad_value");

// older_than: only files older than the cutoff go
const prev = join(P, "previews");
const oldF = join(prev, "old.jpg"), newF = join(prev, "new.jpg");
writeFileSync(oldF, "x".repeat(1000));
writeFileSync(newF, "x".repeat(1000));
const week = Date.now() / 1000 - 8 * 86400;
utimesSync(oldF, week, week);
const pr3: any = await api.cache.prune(P, { olderThan: "7d" });
check("older_than=7d removes only old unreferenced files", !existsSync(oldF) && existsSync(newF) && existsSync(join(cache, matte)) && pr3.removed.files === 1, pr3);

// files another process holds open. Windows refuses their delete while they are held (EBUSY): prune waits, and a file still held when the
// wait is over stays and is listed in in_use. POSIX deletes an open file at once.
{
  const brief = join(prev, "held-brief.bin"), long = join(prev, "held-long.bin");
  writeFileSync(brief, "x"); writeFileSync(long, "x");
  if (process.platform === "win32") {
    const hold = (f: string, then: string) => {
      const h = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", `$h = [IO.File]::Open($env:AC_HOLD, 'Open', 'Read', 'None'); 'ready'; ${then}`], { env: { ...process.env, AC_HOLD: f }, stdio: ["pipe", "pipe", "inherit"] });
      const ready = new Promise<string>((r) => { let out = ""; h.stdout!.on("data", (d) => { out += d; if (out.includes("ready")) r("ready"); }); h.on("error", (e) => r(String(e))); h.on("exit", (c) => r(`exit ${c}`)); });
      return { h, ready };
    };
    // the brief holder lets go on its own clock; it starts last so its 500 ms are not spent waiting for the other
    const l = hold(long, "[void][Console]::In.ReadLine()"), lr = await l.ready, b = hold(brief, "Start-Sleep -Milliseconds 500"), br = await b.ready;
    const r: any = await (async () => { try { return await api.cache.prune(P); } catch (e) { return e; } })();
    l.h.stdin!.end(); await new Promise((res) => (l.h.exitCode !== null ? res(0) : l.h.once("exit", res)));
    check("Windows: prune waits for a file held open briefly and deletes it; one still held when the wait is over stays, listed in in_use",
      lr === "ready" && br === "ready" && r.files?.includes("previews/held-brief.bin") && !existsSync(brief) && existsSync(long) && JSON.stringify(r.in_use) === JSON.stringify(["previews/held-long.bin"]),
      { lr, br, code: r.code, message: r.message, files: r.files, in_use: r.in_use });
  } else {
    const fds = [openSync(brief, "r"), openSync(long, "r")], r: any = await api.cache.prune(P);
    fds.forEach((fd) => closeSync(fd));
    check("POSIX: prune deletes files held open at once; in_use is empty", !existsSync(brief) && !existsSync(long) && Array.isArray(r.in_use) && r.in_use.length === 0, r);
  }
  rmSync(long, { force: true });
}

// automatic previews cap: the newest preview stays, oldest go first; outputs outside previews/ are untouched
process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.3";
for (let i = 0; i < 6; i++) { const f = join(prev, `filler-${i}.bin`); writeFileSync(f, Buffer.alloc(100_000)); utimesSync(f, week + i, week + i); }
const fr = await api.frame(P, 1.5, { scale: 0.5 });
const left = readdirSync(prev), bytes = left.reduce((n, f) => n + statSync(join(prev, f)).size, 0);
check("previews/ capped automatically after a preview (newest kept)", existsSync(fr.image) && bytes <= 0.3 * (1 << 20) && !left.includes("filler-0.bin") && left.includes("filler-5.bin"), { left, bytes });
check("outputs outside previews/ are not touched by the cap", existsSync(png) && existsSync(out));
delete process.env.AGENTCUT_PREVIEWS_MAX_MB;

// CLI: one JSON object
const cli = (...a: string[]) => runCli([...a, "-p", P], { author: undefined, env: { AGENTCUT_UV: fake } }).json;
const ci = cli("cache", "info"), cp = cli("cache", "prune", "--older-than", "30d"), ps = cli("prepare", "--status");
check("CLI cache info / prune / prepare --status print one JSON object", ci.ok && ci.total.files > 0 && cp.ok && cp.removed.files === 0 && ps.ok && ps.ready === true, { ci, cp, ps });
// prepare resolves the pending requests of whatever timeline is there, so it takes no revision: it needs only the author and returns the revision it wrote
const pnone = cli("prepare", "--author", "jobs");
check("CLI prepare needs no revision and returns the project's revision", pnone.ok === true && pnone.ready === true && Number.isInteger(pnone.revision), pnone);

// prepare while the timeline keeps changing: the missing set is never settled in the round budget -> conflict, not internal
console.log("prepare vs concurrent edits");
{
  const P2 = join(tmp, "proj-race"), srcs = [0, 1, 2, 3].map((i) => join(m, `race-${i}.mp4`));
  srcs.forEach((f, i) => ff("-f", "lavfi", "-i", `testsrc2=s=${160 + 16 * i}x90:r=30:d=1`, "-pix_fmt", "yuv420p", f));
  api.create(P2, { preset: "720p" });
  const addMatte = (i: number) => applyLatest(P2, [{ op: "add_clip", track: `t${i}`, src: srcs[i], at: 0, duration: 1 }, { op: "remove_background", id: `vid${i + 1}` }]);
  await addMatte(0);
  let edits = 1;
  // once a round's matte is on disk (edits-th matte file), add one more clip that needs a new matte
  const mattes = () => readdirSync(join(P2, ".agentcut", "cache")).filter((f) => f.startsWith("matte-")).length;
  const pending: Promise<unknown>[] = [];
  const r: any = await api.prepare(P2, { progress: (d, n) => { if (d === n && edits < 4 && mattes() >= edits) pending.push(addMatte(edits++)); } }).catch((e) => e);
  await Promise.all(pending);
  check("edits landing every round: prepare fails `conflict` with a prepare-again hint, not `internal`", r.code === "conflict" && /prepare/.test(r.hint ?? "") && edits === 4, { code: r.code, hint: r.hint, edits });
}

// prepare that cannot settle with no edit in between (the matte vanishes after every compute): a bug -> internal, revision unchanged
{
  const P3 = join(tmp, "proj-stuck"), cache3 = join(P3, ".agentcut", "cache");
  api.create(P3, { preset: "720p" });
  await applyLatest(P3, [{ op: "add_clip", track: "main", src: join(m, "race-0.mp4"), at: 0, duration: 1 }, { op: "remove_background", id: "vid1" }]);
  const rev = ((await api.info(P3)) as any).revision;
  const r: any = await api.prepare(P3, { progress: (d, n) => {
    // runs after vision.ts renamed the matte into place: delete it so the next round finds it missing again
    if (d === n) for (const f of readdirSync(cache3)) if (f.startsWith("matte-") && !f.includes(".part-")) rmSync(join(cache3, f), { force: true });
  } }).catch((e) => e);
  check("matte that never stays: prepare fails `internal` and the revision did not move", r.code === "internal" && ((await api.info(P3)) as any).revision === rev, { code: r.code, rev, now: ((await api.info(P3)) as any).revision });
}

// prepare records who ran it in its own history entry, and needs an author before it computes anything
{
  const P4 = join(tmp, "proj-prepare-author"), real = await import("../src/api.ts");
  mkdirSync(join(tmp, "cache", "models", "face_detection_yunet_2023mar"), { recursive: true }); writeFileSync(join(tmp, "cache", "models", "face_detection_yunet_2023mar", "face_detection_yunet_2023mar.onnx"), ""); // cached, as the matte model is: the fake helper does the work
  api.create(P4, { preset: "reels" });
  await applyLatest(P4, [{ op: "add_clip", track: "main", src: join(m, "race-0.mp4"), at: 0, duration: 1 }, { op: "auto_reframe", id: "vid1" }], { author: "alice" });
  const calls0 = nCalls(), rev0 = ((await api.info(P4)) as any).revision;
  const none: any = await Promise.resolve().then(() => real.prepare(P4)).catch((e) => e);
  check("prepare with no author is missing_author, computes nothing and saves nothing", none.code === "missing_author" && nCalls() === calls0 && ((await api.info(P4)) as any).revision === rev0, { code: none.code, calls: nCalls() - calls0 });
  const nowhere: any = await Promise.resolve().then(() => real.prepare(join(tmp, "no-such-project"))).catch((e) => e);
  check("prepare checks the author before it opens the project or sweeps anything", nowhere.code === "missing_author", { code: nowhere.code });
  const done: any = await api.prepare(P4, { author: "prep-bot" });
  check("prepare saves its pending requests under the author it was given", done.ready === true && JSON.stringify(api.history(P4).undo.map((e) => [e.label, e.author])) === JSON.stringify([["add_clip, auto_reframe", "alice"], ["prepare", "prep-bot"]]), api.history(P4));
}

// ---------------------------------------------------------------- the server as a raw child (stdin EOF, signals, exit code)
// [pid, parent pid, start ms] of every process, in one read (PowerShell starts in about a second on Windows, so a query per process let a render end
// mid-walk); the start is NaN where Windows gives none (System, Idle) and on POSIX, which needs none
const procTable = (): number[][] => (process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $t = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 'NaN' }; \"$($_.ProcessId) $($_.ParentProcessId) $t\" }"], { encoding: "utf8" })
  : spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })).stdout.split(/\r?\n/).map((l) => { const [p, pp, t] = l.trim().split(/\s+/).map(Number); return [p, pp, t ?? NaN]; }).filter(([p, pp]) => p > 0 && pp > 0);
/** a process running src/reaper.ts (or the binary's __reaper): one per AgentCut process with children, which outlives a cancelled job by design */
const isReaper = (pid: number) => process.platform !== "win32" && /reaper\.(ts|js)\b|__reaper/.test(spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout);
// the processes under `pid`, which the rows below kill, walked as the test runner's deadline walks them (descendants, scripts/proc-table.ts); the table is
// read synchronously here because tree() runs inside until()'s polling predicates
const tree = (pid: number): number[] => descendants(pid, procTable(), process.platform === "win32").tree;
{ // a stand-in table: 400 started before 100 yet names it as parent (an older process under a reused pid, like csrss under a server in diag #138),
  // 600 has no start; on POSIX every row is a child
  const rows = [[100, 1, 5000], [200, 100, 6000], [300, 200, 7000], [400, 100, 1000], [500, 400, 2000], [600, 100, NaN], [700, 600, 8000]];
  const win = descendants(100, rows, true), posix = descendants(100, rows, false), sorted = (l: number[]) => JSON.stringify([...l].sort((x, y) => x - y));
  check("tree on Windows leaves out a process that started before the pid it names as parent, one with no start, and their children; on POSIX every row is a child",
    sorted(win.tree) === "[200,300]" && sorted(win.undated) === "[600]" && sorted(posix.tree) === "[200,300,400,500,600,700]" && !posix.undated.length, { win, posix });
}
const osTmp = join(tmp, "os-tmp"); // TMPDIR of every server below: nothing of AgentCut may land here
mkdirSync(osTmp);
function mcpProc(env: Record<string, string>, bunArgs: string[] = []) {
  const child = spawn(process.execPath, [...bunArgs, MCP_TS], { env: { ...(process.env as Record<string, string>), TMPDIR: osTmp, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; // kept for the rows that read the server's notices, and passed on as before
  child.stderr.on("data", (d) => { stderr += d; process.stderr.write(d); });
  let buf = "", id = 0, exit: { code: number | null; signal: string | null; at: number } | null = null;
  const waiting = new Map<number, (m: any) => void>();
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); } } });
  child.on("exit", (code, signal) => { exit = { code, signal, at: performance.now() }; });
  /** a request whose id the caller keeps, to cancel it later */
  const start = (method: string, params: unknown) => { const i = ++id; const p = new Promise<any>((res) => { waiting.set(i, res); }); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); return { id: i, p }; };
  const rpc = (method: string, params: unknown) => start(method, params).p;
  return {
    child, pid: child.pid!, rpc, start, notify: (method: string, params: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"), get exit() { return exit; }, get stderr() { return stderr; },
    init: async () => { await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "jobs-test", version: "1" } }); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); },
    call: async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await rpc("tools/call", { name, arguments: args })).result.content.find((c: any) => c.type === "text").text),
  };
}
// The server's stop. Windows has no signal a process can catch: process.kill(pid, "SIGTERM") there is TerminateProcess (exit code 1, no handler
// runs), so there the stop rows use the server's other stop, stdin EOF, which runs the same shutdown and exits 0.
const win = process.platform === "win32";
const STOP = win ? "stdin EOF" : "SIGTERM", STOP_CODE = win ? 0 : 143;
const stopServer = (srv: ReturnType<typeof mcpProc>) => { if (win) srv.child.stdin.end(); else process.kill(srv.pid, "SIGTERM"); };
/** what a render left in <project>/.agentcut/tmp */
const renderTmpLeft = (proj: string) => (existsSync(join(proj, ".agentcut", "tmp")) ? readdirSync(join(proj, ".agentcut", "tmp")) : []);
const partsIn = (d: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.includes(".part-")) : []);

// a render never leaves a partial or truncated file at the output path: it writes <out>.part-<pid>-<rand><ext> and renames on success
console.log("render output is atomic");
{
  const P4 = join(tmp, "proj-atomic"), dir = join(tmp, "atomic-out");
  mkdirSync(dir);
  api.create(P4, { preset: "720p" });
  await applyLatest(P4, [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }]);
  const failAfter = (k: number) => (d: number) => { if (d >= k) throw new Error("progress callback failed"); };
  // R1: a mid-render failure (single worker) leaves nothing at the output path and no part file
  const o1 = join(dir, "fail.mp4");
  const f1: any = await api.render(P4, { out: o1, quality: "draft", sheet: false, workers: 1, progress: failAfter(5) }).catch((e) => e);
  check("R1: render failing mid-way rejects and leaves no output and no part file", f1?.message === "progress callback failed" && !existsSync(o1) && !partsIn(dir).length, { f1: f1?.message, files: readdirSync(dir) });
  // an existing output survives a failed re-render untouched (it is replaced only when the new one is complete)
  const o2 = join(dir, "keep.mp4");
  writeFileSync(o2, "previous render");
  await api.render(P4, { out: o2, quality: "draft", sheet: false, workers: 1, progress: failAfter(5) }).catch(() => {});
  check("a failed re-render keeps the previous output as it was", readFileSync(o2, "utf8") === "previous render" && !partsIn(dir).length, readdirSync(dir));
  // success: complete file at the output path, no part left (video, gif, audio-only)
  for (const [name, o] of [["mp4", { workers: 1 }], ["mp4 with workers", { workers: 2 }], ["gif", { workers: 1 }], ["wav", {}]] as const) {
    const f = join(dir, `ok-${name.replace(/\W+/g, "-")}.${name.split(" ")[0]}`);
    const r: any = await api.render(P4, { out: f, quality: "draft", sheet: false, ...o });
    check(`${name}: output is complete and no part file is left`, r.output === f && statSync(f).size === r.size_bytes && r.size_bytes > 0 && !partsIn(dir).length, { r: r.output, files: readdirSync(dir) });
  }

  // R1b: the server is stopped (SIGTERM; stdin EOF on Windows) while a one-worker render runs: nothing is left at the output path, no part file, no render temp
  const big = join(m, "big.mp4"), killed = join(tmp, "killed-out"), ko = join(killed, "out.mp4"), P5 = join(tmp, "proj-term");
  ff("-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=30:d=6", "-pix_fmt", "yuv420p", big);
  const srv = mcpProc({ AGENTCUT_UV: fake });
  await srv.init();
  const made5 = await srv.call("create_project", { path: P5, preset: "4k" });
  await srv.call("apply_ops", { revision: made5.revision, ops: [{ op: "add_clip", track: "main", src: big, at: 0, duration: 5.9 }] });
  const job = await srv.call("render", { output: ko, wait_seconds: 0 });
  const sawPart = await until(() => partsIn(killed).length > 0, 30_000);
  const t1 = performance.now();
  stopServer(srv);
  await until(() => srv.exit, 10_000);
  await sleep(700);
  check(`R1b: ${STOP} mid-render: a part file was in progress; afterwards no output, no part file, no render temp`, job.ok && sawPart && !existsSync(ko) && !partsIn(killed).length && !renderTmpLeft(P5).length, { job, sawPart, out: existsSync(killed) ? readdirSync(killed) : null, tmp: renderTmpLeft(P5), exit: srv.exit, after_ms: srv.exit ? Math.round(srv.exit.at - t1) : null });

  // R1b, with a seam: a frame still being drawn when the stop comes may outlast the server's bounded stop (SHUTDOWN_MS, 1.9 s; a 4K frame on a
  // loaded host). A preload holds every frame after the second for 2.5 s: the render must leave on the stop, not after that frame, so its part
  // file and render temp are gone before the server exits. Counted only when the seam fired (its log has a line)
  {
    const seamLog = join(tmp, "r1b-seam.log"), pre = join(tmp, "r1b-seam.ts"), out = join(tmp, "seam-out"), so = join(out, "out.mp4"), P5s = join(tmp, "proj-term-seam");
    writeFileSync(pre, `import { appendFileSync } from "node:fs";
const R = await import(${JSON.stringify(resolve(import.meta.dir, "../src/render.ts"))});
const draw = R.Renderer.prototype.frame;
let n = 0;
R.Renderer.prototype.frame = async function (...a) { const v = await draw.apply(this, a); if (++n > 2) { appendFileSync(${JSON.stringify(seamLog)}, "held " + n + "\\n"); await new Promise((r) => setTimeout(r, 2500)); } return v; };
`);
    const srv2 = mcpProc({ AGENTCUT_UV: fake }, ["--preload", pre]);
    await srv2.init();
    const made = await srv2.call("create_project", { path: P5s, preset: "720p" });
    await srv2.call("apply_ops", { revision: made.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }] });
    const job2 = await srv2.call("render", { output: so, wait_seconds: 0 });
    const held = await until(() => existsSync(seamLog) && partsIn(out).length > 0, 30_000);
    const t0 = performance.now();
    stopServer(srv2);
    await until(() => srv2.exit, 10_000);
    await sleep(300);
    const seen = { job: job2.ok, held, exit: srv2.exit, after_ms: srv2.exit ? Math.round(srv2.exit.at - t0) : null, out: existsSync(out) ? readdirSync(out) : null, tmp: renderTmpLeft(P5s) };
    check(`R1b: ${STOP} while a frame is still being drawn (seam: held 2.5 s, longer than the server's stop): no output, no part file, no render temp`,
      job2.ok && held && srv2.exit?.code === STOP_CODE && !existsSync(so) && !partsIn(out).length && !renderTmpLeft(P5s).length, seen);
  }

  // R1b, with seams: the server's stop is bounded (SHUTDOWN_MS, 1.9 s), and when it ends no part file and no render temp may be left, even if the
  // render's own cleanup has not run by then. A stand-in ffmpeg's frame encoder stays up after its real ffmpeg is done until it is stopped (the render
  // cannot end before the stop); "deaf", it ignores SIGTERM and stdin EOF and ends only by SIGKILL (1.5 s after the stop, as an encoder still
  // flushing). A preload holds the event loop from `at` ms after the stop for `ms` ms, as a frame still drawing does. A row counts only when its seams
  // ran: one that did not is its own ✗, never a pass
  const r1bBin = join(tmp, "r1b-bin");
  fakeBin(r1bBin, "ffmpeg", `const fs = await import("node:fs");
const args = process.argv.slice(2), encoder = args.includes("rawvideo") && args.includes("pipe:0");
if (encoder && process.env.R1B_ENC === "deaf") {
  // the handler before the part file: the test stops the server once it sees the part, so a stop in between would end this stand-in at once
  process.on("SIGTERM", () => fs.appendFileSync(process.env.R1B_ENC_LOG, "ignored SIGTERM\\n"));
  fs.writeFileSync(args.at(-1), "");
  process.stdin.resume();
  setInterval(() => {}, 60_000);
} else {
  const c = (await import("node:child_process")).spawn(${JSON.stringify(realBin("ffmpeg"))}, args, { stdio: "inherit" });
  let stopped = false;
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { stopped = true; if (c.exitCode !== null || c.signalCode !== null) process.exit(1); c.kill(s); });
  c.on("exit", (code) => { if (!encoder || stopped) process.exit(code ?? 1); setTimeout(() => process.exit(code ?? 1), 60_000); });
}`);
  let r1bN = 0;
  const r1bStall = async (name: string, enc: "deaf" | "real", at: number, ms: number) => {
    const k = ++r1bN, seamLog = join(tmp, `r1b-stall-${k}.log`), encLog = join(tmp, `r1b-enc-${k}.log`), pre = join(tmp, `r1b-stall-${k}.ts`);
    const out = join(tmp, `stall-out-${k}`), so = join(out, "out.mp4"), P = join(tmp, `proj-term-stall-${k}`);
    writeFileSync(pre, `import { appendFileSync } from "node:fs";
let once = false;
const stall = () => { if (once) return; once = true; setTimeout(() => { appendFileSync(${JSON.stringify(seamLog)}, "stalled\\n"); Bun.sleepSync(${ms}); }, ${at}); };
process.on("SIGTERM", stall);
process.stdin.on("end", stall);
`);
    const s = mcpProc({ AGENTCUT_UV: fake, PATH: `${r1bBin}${delimiter}${process.env.PATH}`, R1B_ENC: enc, R1B_ENC_LOG: encLog }, ["--preload", pre]);
    await s.init();
    const made = await s.call("create_project", { path: P, preset: "720p" });
    await s.call("apply_ops", { revision: made.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }] });
    const j = await s.call("render", { output: so, wait_seconds: 0 });
    const sawPart = await until(() => partsIn(out).length > 0, 30_000);
    const t0 = performance.now();
    stopServer(s);
    await until(() => s.exit, 10_000);
    await sleep(300);
    // the deaf encoder's own log shows it was stopped and stayed
    const fired = existsSync(seamLog) && (enc !== "deaf" || existsSync(encLog));
    const seen = { job: j.ok, sawPart, fired, exit: s.exit, after_ms: s.exit ? Math.round(s.exit.at - t0) : null, out: existsSync(out) ? readdirSync(out) : null, tmp: renderTmpLeft(P) };
    check(`R1b: ${STOP} ${name}: its seams ran`, fired, seen);
    check(`R1b: ${STOP} ${name}: no output, no part file, no render temp`,
      j.ok && sawPart && fired && s.exit?.code === STOP_CODE && !existsSync(so) && !partsIn(out).length && !renderTmpLeft(P).length, seen);
  };
  // (a) POSIX only: Windows has no SIGTERM for an encoder to ignore (the stop's kill there is TerminateProcess, which ends it at once)
  if (!win) await r1bStall("with an encoder that ignores its stop and the event loop held from 1.4 s to 2 s (seams)", "deaf", 1400, 600);
  // (b) every OS. On Windows the render's own cleanup runs before the exit even so (its encoder is dead at once), so main is green there
  await r1bStall("with the event loop held for 2 s from the stop (seam)", "real", 0, 2000);

  // R1b, other renders with temps of their own, (a)'s seams: the subtitle mux after the output was committed (its sidecar and mux part beside the
  // output), and an audio-only render (its part and render temp). The stand-in ffmpeg holds that phase (its mark file shows it started), ignores
  // SIGTERM and ends only by the SIGKILL after its grace; the event loop is held from 1.4 s to 2 s. With an ffmpeg that ends on the stop the render's
  // own cleanup runs in time (shown: both rows green on main with (b)'s seam alone). POSIX only, as (a): Windows has no SIGTERM to ignore
  const r1bPhaseBin = join(tmp, "r1b-phase-bin"), muxMark = join(tmp, "r1b-mux.mark"), audMark = join(tmp, "r1b-aud.mark");
  fakeBin(r1bPhaseBin, "ffmpeg", `${ARGS}const line = args.join(" ");
const mark = line.includes("mov_text") ? ${JSON.stringify(muxMark)} : /\\.part-[^/\\\\]*\\.wav$/.test(args.at(-1)) ? ${JSON.stringify(audMark)} : null; // the audio-only encode, writing its part
if (mark) {
  // the handler before the mark: the test stops the server once it sees the mark, so a stop in between would end this stand-in at once
  process.on("SIGTERM", () => fs.appendFileSync(mark, "ignored SIGTERM\\n"));
  fs.writeFileSync(args.at(-1), "");
  fs.writeFileSync(mark, "");
  setInterval(() => {}, 60_000);
} else {
${passThrough(realBin("ffmpeg"))}
}`);
  const r1bPhase = async (name: string, mark: string, output: string, ops: object[], args: Record<string, unknown>, left: (d: string) => string[]) => {
    const k = ++r1bN, seamLog = join(tmp, `r1b-stall-${k}.log`), pre = join(tmp, `r1b-stall-${k}.ts`);
    const out = join(tmp, `phase-out-${k}`), so = join(out, output), P = join(tmp, `proj-term-phase-${k}`);
    writeFileSync(pre, `import { appendFileSync } from "node:fs";
let once = false;
const stall = () => { if (once) return; once = true; setTimeout(() => { appendFileSync(${JSON.stringify(seamLog)}, "stalled\\n"); Bun.sleepSync(600); }, 1400); };
process.on("SIGTERM", stall);
process.stdin.on("end", stall);
`);
    rmSync(mark, { force: true });
    const s = mcpProc({ AGENTCUT_UV: fake, PATH: `${r1bPhaseBin}${delimiter}${process.env.PATH}` }, ["--preload", pre]);
    await s.init();
    const made = await s.call("create_project", { path: P, preset: "720p" });
    await s.call("apply_ops", { revision: made.revision, ops });
    const j = await s.call("render", { output: so, sheet: false, wait_seconds: 0, ...args });
    const held = await until(() => existsSync(mark), 60_000);
    const t0 = performance.now();
    stopServer(s);
    await until(() => s.exit, 10_000);
    await sleep(300);
    const fired = held && existsSync(seamLog) && readFileSync(mark, "utf8").includes("ignored SIGTERM");
    const seen = { job: j.ok, held, fired, exit: s.exit, after_ms: s.exit ? Math.round(s.exit.at - t0) : null, out: existsSync(out) ? readdirSync(out) : null, tmp: renderTmpLeft(P) };
    check(`R1b: ${STOP} ${name}, with ffmpeg ignoring its stop and the event loop held from 1.4 s to 2 s (seams): its seams ran`, fired, seen);
    check(`R1b: ${STOP} ${name}, with ffmpeg ignoring its stop and the event loop held from 1.4 s to 2 s (seams): no part file, no sidecar, no render temp`,
      j.ok && fired && s.exit?.code === STOP_CODE && !left(out).length && !partsIn(out).length && !renderTmpLeft(P).length, seen);
  };
  const tone2 = join(m, "r1b-tone.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2", "-shortest", "-pix_fmt", "yuv420p", tone2);
  // the output is committed before the mux: it stays, and only it
  if (!win) await r1bPhase("during the subtitle mux", muxMark, "out.mp4",
    [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }, { op: "add_captions", words: [{ text: "one", start: 0, end: 0.5 }, { text: "two", start: 0.5, end: 1 }] }],
    { subtitles: true, end: 1 }, (d) => (existsSync(d) ? readdirSync(d).filter((f) => f !== "out.mp4") : []));
  if (!win) await r1bPhase("during an audio-only render", audMark, "out.wav", [{ op: "add_clip", track: "main", src: tone2, at: 0, duration: 2 }], {},
    (d) => (existsSync(d) ? readdirSync(d) : []));

  // R1b, Windows: a file a just-killed child wrote can stay held for a moment, and a delete is refused while it is (EBUSY, EPERM). Another process
  // (PowerShell, opened as tests/export.ts's holder, without its lock) holds the part file open without delete sharing from before the stop; the render's own cleanup gives up on it after its retries (its
  // notice on stderr is the sign the seam ran). (c) the hold ends as soon as that notice is out, inside the stop's budget: the part must still be gone
  // when the server has exited. (d) the hold outlasts the budget: the server exits all the same, names the part in a notice, and the next render of
  // that output removes it (its pid is dead).
  if (win) {
    const r1bHeld = async (k: "c" | "d") => {
      const out = join(tmp, `held-out-${k}`), so = join(out, "out.mp4"), P = join(tmp, `proj-term-held-${k}`);
      const s = mcpProc({ AGENTCUT_UV: fake, PATH: `${r1bBin}${delimiter}${process.env.PATH}`, R1B_ENC: "real", R1B_ENC_LOG: join(tmp, `r1b-enc-held-${k}.log`) });
      await s.init();
      const made = await s.call("create_project", { path: P, preset: "720p" });
      await s.call("apply_ops", { revision: made.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }] });
      const j = await s.call("render", { output: so, wait_seconds: 0 });
      const sawPart = await until(() => partsIn(out).length > 0, 30_000);
      const name = partsIn(out)[0] ?? "", part = join(out, name);
      const h = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$h = [IO.File]::Open($env:AC_HOLD, 'Open', 'Read', 'ReadWrite'); 'ready'; [void][Console]::In.ReadLine()"],
        { env: { ...process.env, AC_HOLD: part }, stdio: ["pipe", "pipe", "inherit"] });
      const hExit = new Promise<void>((r) => h.on("exit", () => r()));
      const held = await new Promise<string>((r) => { let o = ""; h.stdout!.on("data", (d) => { o += d; if (o.includes("ready")) r("ready"); }); h.on("error", (e) => r(String(e))); h.on("exit", (c) => r(`exit ${c}`)); });
      const t0 = performance.now();
      stopServer(s);
      const noticed = await until(() => s.stderr.includes("could not remove the temp") && s.stderr.includes(name), 10_000);
      const noticed_ms = Math.round(performance.now() - t0), fired = !!name && held === "ready" && noticed;
      if (k === "c") {
        h.stdin!.end(); // the hold ends: the server's stop still has time left
        await hExit;
        await until(() => s.exit, 10_000);
        await sleep(300);
        const seen = { job: j.ok, sawPart, held, noticed, noticed_ms, exit: s.exit, after_ms: s.exit ? Math.round(s.exit.at - t0) : null, out: existsSync(out) ? readdirSync(out) : null, tmp: renderTmpLeft(P) };
        check("R1b: stdin EOF with the part file held by another process until the render's cleanup gave up (seam): its seam ran", fired, seen);
        check("R1b: stdin EOF with the part file held by another process until the render's cleanup gave up (seam): no output, no part file, no render temp",
          j.ok && fired && s.exit?.code === STOP_CODE && !existsSync(so) && !partsIn(out).length && !renderTmpLeft(P).length, seen);
      } else {
        const exited = await until(() => s.exit, 10_000), stillHeld = h.exitCode === null, partLeft = existsSync(part); // the server ends while the part is held
        h.stdin!.end();
        await hExit;
        const s2 = mcpProc({ AGENTCUT_UV: fake });
        await s2.init();
        const again = await s2.call("render", { project: P, output: so, wait_seconds: 120 });
        stopServer(s2);
        await until(() => s2.exit, 10_000);
        const seen = { job: j.ok, sawPart, held, noticed, noticed_ms, exit: s.exit, after_ms: s.exit ? Math.round(s.exit.at - t0) : null, stillHeld, partLeft, again: again.status ?? again, out: readdirSync(out) };
        check("R1b: stdin EOF with the part file held by another process past the server's stop (seam): its seam ran", fired, seen);
        check("R1b: stdin EOF with the part file held past the server's stop (seam): the server exits while it is held, names it, and the next render removes it",
          j.ok && fired && exited && s.exit?.code === STOP_CODE && stillHeld && partLeft && again.status === "done" && existsSync(so) && !existsSync(part) && !partsIn(out).length, seen);
      }
    };
    await r1bHeld("c");
    await r1bHeld("d");
  }
}

// ---------------------------------------------------------------- undo / redo history
console.log("history: damaged project.json, failed saves, clock steps");
{
  const { chmodSync, writeFileSync: wf } = await import("node:fs");
  const code = async (f: () => unknown) => { try { await f(); return "ok"; } catch (e: any) { return e.code ?? e.message; } };
  const mk = async (name: string, labels = ["e1", "e2"]) => {
    const d = join(tmp, name);
    api.create(d, { preset: "reels" });
    for (const [i, label] of labels.entries()) await applyLatest(d, [{ op: "add_marker", t: i + 1, label }], { label });
    return d;
  };
  const markers = (d: string) => JSON.parse(readFileSync(join(d, "project.json"), "utf8")).markers?.length ?? 0;
  // A-08: undo recovers from a damaged project.json
  const damages = [["not JSON", () => "{ not json"], ["no revision", () => { const t = JSON.parse(readFileSync(join(tmp, "hist-a/project.json"), "utf8")); delete t.revision; return JSON.stringify(t); }],
    ["a revision that is not a whole number", () => { const t = JSON.parse(readFileSync(join(tmp, "hist-a/project.json"), "utf8")); t.revision = "x"; return JSON.stringify(t); }]] as const;
  for (const [what, damage] of damages) {
    const d = await mk("hist-a");
    wf(join(d, "project.json"), damage());
    const damaged: any = await api.info(d).catch((x: any) => x);
    check(`the error for a project.json that is ${what} says that undo needs no revision there`, /undo needs no revision/.test(damaged.hint ?? ""), { code: damaged.code, hint: damaged.hint });
    const viaApply: any = await api.apply(d, [{ op: "add_marker", t: 9 }], { revision: 2 }).catch((x: any) => x);
    check(`info and apply both fail on a project.json that is ${what}, with the same code (${what === "not JSON" ? "bad_json" : "bad_revision"})`, damaged.code === (what === "not JSON" ? "bad_json" : "bad_revision") && viaApply.code === damaged.code, { info: damaged.code, apply: viaApply.code });
    let r: any; try { r = await api.undo(d, 1, undefined); } catch (e: any) { r = { error: e.code ?? e.message }; }
    check(`undo restores the last good version over a project.json that is ${what}`, r.undone?.[0]?.label === "e2" && markers(d) === 1 && Number.isInteger((await api.info(d)).revision), r);
    rmSync(d, { recursive: true, force: true });
  }
  // the way out of a damaged project.json is undo alone: redo fails there like every other command, with the file's own error and its hint, and moves nothing
  for (const [what, damage] of damages) {
    const d = await mk("hist-a");
    await undoLatest(d); // e2 is on the redo stack: a redo that wrongly ran would have something to restore
    wf(join(d, "project.json"), damage());
    const hd = join(d, ".agentcut", "history"), state = () => JSON.stringify([readFileSync(join(d, "project.json"), "utf8"), (readdirSync(hd, { recursive: true }) as string[]).sort().map((f) => [f, statSync(join(hd, f)).isFile() ? readFileSync(join(hd, f), "utf8") : null])]);
    const before = state(), want = what === "not JSON" ? "bad_json" : "bad_revision";
    const none: any = await Promise.resolve().then(() => api.redo(d, 1, undefined)).catch((x: any) => x), given: any = await Promise.resolve().then(() => api.redo(d, 1, 3)).catch((x: any) => x);
    check(`redo on a project.json that is ${what} is ${want} with or without a revision, its hint points to undo, and project.json and both stacks are unchanged`,
      none.code === want && given.code === want && /undo restores/.test(none.hint ?? "") && state() === before, { none: none.code ?? none, given: given.code ?? given, hint: none.hint });
    rmSync(d, { recursive: true, force: true });
  }
  // the revision is waived only while project.json cannot be read: on a readable one a missing revision is refused and nothing moves
  {
    const d = await mk("hist-rev"), h0 = JSON.stringify(api.history(d)), pj = readFileSync(join(d, "project.json"), "utf8");
    check("undo with no revision on a readable project.json is missing_revision and changes nothing", (await code(() => api.undo(d, 1, undefined))) === "missing_revision" && JSON.stringify(api.history(d)) === h0 && readFileSync(join(d, "project.json"), "utf8") === pj);
  }
  // A-35: a failed save keeps redo and adds no undo entry; a failed undo keeps its snapshot; a damaged snapshot is a named error
  {
    const d = await mk("hist-b", ["e1", "e2", "e3"]);
    await undoLatest(d);
    const h0 = JSON.stringify(api.history(d)), pj = readFileSync(join(d, "project.json"), "utf8");
    // no save can replace project.json: on POSIX its folder takes no new file; Windows has no folder write bit, but it does not rename a file over a read-only one
    const lock = (on: boolean) => (process.platform === "win32" ? chmodSync(join(d, "project.json"), on ? 0o444 : 0o644) : chmodSync(d, on ? 0o500 : 0o700));
    lock(true);
    const s = await code(() => applyLatest(d, [{ op: "add_marker", t: 9, label: "x" }]));
    const u = await code(() => undoLatest(d));
    lock(false);
    check("a save that fails keeps the redo stack and adds no undo entry", s !== "ok" && JSON.stringify(api.history(d)) === h0, { s, h: api.history(d) });
    check("an undo that fails keeps its snapshot and project.json", u !== "ok" && JSON.stringify(api.history(d)) === h0 && readFileSync(join(d, "project.json"), "utf8") === pj, { u, h: api.history(d) });
    const top = join(d, ".agentcut", "history", "undo"), file = readdirSync(top).sort().pop()!;
    wf(join(top, file), "{ not json");
    check("a snapshot that is not JSON: undo and history say bad_json", (await code(() => undoLatest(d))) === "bad_json" &&(await code(() => api.history(d))) === "bad_json");
  }
  // A-34: the wall clock steps backwards on every read; undo still restores the latest edit
  {
    const d = join(tmp, "hist-c"), script = join(tmp, "clock-child.ts"), srcApi = resolve(import.meta.dir, "../src/api.ts");
    wf(script, `let t = 2e12; Date.now = () => (t -= 1000);
const api = await import(${JSON.stringify(srcApi)});
api.create(${JSON.stringify(d)}, { preset: "reels" });
for (const [i, label] of ["e1", "e2", "e3"].entries()) await api.apply(${JSON.stringify(d)}, [{ op: "add_marker", t: 1, label }], { label, author: "test", revision: i });
const hist = api.history(${JSON.stringify(d)}), undone = (await api.undo(${JSON.stringify(d)}, 1, 3, "test")).undone;
process.stdout.write(JSON.stringify({ hist, undone }));
`);
    const r = spawnSync(process.execPath, ["--no-install", "--no-env-file", script], { encoding: "utf8" });
    let out: any = {};
    try { out = JSON.parse(r.stdout); } catch { /* reported below */ }
    check("clock steps backwards: history stays in edit order and undo restores the latest edit", JSON.stringify(out.hist?.undo?.map((e: any) => e.label)) === '["e1","e2","e3"]' && out.undone?.[0]?.label === "e3", { out, err: r.stderr.slice(-300) });
  }
}

// the server stops (stdin EOF, SIGTERM) while a job runs: every job is aborted, children and temp files are gone, and it exits inside the SDK client's 2 s window
console.log("shutdown while a job runs");
const slowUv = fakePath(join(tmp, "slow-uv")), uvLog = join(tmp, "slow-uv.log");
// behaves like vision-py.ts matte(): decoder ffmpeg -> this process -> encoder ffmpeg -> job.out, ~25 s, no progress lines.
// FAKE_UV_MODE: silent = exits on SIGTERM or stdin EOF; stubborn = ignores SIGTERM, exits on stdin EOF; deaf = ignores both (needs SIGKILL);
// follow = ignores both, but ends with its result (exit 0) when its encoder ends, as the stop's SIGTERM to its process group makes it on POSIX
// FAKE_UV_SPLIT: like uv itself, this process only starts the helper (itself again) with its own stdio and waits for it. Measured with the real uv on
// Windows (diag PR #80, run 46489607063): uv dies with the server's job object, python is in no job of uv's, and the server's death reaches python
// as its stdin's end through uv. So the helper is started outside uv's job (detached there) and, on stdin EOF, kills its ffmpeg and leaves, as
// vision-py.ts does. Its ffmpeg are plain children: detached, Chocolatey's ffmpeg shim gave the real ffmpeg a console of its own and no output.
// Unlike python's, they are in the helper's own job object; the case covered (a helper that leaves on its stdin's end) does not depend on that.
writeFake(slowUv, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
const outside = { detached: process.platform === "win32" };
if (process.env.FAKE_UV_SPLIT && !process.env.FAKE_UV_HELPER) {
  const h = spawn(process.execPath, process.argv.slice(2), { stdio: "inherit", env: { ...process.env, FAKE_UV_HELPER: "1" }, ...outside });
  h.on("exit", (code) => process.exit(code ?? 1));
} else {
const mode = process.env.FAKE_UV_MODE, job = JSON.parse(process.argv.at(-1));
let stopped = false;
const stop = () => { if (!stopped) appendFileSync(process.env.FAKE_UV_LOG + ".term", "term\\n"); stopped = true; }; // the server sent it: its stop has begun
if (mode === "stubborn" || mode === "deaf" || mode === "follow") process.on("SIGTERM", stop);
if (mode !== "deaf" && mode !== "follow") { process.stdin.on("end", () => { if (process.env.FAKE_UV_HELPER) { dec.kill("SIGKILL"); enc.kill("SIGKILL"); } process.exit(143); }); process.stdin.resume(); }
const dec = spawn("ffmpeg", ["-v", "error", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=s=" + job.w + "x" + job.h + ":r=30:d=25", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { stdio: ["ignore", "pipe", "ignore"] });
const enc = spawn("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", job.w + "x" + job.h, "-framerate", "30", "-i", "-", "-c:v", "prores_ks", "-profile:v", "4", "-pix_fmt", "yuva444p10le", "-f", "mov", job.out], { stdio: ["pipe", "ignore", "ignore"] });
appendFileSync(process.env.FAKE_UV_LOG, process.pid + " " + dec.pid + " " + enc.pid + "\\n");
enc.stdin.on("error", () => {});
dec.stdout.pipe(enc.stdin);
// deaf: once stopped, its ffmpeg ending (the stop reaches its whole process group on POSIX) does not end it either; it waits for the SIGKILL.
// The group's SIGTERM ends the encoder and reaches this process at once, and either event may run first: an encoder ended by it is the stop (killed by
// the signal, or ffmpeg's own exit 255 once it traps it, from about 25 ms after its start; its errors exit with other codes)
enc.on("exit", (code, sig) => { if (mode === "deaf" && (sig || code === 255)) stop(); if (mode === "deaf" && stopped) return void setInterval(() => {}, 60_000); process.stdout.write(JSON.stringify({ out: job.out, frames: 750 })); process.exit(0); });
}
`);
const m12 = join(m, "long.mp4");
// the render cannot finish before the stop: a stand-in ffmpeg hands every call to the real one, but the frame encoder (raw frames on pipe:0) stays
// up after its real ffmpeg is done until it is stopped. Without it a render could end before the test saw it working (on Windows each tree() is a
// PowerShell query of about a second): 8 R6/R7 render rows in 72 runs of diag #138 round 13 found the render done and out.mp4 written at the stop
const holdBin = join(tmp, "hold-bin");
fakeBin(holdBin, "ffmpeg", `const args = process.argv.slice(2), encoder = args.includes("rawvideo") && args.includes("pipe:0");
const c = (await import("node:child_process")).spawn(${JSON.stringify(realBin("ffmpeg"))}, args, { stdio: "inherit" });
let stopped = false;
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { stopped = true; if (c.exitCode !== null || c.signalCode !== null) process.exit(1); c.kill(s); });
c.on("exit", (code) => { if (!encoder || stopped) process.exit(code ?? 1); setTimeout(() => process.exit(code ?? 1), 60_000); });`);
const holdPath = `${holdBin}${delimiter}${process.env.PATH}`;
ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=12", "-pix_fmt", "yuv420p", m12);
// the MCP render picks its worker count from the CPUs (defaultWorkers): a server shown 4 renders the 12 s clip with 2 workers on any host, one shown
// 2 with one (the macOS CI runner has 3 CPUs, which picks 1). A preload sets it on the module object, which the named import in src/encode.ts reads.
const cpusPreload = (n: number) => { const f = join(tmp, `cpus-${n}.ts`); writeFileSync(f, `import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("node:os").availableParallelism = () => ${n};\n`); return f; };
const preloads = { 1: cpusPreload(2), 2: cpusPreload(4) };
let caseNo = 0;
/** start `kind` (prepare: a slow matte; render: a render with `workers` workers), wait until it is visibly working, stop the server by `how`, report what is left */
async function stopDuring(kind: "prepare" | "render", how: "term" | "eof" | "kill", mode = "silent", workers: 1 | 2 = 2, env: Record<string, string> = {}) {
  const proj = join(tmp, `proj-stop-${++caseNo}`), outDir = join(tmp, `stop-out-${caseNo}`), out = join(outDir, "out.mp4"), cacheD = join(proj, ".agentcut", "cache");
  rmSync(uvLog, { force: true });
  const srv = mcpProc({ AGENTCUT_UV: slowUv, FAKE_UV_MODE: mode, FAKE_UV_LOG: uvLog, ...(kind === "render" ? { PATH: holdPath } : {}), ...env }, kind === "render" ? ["--preload", preloads[workers]] : []);
  await srv.init();
  const madeStop = await srv.call("create_project", { path: proj, preset: "720p" });
  await srv.call("apply_ops", { revision: madeStop.revision, ops: kind === "prepare"
    ? [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), duration: 2 }, { op: "remove_background", id: "vid1" }]
    : [{ op: "add_clip", track: "main", src: m12, duration: 12 }] });
  const job = await srv.call(kind, kind === "prepare" ? { wait_seconds: 0 } : { output: out, wait_seconds: 0 });
  const segs = () => renderTmpLeft(proj).some((d) => existsSync(join(proj, ".agentcut", "tmp", d)) && readdirSync(join(proj, ".agentcut", "tmp", d)).some((f) => f.startsWith("seg")));
  const working = kind === "prepare"
    ? await until(() => existsSync(uvLog) && partsIn(cacheD).length, 30_000)
    : workers === 2 ? await until(() => segs() && tree(srv.pid).length >= 3, 60_000)
    // one worker: the server encodes into the part file itself, with no segment files (a two-worker join also writes the part file, after its segments)
    : await until(() => partsIn(outDir).length > 0 && tree(srv.pid).length >= 1 && !segs(), 60_000);
  const logged = existsSync(uvLog) ? readFileSync(uvLog, "utf8").split(/\s+/).filter(Boolean).map(Number) : [];
  const procs = [...new Set([...tree(srv.pid), ...logged])];
  const t0 = performance.now();
  if (how === "term") stopServer(srv); else if (how === "kill") process.kill(srv.pid, "SIGKILL"); else srv.child.stdin.end();
  const exited = await until(() => srv.exit, 10_000);
  const exitMs = srv.exit ? srv.exit.at - t0 : Infinity;
  const gone = await until(() => procs.every((p) => !isAlive(p)), Math.max(0, 3000 - (performance.now() - t0)));
  const left = procs.filter(isAlive);
  for (const p of left) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } // a failing test must not leave processes behind
  return { job, working, procs, exited, exitMs, code: srv.exit?.code, signal: srv.exit?.signal, gone, left, parts: partsIn(cacheD), tmpLeft: renderTmpLeft(proj), outLeft: existsSync(outDir) ? readdirSync(outDir) : [],
    osTmpLeft: readdirSync(osTmp).filter((f) => f.startsWith("agentcut")), mattes: existsSync(cacheD) ? readdirSync(cacheD).filter((f) => /^matte-.*\.mov$/.test(f)) : [] };
}
const clean = (r: Awaited<ReturnType<typeof stopDuring>>) => !r.parts.length && !r.tmpLeft.length && !r.outLeft.length && !r.osTmpLeft.length;
const sec = (r: { exitMs: number }) => `${(r.exitMs / 1000).toFixed(2)}s`;
// R2 (a signal stop) exists only where STOP is a signal: on Windows STOP is stdin EOF, so its rows would be the R6 rows below exactly
for (const [kind, how, workers, name] of [
  ...(win ? [] : [["prepare", "term", 2, `R2: ${STOP} during a slow prepare`], ["render", "term", 2, `R2: ${STOP} during a multi-worker render`]] as const),
  ["prepare", "eof", 2, "R6: stdin EOF during a slow prepare"],
  ["render", "eof", 2, "R6: stdin EOF during a multi-worker render"],
  ["render", "eof", 1, "R6: stdin EOF during a single-worker render"],
] as const) {
  const r = await stopDuring(kind, how, "silent", workers);
  const want = how === "term" ? STOP_CODE : 0;
  check(`${name}: exits with code ${want} in ${sec(r)}, children dead, no part file, no render temp, no output`,
    r.working && r.exited && r.exitMs < 3000 && r.code === want && r.gone && clean(r), r);
}
// killed outright (SIGKILL; TerminateProcess on Windows): the server runs no code. On POSIX its reaper stops what it started: the helper's tree (uv's
// process group) and the render workers, whose own reapers stop their ffmpeg; on Windows the job object of each process does (proc.ts). What a stop
// cleans (part files, temp dirs) is left to the next sweep.
for (const [kind, mode] of [["prepare", "deaf"], ["render", "silent"]] as const) {
  const r = await stopDuring(kind, "kill", mode);
  check(`R7: SIGKILL during a ${kind}${kind === "prepare" ? ` (helper '${mode}')` : ""}: every process it started (${r.procs.length}) is dead within 3 s`, r.working && r.procs.length >= 3 && r.exited && r.gone, r);
}
{ // a helper that is not the server's own child, as python under uv: on Windows it and its ffmpeg are in no job object of the server's, and leave on
  // their stdin's end (on POSIX the reaper kills uv's group, which holds them). A helper that ignores its stdin's end outlives a server killed outright
  // on Windows, as python does under the real uv (measured, run 46489607063): listed with CoS among the rows that cannot run on Windows
  const r = await stopDuring("prepare", "kill", "silent", 2, { FAKE_UV_SPLIT: "1" });
  check(`R7: SIGKILL during a prepare whose helper runs under uv: uv, the helper and its ffmpeg (${r.procs.length} processes) are dead within 3 s`, r.working && r.procs.length >= 4 && r.exited && r.gone, r);
}
{ // a child asked to lead its own process group, or even to be detached, still ends when its process is killed outright: on POSIX the reaper kills
  // its group; on Windows spawnChild never detaches, as a detached child is in no job object and would outlive it
  const script = join(tmp, "group-child.ts");
  writeFileSync(script, `import { spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", group: true, detached: true });
console.log(c.pid);
setTimeout(() => {}, 60000);
`);
  const p = spawn(process.execPath, ["--no-install", script], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const started = await until(() => Number(out.trim()) > 0, 30_000), child = Number(out.trim());
  p.kill("SIGKILL");
  const gone = started && (await until(() => !isAlive(child), 3000));
  if (child > 0 && isAlive(child)) try { process.kill(child, "SIGKILL"); } catch { /* gone */ }
  check("a child started with group and detached set ends within 3 s when its process is killed outright", started && gone, { child, out });
}
{ // child handling follows the OS the process runs on, read once at load: a platform presented to the code under test (the tts engine rows present
  // another) does not start a reaper on Windows, nor skip it elsewhere
  const script = join(tmp, "presented-platform.ts");
  writeFileSync(script, `import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
Object.defineProperty(process, "platform", { value: process.platform === "win32" ? "linux" : "win32" });
const c = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
await new Promise((r) => c.once("exit", r));
console.log(JSON.stringify({ reaper: reaperPid() ?? null }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("with another platform presented, a child still gets the real OS's handling: a reaper on POSIX, none on Windows",
    r.status === 0 && j !== null && (process.platform === "win32" ? j.reaper === null : j.reaper > 0), { status: r.status, out: r.stdout.slice(0, 200), err: r.stderr.slice(-300) });
}
// follow: POSIX only, where the stop reaches the helper's process group (Windows has none: there it would be the deaf row)
for (const mode of ["silent", "stubborn", "deaf", ...(win ? [] : ["follow"])]) {
  const r = await stopDuring("prepare", "term", mode);
  check(`R3: ${STOP}, helper '${mode}' (${{ silent: "dies on SIGTERM", stubborn: "ignores SIGTERM, leaves on stdin EOF", deaf: "ignores both: SIGKILL", follow: "ignores both, leaves with a result (exit 0) once the stop has ended its ffmpeg" }[mode]}): the helper and its ffmpeg children (${r.procs.length} processes) are dead, server exited in ${sec(r)}, no matte cached`,
    r.working && r.procs.length >= 3 && r.exited && r.exitMs < 3000 && r.code === STOP_CODE && r.gone && clean(r) && !r.mattes.length, r);
}

// DL-02 / DL-07: a tool call the server has accepted around the stop always gets its reply before the server exits (exit code unchanged).
// A second `prepare` sent around the stop is always answered `aborted` before the exit. Whether it starts a helper depends on what it computes:
// on the running job's project the row counts one helper whether the late job joins the running computation or starts its own helper that
// dies before it logs, so that row does not pin the join; on another project the late job needs its own, so the server's refusal to start
// work once it is stopping is what keeps the count at one. The row after the stop is sent only once the helper has been told to stop (the
// `.term` line), which the server writes after it began its stop: a signal and a stdin line a few ms apart have no order. A request sent
// 2 ms before the signal may be read before it (then it starts a helper the stop aborts: 1 or 2, by whether that helper logged before it was signalled) or after (1).
// The two rows sent "once the helper has been told to stop" run on POSIX only (CONSTRAINTS.md, exception E1): they need the window between the
// helper's stop and the server's exit, which SIGTERM-then-SIGKILL gives; on Windows the first kill is TerminateProcess, so there is no such window.
if (win) console.log("SKIPPED: 2 rows, POSIX only (CONSTRAINTS.md E1: Windows' TerminateProcess leaves no shutdown window): DL-02/DL-07 a prepare on another project, sent once the helper has been told to stop | DL-02 a cancel_job sent once the helper has been told to stop");
for (const [shift, own, name] of [
  [-30, false, `a second prepare on the running job's project, sent 30 ms before ${STOP}, is answered \`aborted\` before the server exits (${STOP_CODE})`],
  [-2, true, `a prepare on another project, sent 2 ms before ${STOP}, is answered \`aborted\` before the server exits (${STOP_CODE}), at most 2 helpers`],
  [null, true, "a prepare on another project, sent once the helper has been told to stop, is answered `aborted` before the server exits (143) and starts no helper"],
] as const) {
  if (win && shift === null) continue; // POSIX only: E1 above
  const tag = shift ?? "stopped", proj = join(tmp, `proj-late${tag}`), proj2 = join(tmp, `proj-late${tag}-b`);
  rmSync(uvLog, { force: true });
  rmSync(`${uvLog}.term`, { force: true }); // the stubborn and deaf rows above leave it behind
  const srv = mcpProc({ AGENTCUT_UV: slowUv, FAKE_UV_MODE: "deaf", FAKE_UV_LOG: uvLog, AGENTCUT_HOME: join(tmp, "home-late") }); // its own feedback log: read after the loop
  await srv.init();
  for (const p of own ? [proj, proj2] : [proj]) { // every call names its project: create_project moves the remembered one
    const madeLate = await srv.call("create_project", { path: p, preset: "720p" });
    await srv.call("apply_ops", { project: p, revision: madeLate.revision, ops: [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), duration: 2 }, { op: "remove_background", id: "vid1" }] });
  }
  const first = await srv.call("prepare", { project: proj, wait_seconds: 0 });
  const working = await until(() => existsSync(uvLog), 30_000);
  const procs = [...new Set([...tree(srv.pid), ...readFileSync(uvLog, "utf8").split(/\s+/).filter(Boolean).map(Number)])];
  const t0 = performance.now();
  let late: any = null, lateMs: number | null = null;
  const send = () => srv.call("prepare", { project: own ? proj2 : proj, wait_seconds: 5 }).then((r) => { late = r; lateMs = Math.round(performance.now() - t0); });
  let sent: Promise<void> = Promise.resolve(), cancelled: any = null, termSeen = false;
  if (shift === null) {
    process.kill(srv.pid, "SIGTERM");
    termSeen = await until(() => existsSync(`${uvLog}.term`), 1000); // the deaf helper is killed 1.5 s after the abort
    if (termSeen) { sent = send(); srv.call("cancel_job", { job_id: first.job_id }).then((r) => { cancelled = r; }); } // inside the shutdown window, on a job the shutdown has aborted
  } else { sent = send(); await sleep(-shift); stopServer(srv); }
  await until(() => srv.exit, 10_000);
  await Promise.race([sent, sleep(200)]); // a reply written before the exit is already in the pipe
  const exitMs = srv.exit ? Math.round(srv.exit.at - t0) : null;
  const logLines = readFileSync(uvLog, "utf8").trim().split("\n"), helpers = logLines.length;
  for (const p of new Set([...procs, ...logLines.join(" ").split(/\s+/).filter(Boolean).map(Number)])) if (isAlive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } // the log again: a helper the server started later outlives it
  check(`DL-02/DL-07: ${name}`,
    working && (shift === null ? termSeen : true) && late?.status === "failed" && late.error?.code === "aborted" && srv.exit?.code === (shift === null ? 143 : STOP_CODE) && (shift === -2 ? helpers <= 2 : helpers === 1), { late, helpers, exitMs, lateMs, termSeen, exit: srv.exit });
  if (shift === null) check("DL-02: a cancel_job sent once the helper has been told to stop leaves the job failed with code aborted, not cancelled", termSeen && cancelled?.status === "failed" && cancelled.ok === false && cancelled.error?.code === "aborted", { termSeen, cancelled });
}
{
  const logged = readFileSync(join(tmp, "home-late", "feedback", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check("jobs stopped by a server shutdown (failed, code aborted) are not logged as job errors", logged.some((e) => e.type === "call") && !logged.some((e) => e.type === "job"), logged.filter((e) => e.type === "job"));
}

// DM-01: a reply bigger than the pipe buffer, read late by a client that is paused when the stop arrives, still arrives whole (the shutdown waits
// for stdout to take it); the exit code stays the stop's. DM-02: a reader that went away does not change the exit code.
{
  const big = join(tmp, "big.png");
  ff("-f", "lavfi", "-i", "nullsrc=s=1200x1000,geq=r='random(1)*255':g='random(2)*255':b='random(3)*255'", "-frames:v", "1", big);
  const bytes = statSync(big).size;
  const srv = mcpProc({});
  await srv.init();
  srv.child.stdout.pause();
  const reply = srv.rpc("tools/call", { name: "view_image", arguments: { path: big } });
  await sleep(500); // the server has written what the pipe takes and is waiting for the rest to drain
  const t0 = performance.now();
  stopServer(srv);
  await sleep(400);
  const aliveBeforeRead = !srv.exit;
  const exited = () => srv.exit; // read after the awaits: the getter is not narrowed by the check above
  srv.child.stdout.resume();
  const msg: any = await Promise.race([reply, sleep(10_000).then(() => null)]);
  await until(() => srv.exit, 10_000);
  const got = msg?.result?.content?.[0]?.data?.length ?? 0;
  check(`DM-01: a ${(bytes / 1e6).toFixed(1)} MB image reply, client paused at ${STOP} and reading 400 ms later, arrives whole; exit ${STOP_CODE}`,
    aliveBeforeRead && got === Math.ceil(bytes / 3) * 4 && exited()?.code === STOP_CODE, { bytes, got, aliveBeforeRead, exit: exited(), exitMs: exited() ? Math.round(exited()!.at - t0) : null });
}
{
  const srv = mcpProc({});
  await srv.init();
  srv.child.stdout.destroy(); // nobody reads the replies any more: the server's next write fails with EPIPE
  srv.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "guide", arguments: {} } }) + "\n");
  await sleep(500);
  const diedEarly = !!srv.exit;
  if (!diedEarly) stopServer(srv);
  await until(() => srv.exit, 10_000);
  check(`DM-02: stdout closed by the reader (EPIPE on a reply), then ${STOP}: the server stays up until the stop and exits ${STOP_CODE}`, !diedEarly && (srv.exit as typeof srv.exit)?.code === STOP_CODE, { diedEarly, exit: srv.exit });
}

// cancel_job and the client's own cancel: a job stops on request, its part file, temp files and reserved output name are gone when cancel_job replies,
// and a render call cancelled while it waits stops its job (once it has returned a job_id the job is detached; a cancelled render_status leaves it alone)
console.log("cancel a render or prepare job");
{
  const bigSrc = join(m, "big.mp4");
  const mk = async (name: string, src = bigSrc, duration = 5.9) => { const P = join(tmp, name); api.create(P, { preset: "4k" }); await applyLatest(P, [{ op: "add_clip", track: "main", src, at: 0, duration }]); return P; };
  rmSync(uvLog, { force: true });
  const srv = mcpProc({ AGENTCUT_UV: slowUv, FAKE_UV_MODE: "silent", FAKE_UV_LOG: uvLog });
  await srv.init();
  const tc = (name: string, args: Record<string, unknown>) => srv.call(name, args).catch((e) => ({ ok: false, error: { code: "call_failed", message: String(e) } })) as Promise<any>;
  const stray = (d: string) => (existsSync(d) ? readdirSync(d) : []);
  const streams = (f: string) => probeValue(f, "stream=codec_type").split(/\r?\n/).filter(Boolean).sort().join();
  // the stream types survive a cut-off payload (the index sits up front): a whole file also decodes to its end without an error
  /** "" when FFmpeg decodes all of `f` without a word on stderr, else its exit status and stderr */
  const decodeErr = (f: string) => { const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-xerror", "-i", f, "-f", "null", "-"], { encoding: "utf8" }); return r.status === 0 && r.stderr === "" ? "" : `exit ${r.status}: ${r.stderr.trim().slice(0, 400)}`; };

  // a default-named render holds a 0-byte file under its final name while it runs
  {
    const P = await mk("cancel-default"), R = join(P, "renders");
    const job = await tc("render", { project: P, wait_seconds: 0 });
    const sawPart = await until(() => partsIn(R).length > 0, 30_000);
    const reserved = stray(R).some((f) => !f.includes(".part-") && statSync(join(R, f)).size === 0);
    const cancelEvents = () => readFileSync(join(tmp, "home", "feedback", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "call" && e.cmd === "cancel_job"), cancels0 = cancelEvents().length; // earlier rows cancel a prepare
    const c = await tc("cancel_job", { job_id: job.job_id });
    check("cancel_job on a running render: status cancelled with code aborted; renders/ is empty and no render temp is left when it replies", sawPart && reserved && c.ok === true && c.status === "cancelled" && c.error?.code === "aborted" && !stray(R).length && !renderTmpLeft(P).length, { sawPart, reserved, c, left: stray(R), tmp: renderTmpLeft(P) });
    const fb = await tc("feedback_summary", {});
    const calls = cancelEvents().slice(cancels0);
    check("a cancel_job of a running render is logged as a call that did not fail, and the feedback summary lists no error for it", c.ok === true && fb.ok === true && calls.length === 1 && calls[0].ok === true && !fb.errors.some((e: any) => e.cmds.includes("cancel_job")), { calls, errors: fb.errors });
    const st = await tc("render_status", { job_id: job.job_id, wait_seconds: 0 });
    const again = await tc("cancel_job", { job_id: job.job_id });
    check("a cancelled job stays listed as cancelled, and cancelling it again changes nothing", st.status === "cancelled" && again.status === "cancelled" && again.error?.code === "aborted", { st, again });
  }
  // the client cancels the render call while it waits: the job stops with it
  {
    const P = await mk("cancel-call"), out = join(tmp, "cancel-call-out", "out.mp4"), D = join(tmp, "cancel-call-out");
    const call = srv.start("tools/call", { name: "render", arguments: { project: P, output: out, wait_seconds: 50 } });
    const sawPart = await until(() => partsIn(D).length > 0, 30_000);
    srv.notify("notifications/cancelled", { requestId: call.id, reason: "test" });
    const stopped = await until(() => !partsIn(D).length && !renderTmpLeft(P).length, 90_000); // a render that went on would finish and leave its output instead
    check("a render call cancelled by the client while it waits stops the render: no output appears, no part file, no render temp", sawPart && stopped && !existsSync(out), { sawPart, stopped, out: stray(D), tmp: renderTmpLeft(P) });
  }
  // a cancelled render_status call does not stop the job it asks about
  {
    const P = await mk("cancel-status"), out = join(tmp, "cancel-status-out", "out.mp4");
    const job = await tc("render", { project: P, output: out, wait_seconds: 0 });
    const wait = srv.start("tools/call", { name: "render_status", arguments: { job_id: job.job_id, wait_seconds: 50 } });
    srv.notify("notifications/cancelled", { requestId: wait.id, reason: "test" });
    const fin = await tc("render_status", { job_id: job.job_id, wait_seconds: 120 });
    check("a cancelled render_status leaves the job running: it ends done with its output", job.status === "running" && fin.status === "done" && existsSync(out), { job, fin });
  }
  // a job that finished first is returned as it is; an unknown id is not_found
  {
    const P = await mk("cancel-done", join(m, "src.mp4"), 2), out = join(tmp, "cancel-done-out", "out.mp4");
    const r = await tc("render", { project: P, output: out, draft: true, wait_seconds: 120 });
    const c = await tc("cancel_job", { job_id: r.job_id });
    const nope = await tc("cancel_job", { job_id: "nope" });
    check("cancel_job of a done job returns done with its result unchanged, and the output stays", r.status === "done" && c.status === "done" && c.ok === true && JSON.stringify(c.result) === JSON.stringify(r.result) && existsSync(out), { r, c });
    check("cancel_job of an unknown id: not_found", nope.ok === false && nope.error?.code === "not_found", nope);
  }
  // prepare: the helper and its ffmpeg children stop, the part file in the cache is gone
  {
    const P = join(tmp, "cancel-prepare"), cacheD = join(P, ".agentcut", "cache");
    api.create(P, { preset: "720p" });
    await applyLatest(P, [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), duration: 2 }, { op: "remove_background", id: "vid1" }]);
    rmSync(uvLog, { force: true });
    const job = await tc("prepare", { project: P, wait_seconds: 0 });
    const working = await until(() => existsSync(uvLog) && partsIn(cacheD).length > 0, 30_000);
    // every process under the server and every one the fake uv logged, but the server's reaper, which stays with the server
    const procs = [...new Set([...tree(srv.pid), ...readFileSync(uvLog, "utf8").split(/\s+/).filter(Boolean).map(Number)])].filter((p) => !isReaper(p));
    const c = await tc("cancel_job", { job_id: job.job_id });
    const gone = await until(() => procs.every((p) => !isAlive(p)), 3000);
    for (const p of procs) if (isAlive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
    check("cancel_job on a running prepare: cancelled with code aborted, the helper and its children are dead, no part file", working && procs.length >= 3 && c.status === "cancelled" && c.error?.code === "aborted" && gone && !partsIn(cacheD).length, { working, procs, c, parts: partsIn(cacheD) });
  }
  process.kill(srv.pid, "SIGTERM");
  await until(() => srv.exit, 10_000);

  // a CLI render stopped by SIGTERM: one JSON object (code aborted), exit 143, and nothing left in renders/ or the render temp
  const cli = (P: string, args: string[], env: Record<string, string> = {}, detached = false) => {
    const child = spawn(SRC_CLI[0], [...SRC_CLI.slice(1), "-p", P, ...args], { env: cliEnv("jobs-test", { TMPDIR: osTmp, ...env }), stdio: ["pipe", "pipe", "inherit"], detached });
    let out = "", exit: { code: number | null; signal: string | null } | null = null;
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code, signal) => { exit = { code, signal }; });
    return { child, pid: child.pid!, get out() { return out; }, get exit() { return exit; } };
  };
  /** Windows: a killed CLI render (TerminateProcess) cleans nothing up. Its output name holds only the 0-byte name the render reserved, next to its part
   *  file (when it had one) and its render temp; the next render to that name removes both (sweepDeadParts, sweepStale) and writes the whole output */
  const sweptAfterKill = async (name: string, ok: boolean, P: string, part: boolean, want: string) => {
    const R = join(P, "renders"), left = stray(R), reserved = left.find((f) => !f.includes(".part-"));
    check(`${name} (Windows: TerminateProcess): the output name holds only the 0-byte reservation${part ? "; its part file" : ""} and render temp remain`,
      ok && !!reserved && statSync(join(R, reserved)).size === 0 && left.every((f) => f === reserved || f.includes(".part-")) && (!part || left.some((f) => f.includes(".part-"))) && renderTmpLeft(P).length === 1, { left, tmp: renderTmpLeft(P) });
    if (!reserved) return;
    const again = cli(P, ["render", "--no-sheet", "--quiet", "--draft", "-o", join(R, reserved)]);
    await until(() => again.exit, 180_000);
    const j2 = (() => { try { return JSON.parse(again.out); } catch { return null; } })();
    let dec: string | undefined;
    check("  the next render to that name removes the dead render's leftovers and writes the whole output",
      j2?.ok === true && statSync(join(R, reserved)).size > 0 && streams(join(R, reserved)) === want && !(dec = decodeErr(join(R, reserved))) && stray(R).join() === reserved && !renderTmpLeft(P).length, { j2, left: stray(R), tmp: renderTmpLeft(P), decode: dec });
  };
  // A cancel takes effect until the output is written, plus the subtitle mux. A stand-in ffmpeg on PATH holds the loudness pass (extras) or the subtitle
  // mux so the cancel lands in that phase; every other call goes to the real one. The cancel is made once the stand-in has started: no sleeps.
  {
    const bin = join(tmp, "stub-bin"), markLoud = join(tmp, "stub-loud.mark"), markMux = join(tmp, "stub-mux.mark"), markMix = join(tmp, "stub-mix.mark"), pidMix = join(tmp, "stub-mix.pid");
    fakeBin(bin, "ffmpeg", `${ARGS}const line = args.join(" "), wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (line.includes("ebur128")) { fs.writeFileSync(${JSON.stringify(markLoud)}, ""); await wait(60000); process.exit(0); }
if (line.includes("mov_text")) { fs.writeFileSync(${JSON.stringify(markMux)}, ""); await wait(60000); process.exit(0); }
if (line.includes("mix.wav") && process.env.STUB_HOLD_MIX) {
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {});
  fs.writeFileSync(${JSON.stringify(pidMix)}, String(process.pid)); fs.writeFileSync(${JSON.stringify(markMix)}, ""); await wait(30000); process.exit(1);
}
${passThrough(realBin("ffmpeg"))}`);
    const withBin = `${bin}${delimiter}${process.env.PATH}`;
    const tone = join(m, "with-audio.mp4");
    ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2", "-shortest", "-pix_fmt", "yuv420p", tone);
    const mkAudio = async (name: string) => { const P = join(tmp, name); api.create(P, { preset: "720p" }); await applyLatest(P, [{ op: "add_clip", track: "main", src: tone, at: 0, duration: 2 }]); return P; };

    // MCP: cancel_job while the loudness pass runs
    {
      const out = join(tmp, "cancel-extras-out", "out.mp4"), P = await mkAudio("cancel-extras");
      rmSync(markLoud, { force: true });
      const s2 = mcpProc({ PATH: withBin });
      await s2.init();
      const job = await s2.call("render", { project: P, output: out, draft: true, wait_seconds: 0 });
      const held = await until(() => existsSync(markLoud), 60_000);
      const size = existsSync(out) ? statSync(out).size : 0;
      const c = await s2.call("cancel_job", { job_id: job.job_id });
      check("cancel_job while the loudness pass runs: the output was written, so the job is done with the output; the sheet and loudness are skipped and marked", held && size > 0 && c.ok === true && c.status === "done" && c.result?.output === out && statSync(out).size > 0 && !c.result.loudness && /skipped/.test(c.result.loudness_error ?? "") && (c.result.contact_sheet || /skipped/.test(c.result.contact_sheet_error ?? "")), { held, size, c });
      process.kill(s2.pid, "SIGTERM");
      await until(() => s2.exit, 10_000);
    }
    // MCP: the server itself stops while the loudness pass runs, after out.mp4 was written: by its own stop (${STOP}) or killed outright. out.mp4 stays
    // whole either way; on its own stop a render_status call in flight is answered with the job done before the server exits. The call is known to be
    // accepted before the stop: the server reads its requests in order, and a later one has been answered
    for (const how of ["stop", "kill"] as const) {
      const D = join(tmp, `stop-extras-${how}-out`), out = join(D, "out.mp4"), P = await mkAudio(`stop-extras-${how}`);
      rmSync(markLoud, { force: true });
      const s2 = mcpProc({ PATH: withBin });
      await s2.init();
      const job = await s2.call("render", { project: P, output: out, draft: true, wait_seconds: 0 });
      const held = await until(() => existsSync(markLoud), 60_000);
      const procs = tree(s2.pid).filter((p) => !isReaper(p));
      const status = how === "stop" ? s2.start("tools/call", { name: "render_status", arguments: { job_id: job.job_id, wait_seconds: 30 } }) : undefined;
      const before = await s2.call("render_status", { job_id: job.job_id, wait_seconds: 0 });
      const t0 = performance.now();
      if (how === "stop") stopServer(s2); else process.kill(s2.pid, "SIGKILL");
      const exited = await until(() => s2.exit, 10_000), exitMs = s2.exit ? s2.exit.at - t0 : Infinity;
      const reply = status ? await Promise.race([status.p, sleep(1000).then(() => null)]) : null;
      const r = (() => { try { return JSON.parse(reply.result.content.find((c: any) => c.type === "text").text); } catch { return null; } })();
      const gone = await until(() => procs.every((p) => !isAlive(p)), 3000);
      for (const p of procs) if (isAlive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
      const whole = existsSync(out) && streams(out) === "audio,video" && !decodeErr(out) && stray(D).join() === "out.mp4";
      if (how === "stop") check(`the server's own stop (${STOP}) while the loudness pass runs: exits ${STOP_CODE} in ${(exitMs / 1000).toFixed(2)}s, the render_status call in flight is answered done with the output (loudness skipped and marked), out.mp4 stays whole, the stand-in is dead, no render temp`,
        held && before.status === "running" && exited && exitMs < 3000 && s2.exit?.code === STOP_CODE && r?.ok === true && r.status === "done" && r.result?.output === out && !r.result.loudness && /skipped/.test(r.result.loudness_error ?? "") && whole && gone && !renderTmpLeft(P).length,
        { held, before: before.status, exitMs, exit: s2.exit, r, out: stray(D), streams: existsSync(out) ? streams(out) : null, decode: existsSync(out) ? decodeErr(out) : null, procs, left: procs.filter(isAlive), tmp: renderTmpLeft(P) });
      else check("the server killed outright (SIGKILL; TerminateProcess on Windows) while the loudness pass runs: out.mp4 stays whole and the stand-in is dead",
        held && before.status === "running" && exited && whole && gone,
        { held, before: before.status, exit: s2.exit, out: stray(D), streams: existsSync(out) ? streams(out) : null, decode: existsSync(out) ? decodeErr(out) : null, procs, left: procs.filter(isAlive) });
    }
    // CLI: the same signal after the commit prints the real ok:true result, and the process still ends by the signal
    {
      const P = await mkAudio("cancel-extras-cli"), D = join(P, "renders");
      rmSync(markLoud, { force: true });
      const r = cli(P, ["render", "--draft", "--quiet"], { PATH: withBin });
      const held = await until(() => existsSync(markLoud), 60_000);
      process.kill(r.pid, "SIGTERM");
      await until(() => r.exit, 20_000);
      const j = (() => { try { return JSON.parse(r.out); } catch { return null; } })();
      // Windows: the kill is TerminateProcess, so the CLI prints nothing; what it had already written must stay whole
      if (win) {
        const done = stray(D).filter((f) => !f.includes(".part-")), dec = done.length === 1 ? decodeErr(join(D, done[0])) : undefined;
        check("CLI render killed after its output was written (Windows: TerminateProcess): the output stays whole, with its picture and sound; no part file",
          held && done.length === 1 && streams(join(D, done[0])) === "audio,video" && dec === "" && !stray(D).some((f) => f.includes(".part-")), { held, files: stray(D), exit: r.exit, decode: dec });
      } else {
        check("SIGTERM to a CLI render after its output was written: the ok:true result with the skip marks, the file stays, the process ends by SIGTERM", held && j?.ok === true && /skipped/.test(j.loudness_error ?? "") && existsSync(j.output) && statSync(j.output).size > 0 && stray(D).filter((f) => f.endsWith(".mp4")).length === 1 && r.exit?.signal === "SIGTERM" && r.exit.code === null, { held, out: r.out.slice(0, 400), exit: r.exit });
      }
    }
    // a second signal during a CLI render, while the first one is still stopping it (the stand-in holds the audio mix and ignores signals): one JSON object, the
    // process ends by the second signal at once and cleans nothing, so the render's temp dir stays; `cache prune` removes it once the process is gone
    {
      const P = await mkAudio("cancel-double");
      rmSync(markMix, { force: true });
      const r = cli(P, ["render", "--draft", "--quiet"], { PATH: withBin, STUB_HOLD_MIX: "1" });
      const held = await until(() => existsSync(markMix), 60_000);
      const procs = [...new Set([...tree(r.pid), ...(existsSync(pidMix) ? readFileSync(pidMix, "utf8").split(/\s+/).filter(Boolean).map(Number) : [])])]; // the stand-in records its own pid
      process.kill(r.pid, "SIGTERM");
      if (win) { // no second signal on Windows: the first one is TerminateProcess
        await until(() => r.exit, 20_000);
        for (const p of procs) if (isAlive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
        await sweptAfterKill("CLI render killed during its audio mix", held, P, false, "audio,video");
      } else {
      await sleep(300);
      try { process.kill(r.pid, "SIGINT"); } catch { /* already gone: the row fails below */ }
      await until(() => r.exit, 20_000);
      const lines = r.out.trim().split("\n"), j = (() => { try { return lines.length === 1 ? JSON.parse(lines[0]) : null; } catch { return null; } })();
      const left = renderTmpLeft(P), R = join(P, "renders"), outs = stray(R);
      for (const p of procs) if (isAlive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
      check("a second signal during a CLI render: one JSON object with code aborted, a hint that names cache prune and says a reserved or partly written output file may remain, the process ends by the second signal",
        held && j?.ok === false && j.error.code === "aborted" && /cache prune/.test(j.error.hint) && /output path/.test(j.error.hint) && !/were removed/.test(j.error.hint) && r.exit?.signal === "SIGINT" && r.exit.code === null, { held, out: r.out.slice(0, 400), exit: r.exit });
      check("  renders/ holds what the hint says may remain: the reserved 0-byte output and part files, and no finished output", outs.some((f) => !f.includes(".part-") && statSync(join(R, f)).size === 0) && outs.every((f) => f.includes(".part-") || statSync(join(R, f)).size === 0), outs);
      check("  the render's temp dir is left behind, and cache prune removes it", left.length === 1 && (await api.cache.prune(P), !renderTmpLeft(P).length), { left, after: renderTmpLeft(P) });
      }
    }
    // a CLI render killed outright (SIGKILL; TerminateProcess on Windows, where every stop is one): nothing in the process runs, and the ffmpeg it was
    // running (the stand-in holding the mix, deaf to signals) is stopped anyway: by the reaper the CLI started with its first child, on Windows by the job object
    {
      const P = await mkAudio("kill-hard");
      rmSync(markMix, { force: true }); rmSync(pidMix, { force: true });
      const r = cli(P, ["render", "--draft", "--quiet"], { PATH: withBin, STUB_HOLD_MIX: "1" });
      const held = await until(() => existsSync(markMix), 60_000), mix = existsSync(pidMix) ? Number(readFileSync(pidMix, "utf8")) : 0;
      process.kill(r.pid, "SIGKILL");
      await until(() => r.exit, 20_000);
      const gone = mix > 0 && (await until(() => !isAlive(mix), 5000));
      if (mix > 0 && isAlive(mix)) try { process.kill(mix, "SIGKILL"); } catch { /* gone */ }
      check("a CLI render killed outright: the ffmpeg it was running is stopped within 5 s", held && gone, { held, mix, exit: r.exit });
    }
    // MCP: cancel_job while the subtitle mux runs: the job is cancelled, the error names the output, which stays (committed) without a subtitle stream
    {
      const P = join(tmp, "cancel-mux"), out = join(tmp, "cancel-mux-out", "out.mp4"), D = join(tmp, "cancel-mux-out");
      api.create(P, { preset: "720p" });
      await applyLatest(P, [{ op: "add_clip", track: "main", src: join(m, "src.mp4"), at: 0, duration: 2 }, { op: "add_captions", words: [{ text: "one", start: 0, end: 0.5 }, { text: "two", start: 0.5, end: 1 }] }]);
      rmSync(markMux, { force: true });
      const s3 = mcpProc({ PATH: withBin });
      await s3.init();
      const job = await s3.call("render", { project: P, output: out, subtitles: true, sheet: false, end: 1, wait_seconds: 0 });
      const held = await until(() => existsSync(markMux), 60_000);
      const size = existsSync(out) ? statSync(out).size : 0;
      const c = await s3.call("cancel_job", { job_id: job.job_id });
      check("cancel_job while the subtitle mux runs: cancelled with code aborted, the error names the output, which stays without a subtitle stream; no part file or sidecar is left",
        held && size > 0 && c.status === "cancelled" && c.error?.code === "aborted" && String(c.error.hint).includes(out) && /without its subtitle stream/.test(c.error.hint)
        && existsSync(out) && streams(out) === "video" && stray(D).join() === "out.mp4", { held, size, c, streams: existsSync(out) ? streams(out) : null, files: stray(D) });
      process.kill(s3.pid, "SIGTERM");
      await until(() => s3.exit, 10_000);
    }
  }
  {
    const P = await mk("cancel-cli"), R = join(P, "renders");
    const r = cli(P, ["render", "--no-sheet", "--quiet"]);
    const sawPart = await until(() => partsIn(R).length > 0, 30_000);
    const procs = tree(r.pid);
    process.kill(r.pid, "SIGTERM");
    await until(() => r.exit, 20_000);
    const gone = await until(() => procs.every((p) => !isAlive(p)), 3000), alive = procs.filter(isAlive); // a SIGKILLed decoder answers kill(pid, 0) until it is reaped
    for (const p of alive) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
    const lines = r.out.trim().split("\n"), j = (() => { try { return lines.length === 1 ? JSON.parse(lines[0]) : null; } catch { return null; } })();
    if (win) await sweptAfterKill("CLI render killed mid-render", sawPart, P, true, "video");
    else {
      check("SIGTERM to a CLI render: one JSON object with code aborted, the process ends by SIGTERM, renders/ is empty and no render temp is left", sawPart && j?.ok === false && j.error.code === "aborted" && r.exit?.signal === "SIGTERM" && r.exit.code === null && !stray(R).length && !renderTmpLeft(P).length, { sawPart, out: r.out, exit: r.exit, left: stray(R), tmp: renderTmpLeft(P) });
    }
    check("  and its render workers were gone within 3 s of its end", procs.length > 0 && gone, alive);
  }
  // Ctrl-C reaches the whole process group: the decoder of a `frame` dies with it (a stand-in ffmpeg that fails when interrupted, and on every retry), and the run
  // still reports the signal, not the decoder's failure
  {
    const P = await mk("cancel-cli-group"), bin = join(tmp, "decode-bin"), mark = join(tmp, "decode.mark");
    fakeBin(bin, "ffmpeg", `${ARGS}const line = args.join(" ");
if (line.includes("-version") || line.includes("-hide_banner")) ${passThrough(realBin("ffmpeg"))}
else if (fs.existsSync(${JSON.stringify(mark)})) { process.stderr.write("decoder failed\\n"); process.exit(1); }
else {
  fs.writeFileSync(${JSON.stringify(mark)}, String(process.pid));
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { process.stderr.write("decoder interrupted\\n"); process.exit(1); });
  setInterval(() => {}, 50);
}`);
    const r = cli(P, ["frame", "1"], { PATH: `${bin}${delimiter}${process.env.PATH}` }, true);
    const decoding = await until(() => existsSync(mark), 60_000);
    if (win) { // no process groups on Windows: TerminateProcess ends the CLI, and its job object ends the decoder it started
      const dec = decoding ? Number(readFileSync(mark, "utf8")) : 0; // no mark: the row fails below, and the CLI is still killed
      process.kill(r.pid, "SIGTERM");
      await until(() => r.exit, 20_000);
      const gone = dec > 0 && await until(() => !isAlive(dec), 3000);
      if (!gone && dec > 0) try { process.kill(dec, "SIGKILL"); } catch { /* gone */ }
      check("CLI frame killed while its decoder runs (Windows: TerminateProcess): the decoder ends with it", decoding && !!r.exit && dec > 0 && gone, { decoding, exit: r.exit, dec });
    } else {
    try { process.kill(-r.pid, "SIGINT"); } catch { /* the row fails below */ }
    await until(() => r.exit, 20_000);
    const j = (() => { try { return JSON.parse(r.out); } catch { return null; } })();
    check("SIGINT to the process group of a CLI frame whose decoder fails: one JSON object with code aborted, the process ends by SIGINT", decoding && j?.ok === false && j.error.code === "aborted" && r.exit?.signal === "SIGINT" && r.exit.code === null, { decoding, out: r.out.slice(0, 300), exit: r.exit });
    }
    if (!r.exit) r.child.kill("SIGKILL"); // a signal that did not arrive must not leave the CLI running
  }
  // a command that does not end after the first signal is reported after a bound; a second signal prints the one JSON object and exits at once
  {
    const P = await mk("cancel-cli-stuck");
    // The ops never come (stdin stays open). More than a pipe holds is written to stdin, and the write callback fires only once the child has read it:
    // readOps does that after onSignals(), so the handlers are installed by then.
    const started = (c: ReturnType<typeof cli>) => new Promise<void>((r) => c.child.stdin!.write(" ".repeat(1 << 20), () => r()));
    const rv = String(JSON.parse(readFileSync(join(P, "project.json"), "utf8")).revision); // the command checks the revision before it reads the ops
    const one = cli(P, ["apply", "-", "--revision", rv]);
    await started(one);
    if (win) { // no handler runs on Windows: the kill ends the command at once, and an apply that never got its ops leaves the project as it was
      const before = readFileSync(join(P, "project.json"), "utf8"), t = performance.now();
      process.kill(one.pid, "SIGTERM");
      await until(() => one.exit, 3_000);
      check("CLI apply killed while it waits for its ops (Windows: TerminateProcess): it ends at once, the project is unchanged and no temp is left",
        !!one.exit && performance.now() - t < 3_000 && readFileSync(join(P, "project.json"), "utf8") === before && !renderTmpLeft(P).length, { exit: one.exit, ms: Math.round(performance.now() - t) });
      if (!one.exit) one.child.kill("SIGKILL");
    } else {
    process.kill(one.pid, "SIGTERM");
    await until(() => one.exit, 20_000);
    const j = (() => { try { return JSON.parse(one.out); } catch { return null; } })();
    check("a command still running after SIGTERM is reported after the bound: one JSON object with code aborted, a hint that does not say the temp files were removed, the process ends by SIGTERM", j?.ok === false && j.error.code === "aborted" && /cache prune/.test(j.error.hint) && !/were removed/.test(j.error.hint) && one.exit?.signal === "SIGTERM" && one.exit.code === null, { out: one.out, exit: one.exit });
    const two = cli(P, ["apply", "-", "--revision", rv]);
    await started(two);
    process.kill(two.pid, "SIGTERM");
    await sleep(300); // nothing shows that the first signal was handled; two SIGTERMs sent together can merge into one
    try { process.kill(two.pid, "SIGINT"); } catch { /* already gone: the row fails below */ }
    await until(() => two.exit, 20_000);
    const j2 = (() => { try { return JSON.parse(two.out); } catch { return null; } })();
    check("a second signal ends the process at once, by that signal, after one JSON object with code aborted", two.exit?.signal === "SIGINT" && two.exit.code === null && two.out.trim().split("\n").length === 1 && j2?.ok === false && j2.error.code === "aborted", { out: two.out, exit: two.exit });
    }
  }
  // a second signal while the result is still being written: the object is not cut (the reader is slow, and takes the rest within the grace time);
  // a reader that never resumes does not hold the process longer than the bound
  {
    const P = join(tmp, "cancel-cli-big");
    api.create(P, { preset: "720p" });
    await applyLatest(P, [{ op: "add_clip", track: "text", text: "x".repeat(8_000_000), at: 0, duration: 1 }]); // the result is far more than a pipe holds
    const bigWrite = async (resumes: boolean) => {
      const r = cli(P, ["info", "--json"]);
      let first = false;
      r.child.stdout.once("data", () => { r.child.stdout.pause(); first = true; }); // the first chunk shows the write is in flight; the rest waits in the pipe
      await until(() => first, 60_000);
      process.kill(r.pid, "SIGTERM");
      await sleep(300);
      const t = performance.now();
      try { process.kill(r.pid, "SIGINT"); } catch { /* already gone: the row fails below */ }
      if (resumes) r.child.stdout.resume();
      await until(() => r.exit, resumes ? 20_000 : 3_000);
      const ms = performance.now() - t, exit = r.exit;
      if (!exit) try { process.kill(r.pid, "SIGKILL"); } catch { /* gone */ }
      return { r, first, ms, exit };
    };
    if (win) { // no second signal on Windows: the first one is TerminateProcess, which a reader that never resumes cannot hold up
      const r = cli(P, ["info", "--json"]);
      let first = false, ended: number | null = null; // 'exit', not 'close': the paused stdout never ends, so 'close' would not come
      r.child.once("exit", (code) => { ended = code ?? -1; });
      r.child.stdout.once("data", () => { r.child.stdout.pause(); first = true; });
      await until(() => first, 60_000);
      const t = performance.now();
      process.kill(r.pid, "SIGTERM");
      await until(() => ended !== null, 3_000);
      const ms = performance.now() - t;
      if (ended === null) try { process.kill(r.pid, "SIGKILL"); } catch { /* gone */ }
      r.child.stdout.resume();
      check("CLI killed while a large result is written to a reader that never resumes (Windows: TerminateProcess): it ends within the bound", first && ended !== null && ms < 2_000, { first, ms: Math.round(ms), exit: ended });
    } else {
    const slow = await bigWrite(true);
    const j = (() => { try { return JSON.parse(slow.r.out); } catch { return null; } })();
    check("a second signal while a large result is being written: stdout is still one JSON object", slow.first && j !== null && slow.r.out.length > 65_536, { first: slow.first, bytes: slow.r.out.length, tail: slow.r.out.slice(-80), exit: slow.exit });
    const stuck = await bigWrite(false);
    check("a second signal while a large result is being written to a reader that never resumes: the process ends by that signal within the bound", stuck.first && stuck.exit?.signal === "SIGINT" && stuck.ms < 2_000, { first: stuck.first, ms: Math.round(stuck.ms), exit: stuck.exit });
    }
  }
}

// DL-01: the embedded helper script, run by the real python3 (no uv, no packages): a normal exit must stay normal, the stdin stop must work,
// and the stop must stay unarmed when stdin is not a pipe
console.log("vision helper script (python3)");
{
  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  check("python3 runs for the vision helper script", py.status === 0, { status: py.status, error: py.error?.message, stderr: py.stderr?.slice(-500) });
  if (py.status === 0) {
    const { VISION_PY } = await import("../src/vision-py.ts");
    // overrun evidence: the helper scripts start with a marker and arm faulthandler, so a python that hangs dumps every thread's stack to stderr
    // (AGENTCUT_TEST_DUMP_S seconds, default 8); a run still alive at probeMs gets its process, threads, children and the host's CPU and memory
    // printed to this log at once, and kept in the run's result. The row's own guard is unchanged
    const TRACE = 'import faulthandler, os as _os, sys as _sys\n_sys.stderr.write("helper started\\n"); _sys.stderr.flush()\nfaulthandler.dump_traceback_later(float(_os.environ.get("AGENTCUT_TEST_DUMP_S", "8")), exit=False)\n';
    const file = join(tmp, "helper.py"), head = join(tmp, "helper-head.py");
    writeFileSync(file, TRACE + VISION_PY);
    writeFileSync(head, TRACE + VISION_PY.slice(0, VISION_PY.indexOf("def frames(")) + "\nimport sys, time\ntime.sleep(float(sys.argv[1]))\n"); // the stop watcher only, then a sleep
    let probePath = process.env.PATH ?? ""; // the capture row puts a slow stand-in for ps / powershell first
    const sh = (cmd: string, args: string[]) => new Promise<string>((ok) => execFile(cmd, args, { timeout: 8000, maxBuffer: 1 << 20, env: { ...process.env, PATH: probePath } }, (e, out, err) => ok(`${out}${err}${e && !out ? String(e) : ""}`)));
    /** What a still-running helper is doing: its own row and its children's, its threads (Windows: state and wait reason), the host's CPU and free memory. */
    const evidence = async (pid: number): Promise<{ text: string; threads: number }> => {
      if (process.platform === "win32") {
        const ps = await sh("powershell", ["-NoProfile", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid} or ParentProcessId=${pid}" | Select-Object ProcessId,ParentProcessId,Name,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize; $t = @(Get-CimInstance Win32_Thread -Filter "ProcessHandle='${pid}'" | Select-Object Handle,ThreadState,ThreadWaitReason,KernelModeTime,UserModeTime); "processes:"; $p | Format-Table -AutoSize | Out-String -Width 250; "threads: $($t.Count)"; $t | Format-Table -AutoSize | Out-String -Width 250; "cpu %: $((Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\").PercentProcessorTime)"`]);
        return { text: `${ps}free memory: ${Math.round(freemem() / 2 ** 20)} of ${Math.round(totalmem() / 2 ** 20)} MB`, threads: Number(/threads: (\d+)/.exec(ps)?.[1] ?? 0) };
      }
      const rows = (await sh("ps", ["-A", "-o", "pid=,ppid=,stat=,etime=,%cpu=,rss=,command="])).split("\n").filter((l) => { const [a, b] = l.trim().split(/\s+/); return a === String(pid) || b === String(pid); });
      const th = await sh("ps", process.platform === "darwin" ? ["-M", "-p", String(pid)] : ["-L", "-o", "lwp,stat,wchan:24,%cpu", "-p", String(pid)]);
      return { text: `processes:\n${rows.join("\n")}\nthreads:\n${th}load: ${loadavg().map((x) => x.toFixed(2)).join(" ")}, free memory: ${Math.round(freemem() / 2 ** 20)} of ${Math.round(totalmem() / 2 ** 20)} MB`, threads: Math.max(0, th.trim().split("\n").length - 1) };
    };
    type PyRun = { code: number | null; signal: string | null; ms: number; stderr: string; pid?: number; probe?: { text: string; threads: number; ms: number } };
    /** o.killAfter: kill the helper as soon as this holds of its stderr and the probe has finished (a test of the capture itself); the guard stays the outer bound */
    const runPy = (args: string[], stdio: "pipe" | "ignore", closeStdinAfterMs?: number, o: { dumpS?: number; probeMs?: number; killAfter?: (stderr: string) => boolean } = {}) => new Promise<PyRun>((res) => {
      const t = performance.now(), ch = spawn("python3", ["-I", ...args], { stdio: [stdio, "pipe", "pipe"], env: { ...process.env, AGENTCUT_TEST_DUMP_S: String(o.dumpS ?? 8) } });
      let stderr = "", probe: Promise<{ text: string; threads: number; ms: number }> | undefined, probed = false;
      const done = () => { if (o.killAfter && probed && o.killAfter(stderr)) ch.kill("SIGKILL"); };
      ch.stderr!.on("data", (d) => { stderr += d; done(); });
      if (closeStdinAfterMs !== undefined) setTimeout(() => ch.stdin!.end(), closeStdinAfterMs);
      const look = setTimeout(() => {
        const p0 = performance.now();
        probe = evidence(ch.pid!).then((p) => {
          const ms = Math.round(performance.now() - p0);
          console.log(`  ! python helper ${ch.pid} still running after ${o.probeMs ?? 12_000} ms (this capture took ${ms} ms):\n${p.text}`);
          probed = true; done();
          return { ...p, ms };
        });
      }, o.probeMs ?? 12_000);
      const guard = setTimeout(() => ch.kill("SIGKILL"), 15_000); // a hung python must fail the check, not the suite
      ch.on("exit", async (code, signal) => { clearTimeout(guard); clearTimeout(look); const ms = performance.now() - t; await new Promise((r) => setTimeout(r, 100)); res({ code, signal, ms, stderr, pid: ch.pid, ...(probe ? { probe: await probe } : {}) }); });
    });
    { // the capture itself, on a helper that hangs on purpose (it sleeps with its stdin pipe left open): its stacks and its state reach the log before it is killed
      // the probe tools answer 2.5 s late (a cold PowerShell on a loaded runner): the helper must still be alive for them, so it is killed only
      // once the probe has finished and its stacks are in
      const slowBin = join(tmp, "slow-probe-bin"), probeTool = process.platform === "win32" ? "powershell" : "ps";
      fakeBin(slowBin, probeTool, `${ARGS}await new Promise((r) => setTimeout(r, 2500));\n${passThrough(realBin(probeTool))}`);
      probePath = slowBin + delimiter + (process.env.PATH ?? "");
      const hung = await runPy([head, "30"], "pipe", undefined, { dumpS: 1, probeMs: 2000, killAfter: (s) => /_stop_on_eof/.test(s) && /time\.sleep|line \d+ in <module>/.test(s) });
      probePath = process.env.PATH ?? "";
      check("an overrunning helper leaves its evidence: the start marker, every thread's stack (the stdin watcher's too) and its process with its threads",
        hung.signal === "SIGKILL" && /helper started/.test(hung.stderr) && /_stop_on_eof/.test(hung.stderr) && /time\.sleep|line \d+ in <module>/.test(hung.stderr) && !!hung.probe && hung.probe.text.includes(String(hung.pid)) && hung.probe.threads >= 2,
        { ...hung, stderr: hung.stderr.slice(0, 1500) });
    }
    const bogus = await runPy([file, '{"cmd":"bogus"}'], "pipe");
    check(`helper exits normally (code 1, KeyError) with its stop watcher armed, not by SIGABRT [${py.stdout.trim()}]`, bogus.code === 1 && bogus.signal === null && /KeyError/.test(bogus.stderr), bogus);
    const ok = await runPy([head, "0.3"], "pipe");
    check("helper that finishes normally with stdin an open pipe exits 0", ok.code === 0 && ok.signal === null, ok);
    const stop = await runPy([head, "30"], "pipe", 300);
    check(`closing the helper's stdin stops it: exit 143 in ${(stop.ms / 1000).toFixed(2)}s`, stop.code === 143 && stop.ms < 3000, stop);
    const devnull = await runPy([head, "0.5"], "ignore");
    check("stdin from /dev/null (not a pipe): the watcher stays unarmed, the run finishes normally", devnull.code === 0 && devnull.signal === null, devnull);
  }
}

// a dead process's leftovers are swept at the next prepare, render and cache prune; nothing else is touched
// the reaper's own rows: POSIX only, as Windows has no reaper (proc.ts: libuv's job object stops the children there); listed with CoS among the rows
// that cannot run on Windows
if (process.platform !== "win32") {
console.log("reaper gone before its process");
{ // fail closed: once the reaper has exited, no child is started (reaper_lost), and the CLI reports that as its one JSON error
  const script = join(tmp, "reaper-gone.ts");
  writeFileSync(script, `import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const first = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
await new Promise((r) => first.once("exit", r));
const pid = reaperPid();
process.kill(pid, "SIGKILL");
const up = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (let i = 0; i < 200 && up(); i++) await new Promise((r) => setTimeout(r, 25)); // gone once this process has reaped it, which also delivers its exit
let code = "started", hint = "";
try { spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" }); } catch (e) { code = e.code; hint = e.hint; }
console.log(JSON.stringify({ pid, code, hint }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("the reaper killed before its process: the next child is refused with reaper_lost, and the hint says to restart", j?.pid > 0 && j.code === "reaper_lost" && /restart/.test(j.hint), { status: r.status, out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) });
}

{ // killed outright between a child's start and its listing (spawn has returned, the "+pid" line is not written yet): the gate's EOF stops it
  // before it runs. The pause is made exact: a stand-in spawn starts the child for real, writes its pid, then blocks the process for good, which is
  // then SIGKILLed. The child ignores the catchable signals, as the stubborn encoder of the launchers row does. "nopath": a bare name started with no
  // PATH in its environment, which spawn finds on the system's default path, as an ffmpeg started that way is. "utf8": a #! script whose
  // interpreter path has non-ASCII UTF-8 characters (e.g. a whisper console script in a user's venv), which shebang() keeps as raw bytes.
  // "urlcwd": a relative executable with a file: URL cwd (SpawnOptions.cwd), which findable() resolves via fileURLToPath.
  const script = join(tmp, "killed-mid-spawn.ts"), at = join(tmp, "mid-spawn.pid");
  const utf8Dir = join(tmp, "andré"), utf8Sh = join(utf8Dir, "sh"), utf8Script = join(tmp, "utf8-shebang");
  const relScript = join(tmp, "rel-shebang");
  mkdirSync(utf8Dir, { recursive: true });
  symlinkSync("/bin/sh", utf8Sh);
  writeFileSync(utf8Script, `#!${utf8Sh}\ntrap '' TERM HUP INT PIPE\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  writeFileSync(relScript, `#!./andré/sh\ntrap '' TERM HUP INT PIPE\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  writeFileSync(script, `import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const cp = createRequire(import.meta.url)("node:child_process"), real = cp.spawn;
cp.spawn = (cmd, args, o) => {
  const ch = real(cmd, args, o);
  if (args?.includes("mid-spawn") && typeof ch.pid === "number" && ch.pid > 0) { writeFileSync(${JSON.stringify(at)}, String(ch.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
  return ch;
};
const { spawnChild } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))});
if (process.argv[2] === "nopath") spawnChild("sh", ["-c", "trap '' TERM HUP INT PIPE; while :; do sleep 1; done", "mid-spawn"], { stdio: "ignore", env: {} });
else if (process.argv[2] === "utf8") spawnChild(${JSON.stringify(utf8Script)}, ["mid-spawn"], { stdio: "ignore" });
else if (process.argv[2] === "urlcwd") spawnChild("./utf8-shebang", ["mid-spawn"], { stdio: "ignore", cwd: pathToFileURL(${JSON.stringify(tmp)}) });
else if (process.argv[2] === "relinterp") spawnChild("./rel-shebang", ["mid-spawn"], { stdio: "ignore", cwd: ${JSON.stringify(tmp)} });
else spawnChild(process.execPath, ["-e", "for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGPIPE']) process.on(s, () => {}); setInterval(() => {}, 1000);", "mid-spawn"], { stdio: "ignore" });
`);
  const readPid = () => { const n = existsSync(at) ? Number(readFileSync(at, "utf8").trim()) : 0; return Number.isInteger(n) && n > 0 ? n : 0; };
  for (const mode of ["path", "nopath", "utf8", "urlcwd", "relinterp"]) {
    rmSync(at, { force: true });
    const ch = spawn(process.execPath, ["--no-install", script, mode], { stdio: "ignore" });
    const started = await until(() => readPid() > 0, 15_000), child = started ? readPid() : 0;
    ch.kill("SIGKILL");
    const gone = started && child > 0 && await until(() => !isAlive(child), 5000);
    if (!gone && child > 0) try { process.kill(child, "SIGKILL"); } catch { /* gone */ }
    check(mode === "path" ? "a process killed outright after starting a child but before listing it: the gate stops it before it runs"
      : mode === "nopath" ? "  the same for a bare name started with no PATH in its environment (found on the system's default path)"
      : mode === "utf8" ? "  the same for a #! script whose interpreter path has non-ASCII UTF-8 characters"
      : mode === "urlcwd" ? "  the same for a relative executable with a file: URL cwd"
      : "  the same for a #! script whose relative interpreter is resolved from the child's cwd", started && gone, { started, child, gone });
  }
}
{ // the gate (proc.ts spawnChild) hands the command its arguments as they are, through "$@": no shell reads them; it closes its pipe before the
  // command runs; and a command exec cannot find fails as spawn does ('error' with its code), with no child started
  const { run, spawnChild } = await import("../src/proc.ts");
  const odd = ["a b", "'single' \"double\"", "$HOME $(echo x) `echo y` ${PATH} \\ * ;|&", ""];
  const argv = await run(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...odd]);
  check("a child's arguments reach it unchanged: spaces, quotes, $, backquotes, a backslash, shell operators, an empty one",
    argv.status === 0 && argv.stdout.trim() === JSON.stringify(odd), argv);
  const fd = await run("/bin/sh", ["-c", "if (: <&3) 2>/dev/null; then echo open; else echo closed; fi"]);
  check("the gate's pipe (the fd after the child's stdio, 3 here) is closed before the command runs: the child does not hold it", fd.status === 0 && fd.stdout.trim() === "closed", fd);
  const noExec = join(tmp, "not-executable");
  writeFileSync(noExec, "#!/bin/sh\n", { mode: 0o644 });
  const errOf = (cmd: string) => new Promise<string>((done) => {
    const ch = spawnChild(cmd, [], { stdio: "ignore" });
    ch.once("error", (e: any) => done(e.code)); ch.once("exit", (code) => done(`exit ${code}`));
  });
  const noInterp = join(tmp, "no-interpreter");
  writeFileSync(noInterp, "#!/nonexistent/interpreter\n", { mode: 0o755 });
  const codes = [await errOf("agentcut-no-such-command"), await errOf(join(tmp, "no-such-file")), await errOf(noExec), await errOf(noInterp)];
  check("a command that cannot be run fails as spawn does, with no child: 'error' ENOENT by name and by path, EACCES for a file that is not executable, ENOENT for a script whose #! interpreter is missing",
    codes.join() === "ENOENT,ENOENT,EACCES,ENOENT", codes);
}
{ // a list write that fails (a full disk, here a read-only fd put where the list's was) never stops the process: the child being started is killed
  // and refused with reaper_lost, the exit handler of a running one notes it on stderr, and the process still ends by itself
  const script = join(tmp, "list-unwritable.ts");
  writeFileSync(script, `import { closeSync, fstatSync, openSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { notice } from ${JSON.stringify(resolve(import.meta.dir, "../src/notice.ts"))};
import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const a = spawnChild("sleep", ["30"], { stdio: "ignore" });
const dir = join(process.env.XDG_RUNTIME_DIR, "agentcut-" + process.getuid()), ino = statSync(join(dir, readdirSync(dir).find((f) => f.startsWith(\`\${process.pid}-\${reaperPid()}-\`)))).ino;
let fd = -1;
for (let i = 3; i < 1024 && fd < 0; i++) try { if (fstatSync(i).ino === ino) fd = i; } catch { /* not open */ }
closeSync(fd);
for (let n = openSync("/dev/null", "r"); n !== fd; n = openSync("/dev/null", "r")) if (n > fd) throw new Error("the list's fd was taken");
let code = "started";
const next = () => { try { spawnChild("sleep", ["31.25"], { stdio: "ignore" }); } catch (e) { code = e.code; } };
if (process.argv[2] !== "exit") next(); // "exit": only the exit handler's write fails, the next start is refused after it
a.kill("SIGKILL");
await new Promise((r) => a.once("exit", r));
if (process.argv[2] === "exit") { notice("first child exited"); next(); } // a note before this line is the exit handler's own (one stream: in order)
console.log(JSON.stringify({ code }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 10_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  const gone = await until(() => !spawnSync("pgrep", ["-f", "sleep 31.25"]).stdout.length, 3000);
  spawnSync("pkill", ["-9", "-f", "sleep 31.25"]);
  check("a list write that fails: the child being started is killed and refused (reaper_lost), the exit handler's failure is noted on stderr, and the process exits 0 by itself",
    r.status === 0 && j?.code === "reaper_lost" && gone && r.stderr.trim().length > 0, { status: r.status, signal: r.signal, out: r.stdout.slice(0, 300), err: r.stderr.slice(-400), gone });
}
{ // only the exit handler's write fails (the start's succeeded): that failure alone is noted on stderr and refuses the next child; with stderr itself
  // unwritable too (a full disk under both) the note is dropped and the process still runs on and exits 0
  const script = join(tmp, "list-unwritable.ts"), ro = join(tmp, "stderr-ro");
  writeFileSync(ro, "");
  const exitOnly = (err: "pipe" | number) => {
    const r = spawnSync(process.execPath, ["--no-install", script, "exit"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", err] });
    return { status: r.status, signal: r.signal, code: (() => { try { return JSON.parse(r.stdout).code; } catch { return null; } })(), err: r.stderr ?? "" };
  };
  const plain = exitOnly("pipe"), fd = openSync(ro, "r"), closed = exitOnly(fd);
  closeSync(fd);
  spawnSync("pkill", ["-9", "-f", "sleep 31.25"]);
  check("a list write that fails only in the exit handler: noted on stderr by that handler (before the next start), the next child is refused (reaper_lost), the process exits 0",
    plain.status === 0 && plain.code === "reaper_lost" && /child list could not be written[\s\S]*first child exited/.test(plain.err), plain);
  check("  the same with stderr unwritable (a read-only fd): the process does not crash on the note, refuses the next child and exits 0",
    closed.status === 0 && closed.code === "reaper_lost", closed);
  // stderr a full pipe nobody reads (a client that ignores stderr): a FIFO filled through a non-blocking fd of its own, then handed to the child as a
  // blocking one, so a write that waits for room would hang. The note must not hold the process up: its result reaches stdout. The row ends on that
  // line (the buffered note may keep the child's stderr busy) or after 10 s
  const fifo = join(tmp, "reaper-stderr");
  spawnSync("mkfifo", [fifo]);
  const rfd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK), fill = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  for (;;) try { writeSync(fill, Buffer.alloc(4096, 120)); } catch { break; }
  const errFd = openSync(fifo, constants.O_WRONLY);
  const full = await new Promise<{ code: string | null; out: string }>((done) => {
    const ch = spawn(process.execPath, ["--no-install", script, "exit"], { stdio: ["ignore", "pipe", errFd] });
    let out = "";
    const end = setTimeout(() => ch.kill("SIGKILL"), 10_000);
    ch.stdout!.on("data", (d) => { out += d; if (out.includes("\n")) ch.kill("SIGKILL"); });
    ch.on("close", () => { clearTimeout(end); done({ code: (() => { try { return JSON.parse(out).code; } catch { return null; } })(), out }); });
  });
  for (const f of [errFd, fill, rfd]) closeSync(f);
  spawnSync("pkill", ["-9", "-f", "sleep 31.25"]);
  check("  the same with stderr a full pipe nobody reads: the note does not block the process, which refuses the next child (reaper_lost)",
    full.code === "reaper_lost", full);
}

{ // the child lists live in the runtime dir, not the model cache: a read-only AGENTCUT_CACHE still runs ffprobe
  const roCache = join(tmp, "ro-cache"), script = join(tmp, "ro-cache-probe.ts");
  mkdirSync(roCache, { recursive: true, mode: 0o500 });
  chmodSync(roCache, 0o500);
  writeFileSync(script, `import { run } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
try { const r = await run("ffprobe", ["-version"]); console.log(JSON.stringify({ status: r.status })); } catch (e) { console.log(JSON.stringify({ error: e.code ?? e.message })); }
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 10_000, env: { ...process.env, AGENTCUT_CACHE: roCache } });
  chmodSync(roCache, 0o700);
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("a read-only AGENTCUT_CACHE (a mount of preinstalled models): ffprobe still runs, as the child list is kept in the runtime dir",
    r.status === 0 && j?.status === 0, { status: r.status, out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) });
}

{ // the list file of each parent and its reaper: the reaper deletes it when its parent has ended; one left by a parent killed together with its
  // reaper is deleted by the next process that starts a reaper, and never one whose parent or reaper is still running
  const kids = join(tmp, "run", `agentcut-${process.getuid!()}`), one = join(tmp, "one-child.ts");
  mkdirSync(kids, { recursive: true });
  writeFileSync(one, `import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
await new Promise((r) => c.once("exit", r));
console.log(JSON.stringify({ pid: process.pid, reaper: reaperPid() }));
`);
  const dead = deadPid(), dead2 = deadPid(), orphan = `${dead}-${dead2}-0badc0de.list`, parentUp = `${process.pid}-${dead}-0badc0de.list`, reaperUp = `${dead}-${process.pid}-0badc0de.list`;
  for (const f of [orphan, parentUp, reaperUp]) writeFileSync(join(kids, f), "+1\n");
  const r = spawnSync(process.execPath, ["--no-install", one], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  const mine = () => readdirSync(kids).filter((f) => j && f.startsWith(`${j.pid}-${j.reaper}-`));
  const ended = !!j && (await until(() => !mine().length, 5000));
  check("a process's list file is deleted by its reaper once the process has ended", ended, { j, left: readdirSync(kids), err: r.stderr.slice(-300) });
  check("a list whose parent and reaper are both gone is deleted by the next reaper setup; one whose parent or reaper is running is kept",
    !existsSync(join(kids, orphan)) && existsSync(join(kids, parentUp)) && existsSync(join(kids, reaperUp)), readdirSync(kids));
  for (const f of [parentUp, reaperUp]) rmSync(join(kids, f), { force: true });
}

{ // the child lists are runtime state, never in AgentCut's home: a read-only home (an agent sandbox) still runs probe, and the reaper still stops a
  // child of a process killed outright
  const ro = join(tmp, "ro-home"), script = join(tmp, "ro-home-child.ts");
  mkdirSync(ro, { mode: 0o500 });
  chmodSync(ro, 0o500);
  const env = { ...process.env, AGENTCUT_HOME: ro };
  const pr = spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), "probe", join(m, "src.mp4")], { encoding: "utf8", timeout: 30_000, env });
  const pj = (() => { try { return JSON.parse(pr.stdout); } catch { return null; } })();
  writeFileSync(script, `import { spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild("sleep", ["30.5"], { stdio: "ignore" });
console.log(c.pid);
setTimeout(() => {}, 60000);
`);
  const p = spawn(process.execPath, ["--no-install", script], { stdio: ["ignore", "pipe", "inherit"], env });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const started = await until(() => Number(out.trim()) > 0, 30_000), child = Number(out.trim());
  p.kill("SIGKILL");
  const gone = started && (await until(() => !isAlive(child), 3000));
  if (child > 0 && isAlive(child)) try { process.kill(child, "SIGKILL"); } catch { /* gone */ }
  chmodSync(ro, 0o700);
  check("a read-only AGENTCUT_HOME: probe runs, and a child of a process killed outright is still stopped by its reaper within 3 s",
    pj?.ok === true && started && gone && readdirSync(ro).length === 0, { probe: pr.stdout.slice(0, 300), err: pr.stderr.slice(-300), child, gone, home: readdirSync(ro) });
}
{ // a temp cleaner may delete an idle process's runtime dir with its list: the process writes and the reaper reads the list through the descriptor
  // opened at the first child, never by name, so a child started after that is still stopped when the process is killed outright
  const script = join(tmp, "list-deleted.ts");
  writeFileSync(script, `import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const first = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
await new Promise((r) => first.once("exit", r));
const dir = join(process.env.XDG_RUNTIME_DIR, "agentcut-" + process.getuid());
const listed = readdirSync(dir).some((f) => f.startsWith(\`\${process.pid}-\${reaperPid()}-\`));
rmSync(dir, { recursive: true });
const c = spawnChild("sleep", ["32.5"], { stdio: "ignore" });
console.log(JSON.stringify({ child: c.pid, listed, recreated: existsSync(dir) }));
setTimeout(() => {}, 60000);
`);
  const run = join(tmp, "run-cleaned"); // its own runtime dir: the one of this suite holds the lists of other processes
  mkdirSync(run);
  const p = spawn(process.execPath, ["--no-install", script], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, XDG_RUNTIME_DIR: run } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const j = () => { try { return JSON.parse(out); } catch { return null; } };
  const started = await until(() => j()?.child > 0, 30_000), { child, listed, recreated } = j() ?? {};
  p.kill("SIGKILL");
  const gone = started && (await until(() => !isAlive(child), 3000));
  if (child > 0 && isAlive(child)) try { process.kill(child, "SIGKILL"); } catch { /* gone */ }
  check("the runtime dir and its list deleted under an idle process (a temp cleaner): a child started after that is still stopped by the reaper within 3 s when the process is killed outright, and the dir is not made again",
    started && listed === true && recreated === false && gone, { out, gone });
}
{ // the runtime dir must be a real directory of this user with mode 0700 (anyone who can write there could list a pid for the reaper to kill):
  // a looser mode, a link (even to a private dir) or a file in its place starts no tool, and the error names the dir
  const uid = process.getuid!(), probe = (xdg: string) => {
    const r = spawnSync(SRC_CLI[0], [...SRC_CLI.slice(1), "probe", join(m, "src.mp4")], { encoding: "utf8", timeout: 30_000, env: { ...process.env, XDG_RUNTIME_DIR: xdg } });
    return (() => { try { return JSON.parse(r.stdout); } catch { return { out: r.stdout.slice(0, 200), err: r.stderr.slice(-200) }; } })();
  };
  const bad: Record<string, (d: string) => void> = {
    "mode 0755": (d) => { mkdirSync(d); chmodSync(d, 0o755); },
    "a link to a private dir": (d) => { const t = `${d}-target`; mkdirSync(t, { mode: 0o700 }); symlinkSync(t, d); },
    "a file": (d) => writeFileSync(d, ""),
  };
  const got = Object.fromEntries(Object.entries(bad).map(([k, make]) => {
    const xdg = join(tmp, `xdg-${k.replace(/\W+/g, "-")}`);
    mkdirSync(xdg);
    make(join(xdg, `agentcut-${uid}`));
    const j = probe(xdg);
    return [k, { code: j?.error?.code, named: !!j?.error?.message?.includes(join(xdg, `agentcut-${uid}`)) }];
  }));
  check("a runtime dir with mode 0755, a link in its place, or a file in its place: no tool is started, unsafe_runtime_dir names the dir",
    Object.values(got).every((g) => g.code === "unsafe_runtime_dir" && g.named), got);
}
{ // with no XDG_RUNTIME_DIR the lists go to the temp dir (TMPDIR), as agentcut-<uid>, created with mode 0700
  const T = join(tmp, "tmpdir-default"), script = join(tmp, "default-runtime.ts");
  mkdirSync(T);
  writeFileSync(script, `import { reaperPid, spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
await new Promise((r) => c.once("exit", r));
console.log(JSON.stringify({ pid: process.pid, reaper: reaperPid() }));
`);
  const { XDG_RUNTIME_DIR: _, ...env } = process.env;
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000, env: { ...env, TMPDIR: T } });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })(), d = join(T, `agentcut-${process.getuid!()}`), st = lstatSync(d, { throwIfNoEntry: false });
  check("no XDG_RUNTIME_DIR: the child list dir is <TMPDIR>/agentcut-<uid>, a real directory with mode 0700",
    j?.reaper > 0 && !!st?.isDirectory() && (st.mode & 0o777) === 0o700, { j, mode: st && (st.mode & 0o777).toString(8), err: r.stderr.slice(-300) });
}
{ // the reaper itself cannot be started (the binary was removed under a running server): the call is refused with reaper_lost and the process runs on
  const script = join(tmp, "reaper-unstartable.ts");
  writeFileSync(script, `import { run } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
Object.defineProperty(process, "execPath", { value: ${JSON.stringify(join(tmp, "no-such-bun"))} });
let code = "started", hint = "";
try { await run("true", []); } catch (e) { code = e.code; hint = e.hint; }
await new Promise((r) => setTimeout(r, 300)); // the failed spawn's 'error' event comes after the throw
console.log(JSON.stringify({ code, hint, alive: true }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("a reaper that cannot be started: the child is refused with reaper_lost naming the command that could not run, and the process does not crash on the spawn error", r.status === 0 && j?.code === "reaper_lost" && j.hint.includes(join(tmp, "no-such-bun")) && j.alive === true,
    { status: r.status, signal: r.signal, out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) });
}
{ // the reaper cannot be started for want of file handles (EMFILE: its spawn has no pid and no stdin): refused with reaper_lost, and the list
  // opened for it is closed and removed, so a later attempt (here with the one free handle again) is refused the same way, not with EMFILE
  const script = join(tmp, "reaper-emfile.ts"), run = join(tmp, "run-emfile");
  mkdirSync(run);
  writeFileSync(script, `import { closeSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const held = [];
try { for (;;) held.push(openSync("/dev/null", "r")); } catch {}
closeSync(held.pop()); // one free handle: the list takes it, the reaper's stdin pipe finds none
const codes = [];
for (let i = 0; i < 2; i++) try { spawnChild("true", [], { stdio: "ignore" }); codes.push("started"); } catch (e) { codes.push(e.code ?? e.message); }
for (const f of held) closeSync(f);
console.log(JSON.stringify({ codes, lists: readdirSync(join(process.env.XDG_RUNTIME_DIR, "agentcut-" + process.getuid())) }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 60_000, env: { ...process.env, XDG_RUNTIME_DIR: run } });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("a reaper not started for want of file handles: both attempts are refused with reaper_lost, and no list file or handle is left behind",
    r.status === 0 && j?.codes?.join() === "reaper_lost,reaper_lost" && j.lists.length === 0, { status: r.status, out: r.stdout.slice(0, 400), err: r.stderr.slice(-300) });
}
{ // a stop (cancel, abort) of a child started with group reaches its whole group: a process it started is stopped too, even when the child itself
  // leaves on SIGTERM and that process ignores SIGTERM and holds none of the child's pipes (an agent CLI's tool, uv's python), so the child's close
  // comes before the grace ends. The process ignores SIGTERM before it says it is ready, so the stop cannot win that race
  const script = join(tmp, "group-stop.ts"), ready = join(tmp, "group-stop-ready");
  writeFileSync(script, `import { spawnChild, terminate } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild("sh", ["-c", 'perl -e \\'$SIG{TERM}="IGNORE"; open(my $f, ">", $ARGV[0]); close $f; exec "sleep", "30.75"\\' "$0" </dev/null >/dev/null 2>&1 & g=$!; while [ ! -e "$0" ]; do sleep 0.02; done; echo $g; trap "exit 0" TERM; wait', ${JSON.stringify(ready)}], { stdio: ["ignore", "pipe", "inherit"], group: true });
c.stdout.once("data", (d) => { console.log(String(d).trim()); terminate(c); });
c.once("exit", () => setTimeout(() => process.exit(0), 2500)); // past terminate's 1.5 s grace, so its SIGKILL is sent
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 }), grand = Number(r.stdout.trim());
  const gone = grand > 0 && (await until(() => !isAlive(grand), 3000));
  if (grand > 0 && isAlive(grand)) try { process.kill(grand, "SIGKILL"); } catch { /* gone */ }
  check("terminate of a child started with group: a process it started is stopped with it, though the child leaves on SIGTERM and that process ignores it", gone, { grand, status: r.status, err: r.stderr.slice(-300) });
}
{ // a pipe to a child's fd 3 (the quick Play's audio into ffmpeg) is ended with endPipe: the child always sees EOF. Bun left such a descriptor open after end() finished
  // about once in a thousand runs on macOS, and ffmpeg then waited for the sound forever. 12 readers at a time, each with a deadline; a hung one is killed and counted
  const script = join(tmp, "end-pipe.ts");
  writeFileSync(script, `import { spawn } from "node:child_process";
import { endPipe } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
let hung = 0, seen = 0;
const one = () => new Promise<void>((done) => {
  const ch = spawn("/bin/sh", ["-c", "exec wc -c <&3"], { stdio: ["ignore", "pipe", "ignore", "pipe"] }); // one process (exec): killing it leaves no grandchild
  let out = ""; ch.stdout.on("data", (d) => (out += d));
  const timer = setTimeout(() => { hung++; ch.stdio[3].destroy(); ch.stdout.destroy(); ch.kill("SIGKILL"); done(); }, 5000);
  ch.once("close", () => { clearTimeout(timer); if (out.trim() === "12800") seen++; done(); });
  const sink = ch.stdio[3];
  sink.write(Buffer.alloc(12800, 1));
  endPipe(sink);
});
for (let r = 0; r < 300; r++) await Promise.all(Array.from({ length: 12 }, one));
console.log(JSON.stringify({ hung, seen }));
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 120_000 }), j = (() => { try { return JSON.parse(r.stdout); } catch { return undefined; } })();
  check("endPipe: 3600 pipes to a child's fd 3, each ended after one write: every child reads all of it and sees EOF within its deadline", j?.hung === 0 && j.seen === 3600, { status: r.status, out: r.stdout.slice(-300), err: r.stderr.slice(-300) });
}
{ // a child that never reads its fd 3: endPipe waits on the flush (1 MiB is far past the pipe's buffer), and a cancellation (the child killed) settles it, with no process left behind
  const script = join(tmp, "end-pipe-stuck.ts");
  writeFileSync(script, `import { spawn } from "node:child_process";
import { endPipe } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const ch = spawn("/bin/sh", ["-c", "exec sleep 30.25"], { stdio: ["ignore", "ignore", "ignore", "pipe"] }); // never reads
const sink = ch.stdio[3];
sink.on("error", () => {});
sink.write(Buffer.alloc(1 << 20, 1));
let settled = false;
const done = endPipe(sink).then(() => { settled = true; });
await new Promise((ok) => setTimeout(ok, 700));
const waiting = !settled;
const exited = new Promise((ok) => ch.once("exit", ok));
ch.kill("SIGKILL");
await exited;
const t0 = performance.now();
await Promise.race([done, new Promise((ok) => setTimeout(ok, 5000))]);
console.log(JSON.stringify({ pid: ch.pid, waiting, settled, ms: Math.round(performance.now() - t0), destroyed: sink.destroyed }));
process.exit(0);
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 }), j = (() => { try { return JSON.parse(r.stdout); } catch { return undefined; } })();
  const left = j?.pid > 0 && isAlive(j.pid);
  if (left) try { process.kill(j.pid, "SIGKILL"); } catch { /* gone */ }
  check("endPipe of a pipe its child never reads: it waits for the flush, and settles (sink destroyed) within its deadline once the child is cancelled; the child is gone", j?.waiting === true && j.settled === true && j.destroyed === true && j.ms < 2000 && !left, { status: r.status, j, left, err: r.stderr.slice(-300) });
}
{ // a group that is empty before the grace ends is not sent the SIGKILL, and a terminate of a child that has exited sends nothing: an empty group's
  // id is free for another process to take. The script records every process.kill it makes
  const script = join(tmp, "group-empty.ts");
  writeFileSync(script, `import { spawnChild, terminate } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const calls: [number, string | number][] = [], real = process.kill.bind(process);
process.kill = ((pid: number, sig?: string | number) => { calls.push([pid, sig ?? "SIGTERM"]); return real(pid, sig); }) as typeof process.kill;
const grace = 3000, c = spawnChild("sleep", ["30.5"], { stdio: "ignore", group: true }), pid = c.pid!;
terminate(c, grace);
const deadline = new Promise((r) => setTimeout(r, grace)); // set after terminate's SIGKILL timer, with the same delay: it fires after that one
await new Promise((r) => c.once("close", r));
await deadline;
const done = spawnChild("true", [], { stdio: "ignore", group: true });
await new Promise((r) => done.once("close", r));
const n = calls.length;
terminate(done, grace);
console.log(JSON.stringify({ sent: calls.filter(([p, s]) => p === -pid && s !== 0).map(([, s]) => s), late: calls.slice(n) }));
process.exit(0);
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("terminate of a child started with group: once the group is empty, the SIGKILL is not sent to its id", j?.sent?.join() === "SIGTERM", { out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) });
  check("terminate of a child started with group that has already exited sends no signal", Array.isArray(j?.late) && j.late.length === 0, j?.late ?? r.stderr.slice(-300));
}
// a group outlives its leader while a process the leader started runs on (an agent CLI's tool with its own stdio): a terminate after the leader
// exited still stops it, and so does the reaper when this process is killed
const leaveTool = `const c = spawnChild("sh", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"], { stdio: ["ignore", "pipe", "ignore"], group: true }), pid = c.pid!;
let out = ""; c.stdout!.on("data", (d) => (out += d));
await new Promise((r) => c.once("close", r));
const tool = Number(out.trim());
if (!Number.isInteger(tool) || tool <= 0) { console.log(JSON.stringify({ tool, out })); process.exit(1); }`;
{
  const script = join(tmp, "group-left.ts");
  writeFileSync(script, `import { spawnChild, terminate } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const calls: [number, string | number][] = [], real = process.kill.bind(process);
process.kill = ((pid: number, sig?: string | number) => { calls.push([pid, sig ?? "SIGTERM"]); return real(pid, sig); }) as typeof process.kill;
${leaveTool}
const alive = () => { try { real(tool, 0); return true; } catch { return false; } }, before = alive();
terminate(c, 1000);
for (const t0 = Date.now(); alive() && Date.now() - t0 < 5000; ) await new Promise((r) => setTimeout(r, 20));
const gone = !alive(), probes = () => calls.filter(([p, s]) => p === -pid && s === 0).length;
// the group is empty for real, then the probe count settles (the probe that finds it empty may come one late tick after); from then on none comes
for (const t0 = Date.now(); Date.now() - t0 < 5000; ) { try { real(-pid, 0); } catch { break; } await new Promise((r) => setTimeout(r, 20)); }
let n = probes();
for (const t0 = Date.now(); Date.now() - t0 < 5000; ) { await new Promise((r) => setTimeout(r, 200)); if (probes() === n) break; n = probes(); }
await new Promise((r) => setTimeout(r, 300)); // six probe periods
console.log(JSON.stringify({ tool, before, gone, probesAfter: probes() - n }));
if (!gone) real(tool, "SIGKILL");
process.exit(0);
`);
  const r = spawnSync(process.execPath, ["--no-install", script], { encoding: "utf8", timeout: 30_000 });
  const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
  check("terminate of a child started with group, after it exited while a process it started runs on: that process is stopped, and the probe of the group ends once it is empty",
    j?.tool > 0 && j.before === true && j.gone === true && j.probesAfter === 0, j ?? { out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) });
}
{
  const script = join(tmp, "group-left-reaper.ts");
  writeFileSync(script, `import { spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
${leaveTool}
console.log(tool);
setTimeout(() => {}, 60000);
`);
  const p = spawn(process.execPath, ["--no-install", script], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const started = await until(() => Number(out.trim()) > 0, 30_000), tool = Number(out.trim());
  p.kill("SIGKILL");
  const gone = started && (await until(() => !isAlive(tool), 3000));
  if (tool > 0 && isAlive(tool)) try { process.kill(tool, "SIGKILL"); } catch { /* gone */ }
  check("a group whose leader has exited stays listed for the reaper: the process the leader started ends within 3 s of this process being killed", started && gone, { tool, out });
}
{ // the whole process group killed (a terminal's or a supervisor's kill): the reaper leads its own group, so it outlives that kill and still stops a
  // child that leads its own group too (uv under the vision helper), which the group kill did not reach
  const script = join(tmp, "group-killed.ts");
  writeFileSync(script, `import { spawnChild } from ${JSON.stringify(resolve(import.meta.dir, "../src/proc.ts"))};
const c = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", group: true });
console.log(c.pid);
setTimeout(() => {}, 60000);
`);
  const p = spawn(process.execPath, ["--no-install", script], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  const started = await until(() => Number(out.trim()) > 0, 30_000), child = Number(out.trim());
  try { process.kill(-p.pid!, "SIGKILL"); } catch { /* gone */ }
  const gone = started && (await until(() => !isAlive(child), 3000));
  if (child > 0 && isAlive(child)) try { process.kill(-child, "SIGKILL"); } catch { /* gone */ }
  check("the process's whole group killed: a child leading its own group still ends within 3 s (the reaper is not in the killed group)", started && gone, { child, out });
}
}

console.log("sweep of a dead process's leftovers");
{
  const P6 = join(tmp, "proj-atomic"), cacheD = join(P6, ".agentcut", "cache"), tmpD = join(P6, ".agentcut", "tmp");
  const dead = deadPid(), me = process.pid, outside = join(tmp, "sweep-outside");
  mkdirSync(cacheD, { recursive: true }); mkdirSync(tmpD, { recursive: true }); mkdirSync(join(outside, "d"), { recursive: true });
  writeFileSync(join(outside, "d", "sentinel"), "x");
  const gone = [join(cacheD, `matte-aaa.part-${dead}-1.mov`), join(cacheD, `subject-bbb.part-${dead}-abcdef.json`), join(tmpD, `render-${dead}-abc123`), join(tmpD, `upload-${dead}-abc123`)];
  const kept = [join(tmpD, `upload-${me}-abc123`), join(cacheD, `matte-aaa.part-${me}-1.mov`), join(cacheD, `matte-aaa.part-99999999999-1.mov`), join(tmpD, `render-${me}-abc123`), join(tmpD, `render-99999999999-abc123`),
    join(tmpD, `render-${dead}-abc123.txt`), join(tmpD, `render-${dead}-abc12`), join(tmpD, "other"), join(P6, `stray.part-${dead}-1.mov`),
    join(cacheD, "sub", `deep.part-${dead}-1.mov`), // the cache dir is flat: only its direct children are swept
    join(P6, "previews", `p.part-${dead}-1.bin`), join(P6, "renders", `r.part-${dead}-1.mp4`), join(P6, "media", `media.part-${dead}-1.mp4`)];
  const plant = (fs: string[]) => { for (const f of fs) { mkdirSync(join(f, ".."), { recursive: true }); if (/(render|upload)-\d+-abc123$|other$|abc12$/.test(f)) { mkdirSync(f, { recursive: true }); writeFileSync(join(f, "seg000.mkv"), "x".repeat(2000)); } else writeFileSync(f, "x"); } };
  const info0: any = await api.cache.info(P6);
  plant([join(tmpD, `render-${me}-abc123`), join(tmpD, "other")]);
  const info1: any = await api.cache.info(P6);
  check("cache info counts .agentcut/tmp (its files, apart from total)", info1.tmp.dir === tmpD && info1.tmp.files === info0.tmp.files + 2 && info1.total.files === info0.total.files && info1.total.mb === info0.total.mb, { info0: info0.tmp, info1: info1.tmp });
  plant([...gone, ...kept]);
  symlinkSync(join(outside, "d"), join(tmpD, `render-${dead}-lnk123`)); // a symlink with a dead pid in its name: never followed, never removed
  const pruned: any = await api.cache.prune(P6);
  check("cache prune reports what the sweep removed (the 2 .part files and the render and upload dirs' files), apart from what it removed itself", pruned.swept?.files === 4 && typeof pruned.swept.mb === "number", pruned.swept);
  check("cache prune sweeps the dead pid's render and upload dirs like render and prepare do, and keeps a live pid's, impossible pids, near-miss names and symlinks",
    !existsSync(gone[2]) && !existsSync(gone[3]) && kept.filter((f) => f.startsWith(tmpD)).every((f) => existsSync(f)) && existsSync(join(tmpD, `render-${dead}-lnk123`)) && existsSync(join(outside, "d", "sentinel")), { gone: existsSync(gone[2]), kept: kept.filter((f) => f.startsWith(tmpD) && !existsSync(f)) });
  plant([...gone, ...kept]); // the prune above also took the unreferenced cache and preview files among them
  for (const [what, run] of [["prepare", () => api.prepare(P6)], ["render", () => api.render(P6, { out: join(tmp, "sweep-out.mp4"), quality: "draft", sheet: false, workers: 1, end: 0.5 })]] as const) {
    if (what === "render") plant(gone); // plant again for the second entry point
    await run();
    check(`R5: ${what} sweeps the dead pid's .part files and render dirs`, gone.every((f) => !existsSync(f)), gone.filter(existsSync));
    check(`R5: ${what} keeps a live pid's, impossible pids, near-miss names, symlinks and anything outside the cache and .agentcut/tmp`,
      kept.every((f) => existsSync(f)) && existsSync(join(tmpD, `render-${dead}-lnk123`)) && existsSync(join(outside, "d", "sentinel")), kept.filter((f) => !existsSync(f)));
  }
  // DL-04: housekeeping never fails the user's call: stale entries that cannot be removed (an orphan holding them, a read-only parent) are left,
  // prepare and render still succeed. The deletes are refused by a stub (EPERM for exactly these entries) in a child, set before it imports the api,
  // so the row runs the same on every OS and as any user (root ignores a read-only parent)
  {
    plant(gone);
    const script = join(tmp, "dl04-child.ts");
    writeFileSync(script, `import { createRequire } from "node:module";
const req = createRequire(import.meta.url), fs = req("node:fs"), real = fs.rmSync, refused = new Set(${JSON.stringify(gone)});
fs.rmSync = (p, ...a) => { if (refused.has(p)) throw Object.assign(new Error("EPERM: operation not permitted, rm"), { code: "EPERM" }); return real(p, ...a); };
req("node:module").syncBuiltinESMExports?.();
const api = await import(${JSON.stringify(resolve(import.meta.dir, "author-api.ts"))});
const r1 = await api.prepare(${JSON.stringify(P6)}).catch((e) => e), r2 = await api.render(${JSON.stringify(P6)}, { out: ${JSON.stringify(join(tmp, "sweep-out2.mp4"))}, quality: "draft", sheet: false, workers: 1, end: 0.5 }).catch((e) => e);
process.stdout.write("\\n" + JSON.stringify({ r1: r1?.message ?? r1.ready, r2: r2?.message ?? r2.frames }));
process.exit(0);
`);
    const r = spawnSync(process.execPath, ["--no-install", "--no-env-file", script], { encoding: "utf8", timeout: 120_000 });
    const j = (() => { try { return JSON.parse(r.stdout.trim().split("\n").at(-1)!); } catch { return { out: r.stdout.slice(-300), err: r.stderr.slice(-300) }; } })(), left = gone.filter(existsSync);
    check("R5: entries that cannot be removed do not fail prepare or render, and stay for the next sweep", j.r1 === true && j.r2 > 0 && left.length === gone.length, { ...j, left });
    await api.prepare(P6);
    check("R5: the next sweep removes them", gone.every((f) => !existsSync(f)));
  }
  await api.cache.prune(P6, { maxMb: 0 });
  check("cache prune (max_mb=0) leaves .agentcut/tmp alone", existsSync(join(tmpD, `render-${me}-abc123`)) && existsSync(join(tmpD, "other")) && existsSync(join(tmpD, `render-${dead}-lnk123`)));
}

// containment: symlinks inside or in place of an area are never walked, counted or deleted
console.log("cache containment (symlinks)");
{
  const outside = join(tmp, "outside"), sentinels = ["a.bin", "b.bin", "c.bin"].map((n) => join(outside, n));
  mkdirSync(outside);
  const plant = () => sentinels.forEach((f, i) => { writeFileSync(f, Buffer.alloc(100_000)); utimesSync(f, week + i, week + i); });
  const intact = () => sentinels.every((f) => existsSync(f));
  const errCode = async (fn: () => unknown) => { try { await fn(); } catch (e: any) { return e.code; } };
  const errHint = async (fn: () => unknown) => { try { await fn(); } catch (e: any) { return e.hint; } };
  plant();
  symlinkSync(outside, join(prev, "linkdir"));
  symlinkSync(sentinels[0], join(prev, "linkfile.bin"));
  const info: any = await api.cache.info(P);
  check("symlinked file and dir are not counted", info.previews.files === readdirSync(prev, { withFileTypes: true }).filter((d) => d.isFile()).length, info.previews);
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.3";
  for (let i = 0; i < 4; i++) { const f = join(prev, `contained-${i}.bin`); writeFileSync(f, Buffer.alloc(100_000)); utimesSync(f, week + i, week + i); }
  await api.frame(P, 1.5, { scale: 0.5 });
  check("cap evicts previews but not what a symlink points at", intact() && !existsSync(join(prev, "contained-0.bin")), readdirSync(prev));
  delete process.env.AGENTCUT_PREVIEWS_MAX_MB;
  await api.cache.prune(P);
  await api.cache.prune(P, { maxMb: 0 });
  await api.prepare(P); // max_mb=0 also dropped the matte
  check("prune (default and max_mb=0) leaves symlink targets alone", intact() && !existsSync(join(prev, "contained-3.bin")), readdirSync(prev));
  for (const n of ["linkdir", "linkfile.bin"]) rmSync(join(prev, n), { force: true });

  // symlink loops inside an area: a preview write and cache info/prune still work
  symlinkSync(prev, join(prev, "loop"));
  symlinkSync(join(prev, "loopb"), join(prev, "loopa")); symlinkSync(join(prev, "loopa"), join(prev, "loopb"));
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.3";
  const lf: any = await api.frame(P, 1, { scale: 0.5 }).catch((e) => e);
  delete process.env.AGENTCUT_PREVIEWS_MAX_MB;
  check("preview write succeeds next to symlink loops", !!lf.image && existsSync(lf.image), lf?.code ?? lf);
  check("cache info/prune do not throw on symlink loops", (await errCode(async () => { await api.cache.info(P); await api.cache.prune(P); })) === undefined);
  for (const n of ["loop", "loopa", "loopb"]) rmSync(join(prev, n), { force: true });

  // an area that is itself a symlink to somewhere outside: fail closed.
  // Windows can hold a file just written (the matte prepare rebuilt above) for about a second with no process handle on it (diag PR #133),
  // refusing the rename of its folder: the swap waits that out as AgentCut's own renames do (whileHeld, IN_USE_CODES, IN_USE_WAIT_MS)
  const { IN_USE_CODES, IN_USE_WAIT_MS, whileHeld } = await import("../src/safe-write.ts");
  const renameArea = (from: string, to: string) => whileHeld(() => renameSync(from, to), Date.now() + IN_USE_WAIT_MS, IN_USE_CODES);
  for (const [name, real, link] of [["previews", prev + ".real", prev], ["cache", cache + ".real", cache]] as const) {
    plant();
    renameArea(link, real);
    symlinkSync(outside, link);
    const codes = [await errCode(() => api.cache.prune(P)), await errCode(() => api.cache.prune(P, { maxMb: 0 })), await errCode(() => api.cache.info(P))];
    const hints = [await errHint(() => api.cache.prune(P)), await errHint(() => api.cache.info(P))];
    check(`${name}/ symlinked outside: prune and info fail closed, sentinels survive`, codes.every((c) => c === "unsafe_cache_dir") && intact(), codes);
    check(`  their hint does not offer AGENTCUT_PREVIEWS_MAX_MB (it only governs the automatic cap)`, hints.every((h) => typeof h === "string" && !/AGENTCUT_PREVIEWS_MAX_MB/.test(h)), hints);
    if (name === "previews") {
      const wf: any = await api.frame(P, 1, { scale: 0.5 }).catch((e) => e);
      check("preview write into a symlinked previews/: unsafe_path, sentinels survive", wf.code === "unsafe_path" && intact(), { code: wf.code, hint: wf.hint });
    }
    unlinkSync(link);
    renameArea(real, link);
  }

  // a UI play draft in flight (this pid in the .part-<pid>- name) survives a cap and a prune
  mkdirSync(join(prev, "ui"), { recursive: true });
  const draft = join(prev, "ui", `play-r1-0.00-1.00.part-${process.pid}-abcd1234.mp4`);
  writeFileSync(draft, Buffer.alloc(100_000)); utimesSync(draft, week - 5, week - 5);
  const impossible = join(prev, "x.part-99999999999-1.bin");
  writeFileSync(impossible, Buffer.alloc(100_000)); utimesSync(impossible, week - 5, week - 5);
  process.env.AGENTCUT_PREVIEWS_MAX_MB = "0.05";
  await api.frame(P, 1.5, { scale: 0.5 });
  delete process.env.AGENTCUT_PREVIEWS_MAX_MB;
  await api.cache.prune(P, { maxMb: 0 });
  check("in-flight draft survives the cap and prune", existsSync(draft));
  check("temp with an impossible pid (process.kill rejects it without ESRCH) survives the cap and prune too", existsSync(impossible));
  rmSync(impossible, { force: true });

  // a directory swapped for a symlink after the walk, before the delete: the per-delete realpath recheck refuses it.
  // The walk has no hook, so the swap runs from inside the in-flight probe (process.kill(pid, 0)) that prune makes for
  // this `.part-<dead pid>-` file right after listing it.
  plant();
  const swap = join(prev, "swap"), swapReal = swap + ".real", name = `x.part-${deadPid()}-1.bin`;
  mkdirSync(swap);
  writeFileSync(join(swap, name), Buffer.alloc(1000));
  writeFileSync(join(outside, name), Buffer.alloc(1000));
  const kill = process.kill;
  let swapped = false;
  process.kill = ((pid: number, sig?: any) => {
    if (!swapped) { swapped = true; renameSync(swap, swapReal); symlinkSync(outside, swap); }
    return kill.call(process, pid, sig);
  }) as typeof process.kill;
  let swapCode: string | undefined;
  try { await api.cache.prune(P); } catch (e: any) { swapCode = e.code; } finally { process.kill = kill; }
  check("dir swapped for a symlink after the walk: prune refuses, the outside file survives", swapped && swapCode === "unsafe_cache_dir" && intact() && existsSync(join(outside, name)) && existsSync(join(swapReal, name)), { swapped, swapCode });
  if (swapped) { unlinkSync(swap); rmSync(swapReal, { recursive: true, force: true }); }
  rmSync(join(outside, name), { force: true });

  // a directory swapped for a symlink AFTER a busy EBUSY retry starts: contained() rechecks on every retry attempt and refuses before rmSync runs again.
  {
    const sub = join(prev, "retry-swap"), subReal = sub + ".real", target = join(sub, "old.bin"), outFile = join(outside, "old.bin");
    mkdirSync(sub);
    writeFileSync(target, Buffer.alloc(1000));
    writeFileSync(outFile, "keep");
    const pre = join(tmp, "retry-swap-pre.ts"), main = join(tmp, "retry-swap-main.ts");
    writeFileSync(pre, `import { createRequire } from "node:module";
Object.defineProperty(process, "platform", { value: "win32" });
const req = createRequire(import.meta.url), fs = req("node:fs"), realRm = fs.rmSync, target = process.env.TARGET;
let calls = 0;
fs.rmSync = (p, o) => {
  if (p === target) {
    calls++;
    if (calls === 1) {
      fs.renameSync(process.env.SUB, process.env.SUB_REAL);
      fs.symlinkSync(process.env.OUTSIDE, process.env.SUB);
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
  }
  return realRm(p, o);
};
req("node:module").syncBuiltinESMExports?.();
globalThis.rmCalls = () => calls;
`);
    writeFileSync(main, `import { Project } from ${JSON.stringify(resolve(import.meta.dir, "../src/project.ts"))};
import { prune } from ${JSON.stringify(resolve(import.meta.dir, "../src/cache.ts"))};
import { referencedFiles } from ${JSON.stringify(resolve(import.meta.dir, "../src/prepare.ts"))};
let code = "";
try { const p = new Project(process.env.PROJ); await prune(p, () => referencedFiles(p)); } catch (e) { code = e.code ?? e.message; }
process.stdout.write(JSON.stringify({ code, calls: globalThis.rmCalls() }));
`);
    const r = spawnSync(process.execPath, ["--no-install", "--preload", pre, main], {
      encoding: "utf8", env: { ...process.env, PROJ: P, TARGET: target, SUB: sub, SUB_REAL: subReal, OUTSIDE: outside },
    });
    const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
    check("dir swapped for a symlink during a busy prune retry: refused with unsafe_cache_dir on the next attempt, outside file survives",
      j?.code === "unsafe_cache_dir" && j.calls === 1 && readFileSync(outFile, "utf8") === "keep", { j, status: r.status, err: r.stderr.slice(-300) });
    rmSync(sub, { force: true }); rmSync(subReal, { recursive: true, force: true }); rmSync(outFile, { force: true });
  }

  // automatic capPreviews is non-blocking on a busy Windows preview: skips the held file immediately and still evicts another eligible file.
  {
    const busy = join(prev, "cap-busy.bin"), next = join(prev, "cap-next.bin"), kept = join(prev, "cap-kept.bin");
    writeFileSync(busy, Buffer.alloc(120_000)); utimesSync(busy, week - 20, week - 20);
    writeFileSync(next, Buffer.alloc(120_000)); utimesSync(next, week - 10, week - 10);
    writeFileSync(kept, Buffer.alloc(120_000));
    const pre = join(tmp, "cap-busy-pre.ts"), main = join(tmp, "cap-busy-main.ts");
    writeFileSync(pre, `import { createRequire } from "node:module";
Object.defineProperty(process, "platform", { value: "win32" });
const req = createRequire(import.meta.url), fs = req("node:fs"), realRm = fs.rmSync, busy = process.env.BUSY_FILE;
let busyCalls = 0;
fs.rmSync = (p, o) => {
  if (p === busy) { busyCalls++; throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); }
  return realRm(p, o);
};
req("node:module").syncBuiltinESMExports?.();
globalThis.busyCalls = () => busyCalls;
`);
    writeFileSync(main, `import { existsSync } from "node:fs";
import { Project } from ${JSON.stringify(resolve(import.meta.dir, "../src/project.ts"))};
import { capPreviews } from ${JSON.stringify(resolve(import.meta.dir, "../src/cache.ts"))};
const t0 = performance.now();
capPreviews(new Project(process.env.PROJ), process.env.KEPT_FILE);
const ms = Math.round(performance.now() - t0);
process.stdout.write(JSON.stringify({ ms, busyCalls: globalThis.busyCalls(), busyLeft: existsSync(process.env.BUSY_FILE), nextGone: !existsSync(process.env.NEXT_FILE), keptLeft: existsSync(process.env.KEPT_FILE) }));
`);
    const r = spawnSync(process.execPath, ["--no-install", "--preload", pre, main], {
      encoding: "utf8", env: { ...process.env, PROJ: P, AGENTCUT_PREVIEWS_MAX_MB: "0.25", BUSY_FILE: busy, NEXT_FILE: next, KEPT_FILE: kept },
    });
    const j = (() => { try { return JSON.parse(r.stdout); } catch { return null; } })();
    check("capPreviews on a busy file is non-blocking (does not wait 5 s) and still evicts the next eligible preview",
      j?.busyCalls === 1 && j.ms < 1500 && j.busyLeft && j.nextGone && j.keptLeft, { j, status: r.status, err: r.stderr.slice(-300) });
    rmSync(busy, { force: true }); rmSync(next, { force: true }); rmSync(kept, { force: true });
  }
}

console.log(`\n${failures() ? `✗ ${failures()} failure(s)` : "✓ all jobs checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
if (!process.argv.includes("--keep")) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
