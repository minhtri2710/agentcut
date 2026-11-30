// Child processes that a signal can stop. A leaf module (node: imports only), so any module may run a tool without an import cycle.
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** How to launch a sibling AgentCut entry point (e.g. mcp, segment-worker): the compiled binary re-invokes itself with `compiledArgs`;
 *  otherwise runs `<moduleName><ext>` beside `importUrl`, under Bun with the launchers' isolation flags. */
export function selfCommand(moduleName: string, compiledArgs: string[], importUrl: string): { command: string; args: string[] } {
  const here = fileURLToPath(importUrl);
  if (here.includes("$bunfs") || here.includes("~BUN")) return { command: process.execPath, args: [...compiledArgs] };
  const flags = process.versions.bun ? ["--no-install", "--no-env-file", `--config=${join(dirname(here), "..", "scripts", "bunfig.empty.toml")}`] : [];
  return { command: process.execPath, args: [...flags, join(dirname(here), `${moduleName}${extname(here)}`)] };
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
  const ch = spawn(cmd, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env });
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
