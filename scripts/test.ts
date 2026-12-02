// `bun run test`: every suite one at a time, in order; a failing suite does not hide the later ones. Exit 1 if any failed, and name them at the end.
// Suite files may be given as arguments (paths) instead of the default list. Each suite's own output is passed through unchanged.
// `--timeout S`: a suite's deadline in seconds.
import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = ["ffmpeg-version", "smoke", "mcp", "edit-ops", "compound", "codecs", "frames", "export", "ui", "audio", "color-tts", "verify", "writes", "vision", "review", "jobs", "ui-browser", "realmedia", "launchers"]
  .map((n) => `tests/${n}.ts`);
// a suite still running after this many seconds has hung: it fails and its process tree is killed (no retry). CLAUDE.md says how it was set.
let timeoutS = 1200;
const args: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--timeout") timeoutS = Number(process.argv[++i]); // no value: NaN, refused below
  else args.push(process.argv[i]);
}
// a timer holds at most 2^31-1 ms: a longer deadline would fire at once
if (!(timeoutS > 0 && timeoutS * 1000 <= 2 ** 31 - 1)) { console.error("--timeout takes a number of seconds above 0 and at most 2147483.647"); process.exit(2); }
const suites = args.length ? args : SUITES;

// the process table is read within this time: a lookup that hangs (ps, PowerShell) must not hold the deadline up, the suite is then killed without its tree
const LOOKUP_MS = 20_000;
/** [pid, parent pid] of every process, read once; undefined when the lookup failed to start, failed or timed out */
function procTable(): number[][] | undefined {
  const opts = { encoding: "utf8" as const, timeout: LOOKUP_MS, killSignal: "SIGKILL" as const };
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], opts)
    : spawnSync("ps", ["-A", "-o", "pid=,ppid="], opts);
  return r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number)).filter((row) => row.length === 2 && row.every((n) => n > 0)) : undefined;
}
/** SIGKILL `pid` and every process under it, all listed before the first kill (a killed parent's children would be re-parented).
 *  listed: false when the tree could not be listed (only `pid` was signalled); failed: the processes a kill was refused for, with why (one already gone is not one). */
// DIAG (diag-win-hang2): every process with its name and start, to see what killTree targets
const diagNames = () => {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '?' })\" }"], { encoding: "utf8", timeout: 60_000 });
  return new Map((r.stdout ?? "").split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, name, at] = l.split("|"); return [Number(pid), { ppid: Number(ppid), name, at }] as const; }));
};
const diag = (m: string) => console.error(`[diag] ${new Date().toISOString()} ${m}`);
function killTree(pid: number): { listed: boolean; failed: string[] } {
  const t = procTable(), all = [pid], failed: string[] = [];
  for (let i = 0; i < all.length; i++) for (const [c, p] of t ?? []) if (p === all[i] && !all.includes(c)) all.push(c);
  const names = diagNames(), mine = new Set<number>();
  for (let p = process.pid; p > 0 && !mine.has(p); p = names.get(p)?.ppid ?? 0) mine.add(p); // the runner and its ancestors
  diag(`killTree root=${pid} runner=${process.pid} ancestors=${[...mine].map((p) => `${p}:${names.get(p)?.name}`).join(",")} table=${t?.length ?? "none"}`);
  for (const p of all) { const n = names.get(p); diag(`  target ${p} ppid=${n?.ppid} name=${n?.name} start=${n?.at}${mine.has(p) || /Runner\.(Worker|Listener)/i.test(n?.name ?? "") ? "  WOULD KILL A RUNNER PROCESS: spared" : ""}`); }
  for (const p of all.filter((p) => !mine.has(p) && !/Runner\.(Worker|Listener)/i.test(names.get(p)?.name ?? ""))) try { process.kill(p, "SIGKILL"); } catch (e: any) { if (e?.code !== "ESRCH") failed.push(`${p} (${e?.code ?? e})`); }
  return { listed: t !== undefined, failed };
}

/** Run suite `s` with its output passed through; one still running after `timeoutS` is a failure, and its whole tree is killed. The failure text, or undefined. */
const runSuite = (s: string) => new Promise<string | undefined>((done) => {
  const ch = spawn(process.execPath, ["--no-install", s], { cwd: root, stdio: "inherit" });
  diag(`start ${s} pid=${ch.pid}`);
  const beat = setInterval(() => diag(`still running ${s} pid=${ch.pid}`), 60_000);
  ch.once("exit", (c, sig) => diag(`exit ${s} code=${c} signal=${sig}`));
  ch.once("close", (c, sig) => { clearInterval(beat); diag(`close ${s} code=${c} signal=${sig}`); });
  let timedOut = false, killed = { listed: true, failed: [] as string[] };
  const timer = setTimeout(() => {
    timedOut = true;
    if (ch.pid === undefined) return;
    killed = killTree(ch.pid);
    // the suite itself refused the kill: it may never close, so it fails now and the next suite runs
    // shortcut: the surviving suite still holds the stdout/stderr it inherited, so a caller reading them through a pipe (the pre-push hook) waits
    // until that pid, named in the failure, is killed by hand. Upgrade if a suite is ever seen refusing: relay suite output through pipes the runner can close
    if (killed.failed[0]?.startsWith(`${ch.pid} `)) end(timedOutFail());
  }, timeoutS * 1000);
  const end = (fail?: string) => { clearTimeout(timer); done(fail); };
  ch.once("error", (e) => end(`${s} (${e.message})`));
  const how = () => killed.failed.length ? `these could not be killed: ${killed.failed.join(", ")}${killed.listed ? "" : "; its child processes could not be listed either"}`
    : killed.listed ? "it and its child processes were killed" : "it was killed; its child processes could not be listed, so any left running were not";
  const timedOutFail = () => `${s} (timed out after ${timeoutS}s: ${how()})`;
  ch.once("close", (status, signal) => end(timedOut ? timedOutFail()
    : status !== 0 ? `${s} (${status === null ? `signal ${signal ?? "?"}` : `exit ${status}`})` : undefined));
});

const failed: string[] = [];
let slowest = { s: "", secs: 0 };
for (const s of suites) {
  const t0 = performance.now(), fail = await runSuite(s), secs = (performance.now() - t0) / 1000;
  if (fail) { failed.push(fail); if (fail.includes("timed out")) console.error(`\nFAIL ${fail}`); }
  if (secs > slowest.secs) slowest = { s, secs };
}
if (failed.length) console.error(`\n${failed.length} of ${suites.length} suites failed:\n${failed.map((f) => `  ${f}`).join("\n")}`);
else console.log(`\nall ${suites.length} suites passed (slowest: ${slowest.s} in ${slowest.secs.toFixed(0)}s)`);
process.exit(failed.length ? 1 : 0);
