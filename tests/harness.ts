// What every suite shares: the check reporter and its failure count, the ffmpeg fixture runner and ffprobe readers, the source CLI and MCP entry
// points and the CLI's environment, the suite's tmp dir, applyLatest / undoLatest / clipOf, sleep / until, and whether a process is alive.
// A suite still owns its summary line and its exit (`process.exit(failures() ? 1 : 0)`).
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as Api from "./author-api.ts";

/** the entry files of this tree's CLI and MCP server */
export const CLI_TS = resolve(import.meta.dir, "../src/cli.ts"), MCP_TS = resolve(import.meta.dir, "../src/mcp.ts");
/** the source CLI: argv of `agentcut` run from this tree */
export const SRC_CLI = [process.execPath, "--no-install", CLI_TS];

/** a fresh dir `agentcut-<name>-XXXXXX` in the OS tmp dir: the suite's own (it removes it with removeTmp) */
export const makeTmp = (name: string) => mkdtempSync(join(tmpdir(), `agentcut-${name}-`));

/** Is process `pid` running, as the tests judge it: signal 0 reaches it, or is refused (EPERM: it exists, under another user); only ESRCH says it is
 *  gone. The test's own oracle, written apart from src/reaper.ts alive so a change there cannot change what the tests expect. */
export const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code !== "ESRCH"; } };

/** The environment of a CLI child: this process's, where a variable of the runner never decides who an edit is by: AGENTCUT_AUTHOR is the suite's
 *  `author` (none when undefined, for the rows about a missing author). `extra` comes last, so a row can name another author. */
export function cliEnv(author: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const { AGENTCUT_AUTHOR: _inherited, ...env } = process.env as Record<string, string>;
  return { ...env, ...(author === undefined ? {} : { AGENTCUT_AUTHOR: author }), ...extra };
}

/** runs `cmd` (default: the source CLI) once with cliEnv(author, env): its exit status, output, and the JSON object it printed (undefined if none) */
export function runCli(args: (string | number)[], o: { author: string | undefined; cwd?: string; env?: Record<string, string>; cmd?: string[] }) {
  const cmd = o.cmd ?? SRC_CLI, r = spawnSync(cmd[0], [...cmd.slice(1), ...args.map(String)], { cwd: o.cwd, encoding: "utf8", env: cliEnv(o.author, o.env) });
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { json = undefined; }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", json };
}

/** ffprobe's streams and format of a file, as JSON */
export const probeJson = (f: string): { streams: any[]; format: any } =>
  JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", f], { encoding: "utf8" }).stdout);
/** ffprobe's `entries` (e.g. "format=duration", "stream=width,height") of a file as its csv text, trimmed: one line per stream, values joined by commas.
 *  stream: only that stream (-select_streams, e.g. "v:0"); countPackets: count them first, so stream=nb_read_packets is filled */
export const probeValue = (f: string, entries: string, o: { stream?: string; countPackets?: boolean } = {}): string =>
  spawnSync("ffprobe", ["-v", "error", ...(o.countPackets ? ["-count_packets"] : []), ...(o.stream ? ["-select_streams", o.stream] : []), "-show_entries", entries, "-of", "csv=p=0", f],
    { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.trim();

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** polls `cond` every `every` ms until it holds or `ms` have passed. The answer is the last check, not a new one: a check can take long (a process
 *  table on Windows) and the state can change after it */
export async function until(cond: () => unknown, ms: number, every = 25): Promise<boolean> {
  const t = performance.now();
  for (;;) { const ok = !!(await cond()); if (ok || performance.now() - t >= ms) return ok; await sleep(every); }
}

let count = 0;
/** checks that failed so far */
export const failures = () => count;

export function check(name: string, cond: unknown, info?: unknown) {
  if (cond) console.log(`  ✓ ${name}`);
  else { count++; console.log(`  ✗ ${name}`, info !== undefined ? JSON.stringify(info) : ""); }
}

export function pythonRuns(rows: string): boolean {
  const py = spawnSync("python3", ["-B", "-c", "pass"], { encoding: "utf8" });
  check(`python3 runs for ${rows}`, py.status === 0, { status: py.status, error: py.error?.message, stderr: py.stderr?.slice(-500) });
  return py.status === 0;
}

/** runs ffmpeg to make a fixture; throws with its stderr when it fails */
export function ff(...args: string[]) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-nostdin", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

/** runs `f` (a rename or removal), retried while Windows still holds a file that a process which just ended read or wrote: it is released a
 *  moment after the exit (measured on CI: no process and no handle left, a retry 7 ms later succeeds). EBUSY, EPERM and ENOTEMPTY are
 *  retried every 50 ms for up to 2 s, then thrown; the wait yields, so the suite's own handles can close meanwhile */
export async function settled<T>(f: () => T): Promise<T> {
  for (let i = 0; ; i++) {
    try { return f(); }
    catch (e: any) { if (i >= 40 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(e.code)) throw e; await sleep(50); }
  }
}

/** rewrites the file where it is through write, sets its mtime back to sec, and repeats until its change time differs from what it was: the system
 *  sets it from a clock that ticks (about 16 ms on NTFS), and a rewrite inside the tick of the last change cannot be told by stat alone (see
 *  src/file-stamp.ts). Throws when it has not moved after 2 s. Resolves to the file's stat before the rewrite */
export async function rewriteInPlace(file: string, write: () => void, sec: number) {
  const was = statSync(file), ctime = statSync(file, { bigint: true }).ctimeNs, t = performance.now();
  for (;;) {
    write(); utimesSync(file, sec, sec);
    if (statSync(file, { bigint: true }).ctimeNs !== ctime) return was;
    if (performance.now() - t > 2000) throw new Error('the change time of ' + file + ' did not move in 2 s (' + ctime + ')');
    await sleep(5);
  }
}

/** removes a suite's tmp dir, through settled; when it cannot, the error names each entry left and its folder's mode (what blocked it) */
export async function removeTmp(dir: string) {
  try { await settled(() => rmSync(dir, { recursive: true, force: true })); }
  catch (e: any) {
    const left: string[] = [];
    const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (lstatSync(p).isDirectory() && readdirSync(p).length) walk(p); else left.push(`${p} (folder mode ${(lstatSync(d).mode & 0o777).toString(8)})`); } };
    try { walk(dir); } catch (w: any) { left.push(`(listing stopped: ${w.code ?? w})`); }
    throw new Error(`could not remove the tmp dir ${dir} (${e.code}); left: ${left.slice(0, 10).join(", ") || "nothing"}`, { cause: e });
  }
}

/** apply at the project's current revision, for rows that are not about concurrency (the rows about revisions pass theirs by hand).
 *  The API is imported on first call, after the suite has set AGENTCUT_HOME / AGENTCUT_CACHE.
 *  info "json": the text summary cannot print a clip without an id, which some rows save on purpose. */
export async function applyLatest(project: string, ops: Parameters<typeof Api.apply>[1], o: { label?: string; allowInvalid?: boolean; allowLargeDelete?: boolean; dryRun?: boolean; author?: string; why?: string; signal?: AbortSignal } = {}) {
  const api = await import("./author-api.ts");
  return api.apply(project, ops, { ...o, revision: (await api.info(project, "json")).revision });
}

/** the clip `id` of the project's saved timeline (undefined when none has it) */
export async function clipOf(project: string, id: string): Promise<any> {
  const api = await import("./author-api.ts");
  return (await api.info(project, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.id === id);
}

/** undo `steps` at the project's current revision (as applyLatest) */
export async function undoLatest(project: string, steps = 1) {
  const api = await import("./author-api.ts");
  return api.undo(project, steps, (await api.info(project, "json")).revision);
}
