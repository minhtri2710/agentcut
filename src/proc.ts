// Child processes: every one AgentCut starts goes through spawnChild, which lists it for the reaper (reaper.ts), so none outlives this process.
// Imports node: and parse.ts only, so any module may run a tool without an import cycle.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { ftruncateSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { EditError } from "./parse.ts";
import { listName, sweepLists } from "./reaper.ts";

/** How to launch a sibling AgentCut entry point (e.g. mcp, segment-worker): the compiled binary re-invokes itself with `compiledArgs`;
 *  otherwise runs `<moduleName><ext>` beside `importUrl`, under Bun with the launchers' isolation flags. */
export function selfCommand(moduleName: string, compiledArgs: string[], importUrl: string): { command: string; args: string[] } {
  const here = fileURLToPath(importUrl);
  if (here.includes("$bunfs") || here.includes("~BUN")) return { command: process.execPath, args: [...compiledArgs] };
  const flags = process.versions.bun ? ["--no-install", "--no-env-file", `--config=${join(dirname(here), "..", "scripts", "bunfig.empty.toml")}`] : [];
  return { command: process.execPath, args: [...flags, join(dirname(here), `${moduleName}${extname(here)}`)] };
}

interface Reaper { ch: ChildProcess; fd: number; live: number; lost: boolean }
let reaper: Reaper | undefined;
const lostError = () => new EditError("this AgentCut process's reaper (which stops its child processes if it is killed) has exited, so it starts no more of them",
  "reaper_lost", "restart AgentCut (the MCP server, the UI or the command); a running child is still stopped when it ends or is cancelled");

/** The reaper of this process, started with its first child: its stdin is a pipe from here, the children are listed in a private file in the user cache. */
function guard() {
  if (reaper) {
    if (reaper.lost || reaper.ch.exitCode !== null || reaper.ch.signalCode !== null) { reaper.lost = true; throw lostError(); }
    return reaper;
  }
  const dir = join(process.env.AGENTCUT_CACHE ?? join(homedir(), ".cache", "agentcut"), "children"), token = randomBytes(4).toString("hex");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepLists(dir); // lists left by a parent killed together with its reaper
  const c = selfCommand("reaper", ["__reaper"], import.meta.url);
  const ch = spawn(c.command, [...c.args, dir, String(process.pid), token], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  if (ch.pid === undefined) throw lostError();
  const fd = openSync(join(dir, listName(process.pid, ch.pid, token)), "a", 0o600);
  const r: Reaper = (reaper = { ch, fd, live: 0, lost: false });
  ch.once("exit", () => { r.lost = true; });
  ch.once("error", () => { r.lost = true; });
  ch.stdin!.on("error", () => { r.lost = true; });
  ch.unref(); (ch.stdin as any).unref?.(); // the reaper never keeps this process running
  return r;
}

/** The pid of this process's reaper (none before its first child). */
export const reaperPid = () => reaper?.ch.pid;

/** spawn, with the child listed for the reaper before it is returned (a synchronous write). `group`: on POSIX the child leads its own process
 *  group and the reaper kills the group (a child that starts its own children, as uv does); on Windows the reaper kills the child's tree anyway.
 *  Fails closed: once the reaper is gone no child is started (reaper_lost). */
export function spawnChild(cmd: string, args: string[], opts: SpawnOptions & { group?: boolean } = {}): ChildProcess {
  const r = guard(), { group, ...o } = opts, own = !!group && process.platform !== "win32";
  const ch = spawn(cmd, args, { windowsHide: true, ...o, ...(own ? { detached: true } : {}) });
  const pid = ch.pid;
  if (pid === undefined) return ch; // not started: its 'error' event says why
  writeSync(r.fd, `+${pid}${own ? " g" : ""}\n`);
  r.live++;
  ch.once("exit", () => {
    if (--r.live === 0) ftruncateSync(r.fd, 0); // nothing left to kill: the list starts over
    else writeSync(r.fd, `-${pid}\n`);
  });
  return ch;
}

/** Stop `ch`: close its stdin (EOF is the stop request for ffmpeg and the vision helper), SIGTERM it, and SIGKILL it after `graceMs`
 *  if it is still running. Only the direct child is signalled (no process-group kill): what uv forwards to python is unverified,
 *  which is why the helper also watches its stdin. */
export function terminate(ch: ChildProcess, graceMs = 1500) {
  try { ch.stdin?.end(); } catch { /* already closed */ }
  ch.kill();
  const t = setTimeout(() => ch.kill("SIGKILL"), graceMs);
  t.unref?.();
  ch.once("close", () => clearTimeout(t));
}

/** Stop `ch` with `terminate` when `signal` aborts. */
export function stopOnAbort(ch: ChildProcess, signal?: AbortSignal, graceMs = 1500) {
  if (!signal) return;
  const stop = () => terminate(ch, graceMs);
  if (signal.aborted) return stop();
  signal.addEventListener("abort", stop, { once: true });
  ch.once("close", () => signal.removeEventListener("abort", stop));
}

interface RunOpts { signal?: AbortSignal; maxBuffer?: number; input?: Buffer; env?: NodeJS.ProcessEnv }
export interface RunResult<O = string> { status: number | null; stdout: O; stderr: string }
/** spawnSync without blocking the event loop; `input` is written to stdin, and `env` (default: the process's) is the child's environment. Output past `maxBuffer` bytes on either stream (spawnSync's default, 1 MiB) stops the child (SIGKILL after the grace period, as an abort does) and gives
 *  status null with the output kept so far, as does a failed spawn (the message goes to stderr). An abort stops the child and rejects with signal.reason.
 *  `binary`: stdout is the raw Buffer, not text. */
export function run(cmd: string, args: string[], o: RunOpts & { binary: true }): Promise<RunResult<Buffer>>;
export function run(cmd: string, args: string[], o?: RunOpts): Promise<RunResult>;
export async function run(cmd: string, args: string[], { signal, maxBuffer = 1 << 20, input, env, binary }: RunOpts & { binary?: boolean } = {}): Promise<RunResult<string | Buffer>> {
  signal?.throwIfAborted();
  const ch = spawnChild(cmd, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env });
  if (input) { ch.stdin!.on("error", () => { /* the child exited before reading it all: its status says why */ }); ch.stdin!.end(input); }
  const out: Buffer[][] = [[], []], size = [0, 0];
  let over = false;
  const keep = (k: 0 | 1) => (d: Buffer) => {
    const room = maxBuffer - size[k];
    if (d.length > room) { if (!over) terminate(ch); over = true; d = d.subarray(0, room); }
    size[k] += d.length;
    out[k].push(d);
  };
  ch.stdout!.on("data", keep(0));
  ch.stderr!.on("data", keep(1));
  stopOnAbort(ch, signal);
  const status = await new Promise<number | null>((done) => {
    ch.once("error", (e) => { out[1].push(Buffer.from(e.message)); done(null); });
    ch.once("close", (code) => done(over ? null : code));
  });
  signal?.throwIfAborted();
  const stdout = Buffer.concat(out[0]);
  return { status, stdout: binary ? stdout : stdout.toString(), stderr: Buffer.concat(out[1]).toString() };
}
