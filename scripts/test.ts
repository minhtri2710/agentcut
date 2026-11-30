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
  if (process.argv[i] === "--timeout" && process.argv[i + 1]) timeoutS = Number(process.argv[++i]);
  else args.push(process.argv[i]);
}
if (!(timeoutS > 0)) { console.error("--timeout takes a number of seconds above 0"); process.exit(2); }
const suites = args.length ? args : SUITES;

/** [pid, parent pid] of every process, read once */
const procTable = (): number[][] => (process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], { encoding: "utf8" })
  : spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })).stdout?.split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length === 2 && r.every((n) => n > 0)) ?? []; // no table (the tool failed to start): the suite itself is still killed
/** SIGKILL `pid` and every process under it, all listed before the first kill (a killed parent's children would be re-parented) */
function killTree(pid: number) {
  const t = procTable(), all = [pid];
  for (let i = 0; i < all.length; i++) for (const [c, p] of t) if (p === all[i] && !all.includes(c)) all.push(c);
  for (const p of all) try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
}

/** Run suite `s` with its output passed through; one still running after `timeoutS` is a failure, and its whole tree is killed. The failure text, or undefined. */
const runSuite = (s: string) => new Promise<string | undefined>((done) => {
  const ch = spawn(process.execPath, ["--no-install", s], { cwd: root, stdio: "inherit" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; if (ch.pid !== undefined) killTree(ch.pid); }, timeoutS * 1000);
  const end = (fail?: string) => { clearTimeout(timer); done(fail); };
  ch.once("error", (e) => end(`${s} (${e.message})`));
  ch.once("close", (status, signal) => end(timedOut ? `${s} (timed out after ${timeoutS}s: it and its child processes were killed)`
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
