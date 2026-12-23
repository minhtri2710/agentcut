// Child processes: every one AgentCut starts goes through spawnChild, so none outlives this process. On POSIX it lists each for the reaper
// (reaper.ts). Windows has no reaper: libuv (Node and Bun) puts each child that is not detached in a job object that kills it when this process
// ends, however it ends, and a child that is itself a libuv process does the same for its own; a grandchild started by another program (python
// under uv) is in no job and stops on its stdin's end (vision-py.ts). A detached child is in no job, so on Windows none is ever started detached.
// Measured on Windows CI, run 46445140230 (diag PR #79); revisit if Bun or Node stop putting children in libuv's job object.
// Imports node: and leaf modules only (parse.ts, reaper.ts, notice.ts), so any module may run a tool without an import cycle.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { Writable } from "node:stream";
import { accessSync, closeSync, constants, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { EditError } from "./parse.ts";
import { listName, sweepLists } from "./reaper.ts";
import { notice } from "./notice.ts";

// a module path inside the compiled binary; test the path, not the URL: the raw URL did not match in the Windows binary (run 46953605843)
/** Is `f` an executable file? A lookup only: it is never started. */
export function isExecutable(f: string): boolean {
  try { accessSync(f, constants.X_OK); return statSync(f).isFile(); } catch { return false; }
}

/** Is `bin` an executable file on PATH? A lookup only: the binary is never started. On Windows, the names a spawn without a shell resolves: bin as given when it has an extension, else bin.com and bin.exe. */
export function has(bin: string): boolean {
  const exts = process.platform === "win32" ? (extname(bin) ? ["", ".com", ".exe"] : [".com", ".exe"]) : [""];
  return (process.env.PATH || "").split(delimiter).some((dir) => dir && exts.some((e) => isExecutable(join(dir, bin + e))));
}

export const compiled = (path: string) => path.includes("$bunfs") || path.includes("~BUN");

/** One turn of the event loop, then throws if `signal` has aborted: between steps of synchronous work, so other requests are answered and a
 *  caller that went away is heard. */
export async function turn(signal?: AbortSignal) {
  await new Promise((r) => setImmediate(r));
  signal?.throwIfAborted();
}

/** The compiled Windows binary ships as agentcut.exe with icudtl.dat beside it: Skia lays out text with that ICU data, which the binary cannot carry,
 *  and without it the first text aborts the process (exit 3, no JSON). A copy without it refuses every command, naming the file. */
export function installComplete() {
  if (process.platform !== "win32" || !compiled(fileURLToPath(import.meta.url))) return;
  const dir = dirname(process.execPath);
  if (!existsSync(join(dir, "icudtl.dat"))) throw new EditError(`icudtl.dat is missing beside ${process.execPath}: Skia needs it to lay out text`, "missing_dependency",
    `put the icudtl.dat that came with ${basename(process.execPath)} in ${dir}, beside it`);
}

/** How to launch a sibling AgentCut entry point (e.g. mcp, segment-worker): the compiled binary re-invokes itself with `compiledArgs`;
 *  otherwise runs `<moduleName><ext>` beside `importUrl`, under Bun with the launchers' isolation flags. */
export function selfCommand(moduleName: string, compiledArgs: string[], importUrl: string): { command: string; args: string[] } {
  const here = fileURLToPath(importUrl);
  if (compiled(here)) return { command: process.execPath, args: [...compiledArgs] };
  const flags = process.versions.bun ? ["--no-install", "--no-env-file", `--config=${join(dirname(here), "..", "scripts", "bunfig.empty.toml")}`] : [];
  return { command: process.execPath, args: [...flags, join(dirname(here), `${moduleName}${extname(here)}`)] };
}

// read once: the OS this process runs on does not change, while a test may present another platform to the code it runs (tts engine rows do)
const onWindows = process.platform === "win32";

interface Reaper { ch: ChildProcess; fd: number; live: number; lost: boolean }
let reaper: Reaper | undefined;
/** Where the reaper lists live: they are runtime state of running processes, so $XDG_RUNTIME_DIR, else the temp dir (per user on macOS; a
 *  sandbox's own TMPDIR), as agentcut-<uid>; never AgentCut's home, which an agent sandbox may keep read-only. The only place: it must be a real
 *  directory (not a link) owned by this user with mode 0700, created so when missing, as anyone who can write there could list a pid for this
 *  user's reaper to kill. Anything else starts no child (unsafe_runtime_dir). POSIX only: Windows has no reaper. */
function childrenDir() {
  const uid = process.getuid!(), dir = join(process.env.XDG_RUNTIME_DIR || tmpdir(), `agentcut-${uid}`);
  const refuse = (why: string, fix: string) => new EditError(`the child process list dir ${dir} ${why}, so no tool (ffmpeg, ffprobe) is started`, "unsafe_runtime_dir", fix);
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e: any) {
    if (e?.code === "EEXIST") { /* checked below */ }
    else if (["EACCES", "EPERM", "EROFS", "ENOTDIR", "ENOENT"].includes(e?.code)) throw refuse(`cannot be created (${e.code})`, "set XDG_RUNTIME_DIR or TMPDIR to a directory you can write");
    else throw refuse(`cannot be created (${e?.code ?? e})`, "the system refused it (out of space or file handles?): free some, then retry");
  }
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw refuse("is not a directory (a link or a file)", `remove ${dir}; the next run creates it`);
  if (st.uid !== uid) throw refuse("belongs to another user", `set XDG_RUNTIME_DIR or TMPDIR to a directory of your own, or have its owner remove ${dir}`);
  if ((st.mode & 0o777) !== 0o700) throw refuse("is not private (mode 0700)", `if it is yours: chmod 700 ${dir}`);
  return dir;
}
const lostError = () => new EditError("this AgentCut process's reaper (which stops its child processes if it is killed) has exited, so it starts no more of them",
  "reaper_lost", "restart AgentCut (the MCP server, the UI or the command); a running child is still stopped when it ends or is cancelled");

/** The reaper of this process, started with its first child: its stdin is a pipe from here, the children are listed in a private file in childrenDir()
 *  that it holds open as its fd 3. */
function guard() {
  if (reaper) {
    if (reaper.lost || reaper.ch.exitCode !== null || reaper.ch.signalCode !== null) { reaper.lost = true; throw lostError(); }
    return reaper;
  }
  const dir = childrenDir(), token = randomBytes(4).toString("hex");
  sweepLists(dir); // lists left by a parent killed together with its reaper
  // the list is opened before the reaper starts, under a name the sweep treats as this process's alone, and given to the reaper as its fd 3: it
  // reads the list through that, so a temp cleaner deleting the file of an idle process loses no child
  const pending = join(dir, listName(process.pid, process.pid, token));
  let fd: number;
  try { fd = openSync(pending, "a+", 0o600); } catch (e) {
    throw new EditError(`cannot open a child process list in ${dir} (${(e as any)?.code ?? e}), so no tool (ffmpeg, ffprobe) is started`, "unsafe_runtime_dir", "the system refused it (out of space or file handles?): free some, then retry");
  }
  const c = selfCommand("reaper", ["__reaper"], import.meta.url);
  const unstarted = () => { closeSync(fd); rmSync(pending, { force: true }); };
  let ch: ChildProcess;
  // detached: the reaper leads its own process group, so a kill of this process's group (a terminal's, a supervisor's) leaves it to reap
  try { ch = spawn(c.command, [...c.args, dir, String(process.pid), token], { stdio: ["pipe", "ignore", "ignore", fd], windowsHide: true, detached: true }); }
  catch (e) { unstarted(); throw e; }
  const r: Reaper = { ch, fd, live: 0, lost: false };
  // before anything can throw: a failed spawn's 'error' event with no listener would end this process
  ch.once("error", () => { r.lost = true; });
  ch.once("exit", () => { r.lost = true; });
  // a failed spawn (a missing binary, no file handles left) has no pid and may have no stdin
  if (ch.pid === undefined) {
    unstarted();
    throw new EditError(`this AgentCut process's reaper could not be started (${c.command}), so it starts no child process`, "reaper_lost",
      `${c.command} could not be run: if AgentCut was moved or upgraded, restart it from where it is now`);
  }
  ch.stdin!.on("error", () => { r.lost = true; });
  ch.unref(); (ch.stdin as any).unref?.(); // the reaper never keeps this process running
  try { renameSync(pending, join(dir, listName(process.pid, ch.pid, token))); } catch (e) {
    ch.kill("SIGKILL"); unstarted();
    throw new EditError(`cannot name the child process list in ${dir} (${(e as any)?.code ?? e}), so no tool (ffmpeg, ffprobe) is started`, "unsafe_runtime_dir", "the system refused it (out of space or file handles?): free some, then retry");
  }
  return (reaper = r);
}

/** The pid of this process's reaper (none before its first child, and none on Windows). */
export const reaperPid = () => reaper?.ch.pid;

const exe = (f: string | Buffer) => { try { accessSync(f, constants.X_OK); return statSync(f).isFile(); } catch { return false; } };
/** The #! interpreter path as raw bytes (or null if `f` is not a #! script or cannot be read): raw bytes match the kernel's execve lookup
 *  even when the path contains non-ASCII UTF-8 (or non-UTF-8) bytes. */
function shebang(f: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(f, "r");
    const b = Buffer.alloc(256), n = readSync(fd, b, 0, 256, 0);
    if (n < 2 || b[0] !== 0x23 || b[1] !== 0x21) return null; // "#!"
    let i = 2;
    while (i < n && (b[i] === 0x20 || b[i] === 0x09)) i++; // spaces/tabs
    let j = i;
    while (j < n && b[j] !== 0x20 && b[j] !== 0x09 && b[j] !== 0x0a && b[j] !== 0x0d) j++;
    return j > i ? b.subarray(i, j) : null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}
/** Whether spawn would start `cmd`, as exec looks it up: a path with a slash from `cwd` (string or file: URL), a bare name on `env`'s PATH
 *  (unset: the system's default, /usr/bin:/bin); an executable file, and for a script its #! interpreter too (exec fails with ENOENT when that is missing). */
function findable(cmd: string, cwd: string | URL | undefined, env: NodeJS.ProcessEnv | undefined) {
  const dir = cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? ".");
  const base = Buffer.from(resolve(dir));
  const runnable = (f: string) => {
    if (!exe(f)) return false;
    const interp = shebang(f);
    if (!interp) return true;
    // Resolve a relative #! interpreter against the child's cwd (matching kernel execve), keeping raw bytes intact
    const target = interp[0] === 0x2f ? interp : Buffer.concat([base, Buffer.from("/"), interp]);
    return exe(target);
  };
  if (cmd.includes("/")) return runnable(resolve(dir, cmd));
  return ((env ?? process.env).PATH ?? "/usr/bin:/bin").split(delimiter).some((d) => runnable(resolve(dir, d || ".", cmd)));
}

/** spawn, with the child listed for the reaper before it runs. On POSIX the child starts as /bin/sh waiting on a pipe of its own (the fd after the
 *  caller's stdio): this process lists its pid, then sends "go", and only then does sh close that fd and exec the command with the arguments as
 *  given ("$@"; the same pid). Killed before the "go", this process leaves sh to read EOF and exit without running anything, so no child ever runs
 *  unlisted. A command exec could not find is spawned directly instead, so it fails as spawn does ('error', ENOENT or EACCES) and starts nothing.
 *  `group`: the child leads its own process group and the reaper kills the group (a child that starts its own children, as uv does). Fails closed:
 *  once the reaper is gone no child is started (reaper_lost). On Windows: a plain spawn, never detached (see the top of this file); `group` and
 *  `detached` are ignored, and no gate is needed: the job object holds a child from its start. */
export function spawnChild(cmd: string, args: string[], opts: SpawnOptions & { group?: boolean } = {}): ChildProcess {
  const { group, ...o } = opts;
  if (onWindows) return spawn(cmd, args, { windowsHide: true, ...o, detached: false }); // in this process's job object
  const r = guard();
  const io = Array.isArray(o.stdio) ? o.stdio : Array(3).fill(o.stdio ?? "pipe"), gate = io.length; // 3 for every caller (sh redirects fds 0-9 only)
  const gated = findable(cmd, o.cwd, o.env);
  const ch = gated
    ? spawn("/bin/sh", ["-c", `read -r _ <&${gate} || exit 1; exec ${gate}<&-; exec "$@"`, "sh", cmd, ...args], { windowsHide: true, ...o, stdio: [...io, "pipe"], ...(group ? { detached: true } : {}) })
    : spawn(cmd, args, { windowsHide: true, ...o, ...(group ? { detached: true } : {}) });
  const pid = ch.pid;
  if (group && pid !== undefined) groups.set(ch, { empty: false, then: [] });
  if (pid === undefined) return ch; // not started: its 'error' event says why
  try { writeSync(r.fd, `+${pid}${group ? " g" : ""}\n`); } catch (e) {
    listFailed(r, e);
    try { process.kill(group ? -pid : pid, "SIGKILL"); } catch { /* already gone */ }
    throw lostError();
  }
  if (gated) { const go = ch.stdio[gate] as Writable; go.on("error", () => { /* sh is gone: its exit says why */ }); go.end("\n"); }
  r.live++;
  // an exit handler must never stop this process from running on or exiting: a failed write is noted and makes the reaper lost
  const unlist = () => {
    try {
      if (--r.live === 0) ftruncateSync(r.fd, 0); // nothing left to kill: the list starts over
      else writeSync(r.fd, `-${pid}\n`);
    } catch (e) { listFailed(r, e); }
  };
  // a group stays listed until it is empty: a process its leader started can outlive the leader
  ch.once("exit", () => (group ? whenEmpty(ch, unlist) : unlist()));
  return ch;
}

/** The list can no longer be written (a full disk, a closed fd): the reaper cannot be told about new children, so none is started (fail closed). */
function listFailed(r: Reaper, e: unknown) {
  if (r.lost) return;
  r.lost = true;
  notice(`agentcut: the reaper's child list could not be written (${(e as Error).message}); no more child processes are started`);
}

/** The children started with `group` (POSIX): terminate signals their whole process group until it has been seen empty. */
const groups = new WeakMap<ChildProcess, { empty: boolean; then: (() => void)[] }>();

/** Run `then` once the group `ch` leads is empty, which can be after the leader has exited: a probe now and every 50 ms after, one per group,
 *  stopped once the group is empty and unref'd (it never keeps this process running).
 *  shortcut: an empty group's id is free; another group taking it before the next probe needs the whole pid space to wrap (with pids handed out in
 *  sequence, as on Linux and macOS), so that ~50 ms window stays open. Upgrade (hold the group with a member of its own) on a platform that hands out pids at random */
function whenEmpty(ch: ChildProcess, then: () => void) {
  const g = groups.get(ch)!;
  if (g.empty) return then();
  if (g.then.push(then) > 1) return; // the probe is running
  const probe = () => {
    try { process.kill(-ch.pid!, 0); return false; } catch (e: any) { if (e?.code !== "ESRCH") return false; } // EPERM: a member runs as another user
    g.empty = true;
    for (const f of g.then.splice(0)) f();
    return true;
  };
  if (probe()) return;
  const poll = setInterval(() => { if (probe()) clearInterval(poll); }, 50);
  poll.unref?.();
}

/** Stop `ch`: close its stdin (EOF is the stop request for ffmpeg and the vision helper), SIGTERM it, and SIGKILL it after `graceMs`
 *  if it is still running. A child started with `group` (uv, an agent CLI) is signalled with its whole group, so the processes it started do not
 *  outlive it however it handles the signal; any other child alone. */
export function terminate(ch: ChildProcess, graceMs = 1500) {
  try { ch.stdin?.end(); } catch { /* already closed */ }
  const g = groups.get(ch);
  if (g ? g.empty : ch.exitCode !== null || ch.signalCode !== null) return; // reaped: its pid, and an emptied group's id, may be another process's now
  const kill = (sig: NodeJS.Signals) => {
    if (g && !g.empty) try { process.kill(-ch.pid!, sig); return; } catch { /* the group is gone */ }
    ch.kill(sig);
  };
  kill("SIGTERM");
  const t = setTimeout(() => kill("SIGKILL"), graceMs);
  t.unref?.();
  // a group's leader may leave on SIGTERM while a process it started ignores it: the group still gets its SIGKILL, unless it is empty by then
  if (g) whenEmpty(ch, () => clearTimeout(t)); else ch.once("close", () => clearTimeout(t));
}

/** End a pipe to a child (its stdio fd 3 or above) and close its descriptor once the end is flushed. Bun can leave the descriptor of such a pipe open after
 *  `end()` has finished (measured on macOS: about 1 in 1000 on a 12.8 KB write, none on stdin), and a child reading it (ffmpeg's audio input) then never sees EOF. */
export async function endPipe(w: Writable) {
  if (w.destroyed) return;
  await new Promise<void>((ok) => w.end(() => ok()).once("close", ok).once("error", ok)); // an error or a close first: the child is gone, so nothing is left to flush
  w.destroy();
}

/** An async semaphore: at most `max` of the functions it is given run at once, the rest wait in order (bounds bursts of tool processes). */
export function makeLimiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((ok) => queue.push(ok));
    active++;
    try { return await fn(); }
    finally { active--; queue.shift()?.(); }
  };
}

/** `work`, or `signal`'s reason as soon as it aborts (the work goes on: what it holds is the caller's to stop). No listener stays on the signal. */
export function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((ok, fail) => {
    const stop = () => { signal.removeEventListener("abort", stop); fail(signal.reason); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop);
    void work.finally(() => signal.removeEventListener("abort", stop)).then(ok, fail);
  });
}

/** Stop `ch` with `terminate` when `signal` aborts. */
export function stopOnAbort(ch: ChildProcess, signal?: AbortSignal) {
  if (!signal) return;
  const stop = () => terminate(ch);
  if (signal.aborted) return stop();
  signal.addEventListener("abort", stop, { once: true });
  ch.once("close", () => signal.removeEventListener("abort", stop));
}

/** priority: the child's nice value (a background analysis gives way to playback); where it may not be set the child runs at the normal priority */
interface RunOpts { signal?: AbortSignal; maxBuffer?: number; input?: Buffer; env?: NodeJS.ProcessEnv; priority?: number; sink?: Writable }
interface RunResult<O = string> { status: number | null; stdout: O; stderr: string }
/** spawnSync without blocking the event loop; `input` is written to stdin, and `env` (default: the process's) is the child's environment. Output past `maxBuffer` bytes on either stream (spawnSync's default, 1 MiB) stops the child (SIGKILL after the grace period, as an abort does) and gives
 *  status null with the output kept so far, as does a spawn that fails to start (the message goes to stderr); a child spawnChild refuses to start
 *  (reaper_lost, unsafe_runtime_dir) rejects with that EditError. An abort stops the child and rejects with signal.reason. sink: stdout goes into it instead,
 *  at its pace, and is neither kept nor ended.
 *  `binary`: stdout is the raw Buffer, not text. */
export function run(cmd: string, args: string[], o: RunOpts & { binary: true }): Promise<RunResult<Buffer>>;
export function run(cmd: string, args: string[], o?: RunOpts): Promise<RunResult>;
export async function run(cmd: string, args: string[], { signal, maxBuffer = 1 << 20, input, env, binary, priority, sink }: RunOpts & { binary?: boolean } = {}): Promise<RunResult<string | Buffer>> {
  signal?.throwIfAborted();
  const ch = spawnChild(cmd, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env });
  if (priority && ch.pid !== undefined) try { setPriority(ch.pid, priority); } catch { /* not allowed here */ }
  if (input) { ch.stdin!.on("error", () => { /* the child exited before reading it all: its status says why */ }); ch.stdin!.end(input); }
  const out: Buffer[][] = [[], []], size = [0, 0];
  let over = false;
  const keep = (k: 0 | 1) => (d: Buffer) => {
    const room = maxBuffer - size[k];
    if (d.length > room) { if (!over) terminate(ch); over = true; d = d.subarray(0, room); }
    size[k] += d.length;
    out[k].push(d);
  };
  // a sink that closes first leaves the child nobody to write to, so it is stopped
  const gone = () => { terminate(ch); ch.stdout!.destroy(); };
  if (!sink) ch.stdout!.on("data", keep(0));
  else if (sink.destroyed) gone();
  else { sink.once("close", gone); signal?.addEventListener("abort", gone, { once: true }); ch.stdout!.pipe(sink, { end: false }); } // a paused stdout would never close
  ch.stderr!.on("data", keep(1));
  stopOnAbort(ch, signal);
  const status = await new Promise<number | null>((done) => {
    ch.once("error", (e) => { out[1].push(Buffer.from(e.message)); done(null); });
    ch.once("close", (code) => done(over ? null : code));
  });
  sink?.off("close", gone);
  signal?.removeEventListener("abort", gone);
  signal?.throwIfAborted();
  const stdout = Buffer.concat(out[0]);
  return { status, stdout: binary ? stdout : stdout.toString(), stderr: Buffer.concat(out[1]).toString() };
}
