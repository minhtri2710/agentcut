// `bun run test`: every suite of this OS (SUITES) one at a time, in order; a failing suite does not hide the later ones. Exit 1 if any failed, and name them at the end.
// It builds the page first (scripts/build-ui.ts): it is not in git.
// Suite files may be given as arguments (paths) instead; a suite given by path runs on any OS. Each suite's own output is passed through unchanged.
// `--timeout S` or `--timeout=S`: a suite's deadline in seconds.
import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { descendants, procTable } from "./proc-table.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** every suite, in run order. platforms: the only OSes it runs on by default (absent: every OS) */
const SUITES: { name: string; platforms?: NodeJS.Platform[] }[] = [
  { name: "ffmpeg-version" }, { name: "smoke" }, { name: "ingest" }, { name: "portable" }, { name: "mcp" }, { name: "edit-ops" }, { name: "compound" }, { name: "codecs" }, { name: "flash" }, { name: "frames" }, { name: "retained" }, { name: "smooth" }, { name: "export" }, { name: "export-bake" },
  { name: "ui" }, { name: "chat" }, { name: "audio" }, { name: "color-tts" }, { name: "verify" }, { name: "writes" }, { name: "waits" }, { name: "vision" }, { name: "review" }, { name: "jobs" }, { name: "storage" }, { name: "moments" }, { name: "editorial" }, { name: "loop" }, { name: "motion" }, { name: "zoom" }, { name: "pin" }, { name: "pin-track" }, { name: "easing" }, { name: "direction" }, { name: "sound" }, { name: "sounds" }, { name: "compose" },
  { name: "ui-browser", platforms: ["darwin"] }, // real Chrome inside macOS sandbox-exec (tests/chrome.ts); without it the suite fails
  { name: "realmedia", platforms: ["darwin"] }, // macOS `say` with the Vietnamese voice Linh
  { name: "launchers" }, { name: "runner" },
];
// a suite still running after this many seconds has hung: it fails and its process tree is killed (no retry). CLAUDE.md says how it was set.
let timeoutS = 1200;
const args: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--timeout") timeoutS = Number(process.argv[++i]); // no value: NaN, refused below
  else if (process.argv[i].startsWith("--timeout=")) timeoutS = Number(process.argv[i].slice(10)); // "--timeout=": 0, refused below
  else args.push(process.argv[i]);
}
// a timer holds at most 2^31-1 ms: a longer deadline would fire at once
if (!(timeoutS > 0 && timeoutS * 1000 <= 2 ** 31 - 1)) { console.error("--timeout takes a number of seconds above 0 and at most 2147483.647"); process.exit(2); }
const here = SUITES.filter((s) => !s.platforms || s.platforms.includes(process.platform));
if (!args.length && here.length < SUITES.length) console.log(`not run on ${process.platform}: ${SUITES.filter((s) => !here.includes(s)).map((s) => s.name).join(", ")}`);
const suites = args.length ? args : here.map((s) => `tests/${s.name}.ts`);

/** SIGKILL suite `ch` and every process under it, all listed before the first kill (a killed parent's children would be re-parented).
 *  On Windows a process that started before the one it names as parent is not its child: Windows keeps an exited parent's pid as ParentProcessId, and
 *  that pid may since belong to a suite (measured, diag #87), so its old children would be killed with it. A process whose start, or whose parent's,
 *  is unknown is left alone and named in `undated`: so are the suite's children if it exited before the table was read (its pid may be another's by
 *  then). POSIX re-parents an orphan, so every process listed there under a pid is its child as ps read it. A suite that exited during the lookup is
 *  walked when the table lists its pid under this runner: ps read the table while it was there (it was up when the lookup started, so its pid could
 *  not have gone to the lookup's own ps, the only other process the runner starts). A row for that pid under another parent is another process that
 *  took the pid, and a suite gone from the table left nothing under its pid, so then nothing is walked. No clock is read: a wall clock stepped
 *  during the lookup cannot make another process pass for the suite.
 *  shortcut: the tree is read once, before the first kill, so a child started after that read survives; upgrade (read again until no new child) if a
 *  suite is seen leaving one. On Windows a grandchild whose parent has exited is not reached (its parent's pid is gone from the table), as before.
 *  listed: false when the tree could not be listed (only the suite was signalled); failed: the processes a kill was refused for, with why (one already
 *  gone is not one); exited: the suite had ended by itself before the table was read, so it was not killed; children: how many processes listed
 *  under it were killed. */
async function killTree(ch: ChildProcess): Promise<{ listed: boolean; failed: string[]; undated: number[]; exited: boolean; children: number }> {
  const pid = ch.pid!, before = ch.exitCode === null && ch.signalCode === null, t = await procTable(), failed: string[] = [], win = process.platform === "win32";
  // not exited: this process still holds the suite, so its pid is still the suite's (in the table, and for the kill)
  const up = ch.exitCode === null && ch.signalCode === null, start = new Map(t?.rows.map(([p, , at]) => [p, at]));
  if (!up) start.set(pid, NaN);
  // POSIX, the suite gone by now: ps read the table while it was there when it lists the suite's pid under this runner
  const walk = up || win || (before && !!t?.rows.some(([p, pp]) => p === pid && pp === process.pid));
  const { tree, undated } = walk && t ? descendants(pid, t.rows, win, start) : { tree: [], undated: [] }, all = [pid, ...tree];
  const kill = (p: number) => { try { process.kill(p, "SIGKILL"); return true; } catch (e: any) { if (e?.code !== "ESRCH") failed.push(`${p} (${e?.code ?? e})`); return false; } };
  if (up) kill(pid);
  const children = all.slice(1).filter(kill).length;
  t?.release(); // after the kills: until then no listed pid can name another process (Windows)
  return { listed: t !== undefined, failed, undated, exited: !up, children };
}

/** Run suite `s` with its output passed through; one still running after `timeoutS` is a failure, and its whole tree is killed. The failure text, or undefined. */
const runSuite = (s: string) => new Promise<string | undefined>((done) => {
  const ch = spawn(process.execPath, ["--no-install", s], { cwd: root, stdio: "inherit" });
  // killing: the deadline's kill, until it is done; a suite that closes meanwhile is reported after it (the last suite's exit would cut it short)
  let timedOut = false, killing: Promise<void> | undefined, killed = { listed: true, failed: [] as string[], undated: [] as number[], exited: false, children: 0 };
  const timer = setTimeout(() => {
    timedOut = true;
    if (ch.pid === undefined) return;
    killing = killTree(ch).then((k) => {
      killed = k;
      // the suite itself refused the kill: it may never close, so it fails now and the next suite runs
      // shortcut: the surviving suite still holds the stdout/stderr it inherited, so a caller reading them through a pipe (the pre-push hook) waits
      // until that pid, named in the failure, is killed by hand. Upgrade if a suite is ever seen refusing: relay suite output through pipes the runner can close
      if (killed.failed[0]?.startsWith(`${ch.pid} `)) end(timedOutFail());
    });
  }, timeoutS * 1000);
  const end = (fail?: string) => { clearTimeout(timer); done(fail); };
  ch.once("error", (e) => end(`${s} (${e.message})`));
  const left = () => killed.undated.length ? `; these could not be dated, so were left running: ${killed.undated.join(", ")}` : "";
  const how = () => killed.exited ? `it ended by itself after the deadline${killed.children ? "; the child processes listed under it were killed" : ", so nothing was killed"}${killed.failed.length ? `; these could not be killed: ${killed.failed.join(", ")}` : ""}${left()}`
    : killed.failed.length ? `these could not be killed: ${killed.failed.join(", ")}${killed.listed ? left() : "; its child processes could not be listed either"}`
    : !killed.listed ? "it was killed; its child processes could not be listed, so any left running were not"
    : killed.undated.length ? `it and its dated child processes were killed${left()}` : "it and its child processes were killed";
  const timedOutFail = () => `${s} (timed out after ${timeoutS}s: ${how()})`;
  ch.once("close", (status, signal) => {
    if (timedOut) void (killing ?? Promise.resolve()).then(() => end(timedOutFail()));
    else end(status !== 0 ? `${s} (${status === null ? `signal ${signal ?? "?"}` : `exit ${status}`})` : undefined);
  });
});

// the page is not in git: the suites that serve it refuse a stale one (src/ui.ts), also when one is run by its path
await (await import("./build-ui.ts")).writePage();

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
