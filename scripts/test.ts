// `bun run test`: every suite one at a time by default, or in parallel with `--parallel` / `-j N`; a failing suite does not hide the later ones. `--timeout S`: a suite's deadline in seconds. Exit 1 if any failed, and name them at the end.
// Suite files may be given as arguments (paths) instead of the default list. Each suite's own output is passed through unchanged (buffered per suite in parallel mode).
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = ["ffmpeg-version", "smoke", "mcp", "edit-ops", "compound", "codecs", "frames", "export", "ui", "audio", "color-tts", "verify", "writes", "vision", "review", "jobs", "ui-browser", "realmedia", "launchers"]
  .map((n) => `tests/${n}.ts`);

// a suite still running after this many seconds has hung: it fails and its process tree is killed (no retry). CLAUDE.md says how it was set.
let timeoutS = 1200, concurrency = 1;
const args: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--parallel") concurrency = Math.max(2, Math.min(4, Math.floor((availableParallelism?.() ?? 4) / 2)));
  else if (a === "-j" && process.argv[i + 1]) concurrency = Math.max(1, Number(process.argv[++i]) || 1);
  else if (a.startsWith("-j=")) concurrency = Math.max(1, Number(a.slice(3)) || 1);
  else if (a === "--timeout" && process.argv[i + 1]) timeoutS = Number(process.argv[++i]);
  else args.push(a);
}
const suites = args.length ? args : SUITES;
if (!(timeoutS > 0)) { console.error("--timeout takes a number of seconds above 0"); process.exit(2); }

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

/** Run suite `s` (its output passed through live, or buffered when `buffer`); one that is still running after `timeoutS` is a failure, and its whole tree is killed. */
function runSuite(s: string, buffer: boolean) {
  const t0 = performance.now();
  return new Promise<{ fail?: string; out: string; err: string; secs: number }>((done) => {
    const ch = spawn(process.execPath, ["--no-install", s], { cwd: root, stdio: buffer ? ["ignore", "pipe", "pipe"] : "inherit" });
    let out = "", err = "", timedOut = false;
    ch.stdout?.on("data", (d) => (out += d));
    ch.stderr?.on("data", (d) => (err += d));
    const timer = setTimeout(() => { timedOut = true; if (ch.pid !== undefined) killTree(ch.pid); }, timeoutS * 1000);
    const end = (fail?: string) => { clearTimeout(timer); done({ fail, out, err, secs: (performance.now() - t0) / 1000 }); };
    ch.once("error", (e) => end(`${s} (${e.message})`));
    ch.once("close", (status, signal) => end(timedOut ? `${s} (timed out after ${timeoutS}s: it and its child processes were killed)`
      : status !== 0 ? `${s} (${status === null ? `signal ${signal ?? "?"}` : `exit ${status}`})` : undefined));
  });
}

const failed: string[] = [];
let slowest = { s: "", secs: 0 }, next = 0;
const worker = async () => {
  for (let i = next++; i < suites.length; i = next++) {
    const r = await runSuite(suites[i], concurrency > 1);
    if (r.out) process.stdout.write(r.out);
    if (r.err) process.stderr.write(r.err);
    if (r.fail) { failed.push(r.fail); if (r.fail.includes("timed out")) console.error(`\nFAIL ${r.fail}`); }
    if (r.secs > slowest.secs) slowest = { s: suites[i], secs: r.secs };
  }
};
await Promise.all(Array.from({ length: Math.min(concurrency, suites.length) }, worker));
if (failed.length) console.error(`\n${failed.length} of ${suites.length} suites failed:\n${failed.map((f) => `  ${f}`).join("\n")}`);
else console.log(`\nall ${suites.length} suites passed (slowest: ${slowest.s} in ${slowest.secs.toFixed(0)}s)`);
process.exit(failed.length ? 1 : 0);
