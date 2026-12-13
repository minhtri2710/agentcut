// The test runner (scripts/test.ts) and the process table it reads to kill a hung suite (scripts/proc-table.ts): a failing suite does not hide the
// later ones, a hung one is cut at its deadline with every process under it, and --timeout is checked. The suites it runs here are stand-ins.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { procTable } from "../scripts/proc-table.ts";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { check, failures, makeTmp, removeTmp, sleep } from "./harness.ts";

const root = resolve(import.meta.dir, "..");
const tmp = makeTmp("runner");

// the test runner: a failing suite does not hide the later ones, the exit code is 1 and the failed suites are named at the end
{
  console.log("test runner");
  const dir = join(tmp, "runner-suites");
  mkdirSync(dir);
  const suite = (name: string, body: string) => { writeFileSync(join(dir, name), body); return join(dir, name); };
  const failA = suite("fail-a.ts", 'console.log("FAIL-A ran"); process.exit(3);\n'), passB = suite("pass-b.ts", 'console.log("PASS-B ran");\n'), failC = suite("fail-c.ts", 'console.log("FAIL-C ran"); process.exit(1);\n');
  const run = (...files: string[]) => spawnSync("bun", ["--no-install", join(root, "scripts/test.ts"), ...files], { cwd: tmp, encoding: "utf8", timeout: 60000 });
  const bad = run(failA, passB, failC), good = run(passB);
  const tail = bad.stderr.slice(bad.stderr.lastIndexOf("suites failed"));
  check("test runner: a failing suite does not stop the later ones; exit 1; the failed suites are named, the passing one is not",
    bad.status === 1 && /FAIL-A ran[\s\S]*PASS-B ran[\s\S]*FAIL-C ran/.test(bad.stdout) && tail.includes("fail-a.ts (exit 3)") && tail.includes("fail-c.ts (exit 1)") && !tail.includes("pass-b.ts"),
    [bad.status, bad.stdout.slice(-200), bad.stderr.slice(-300)]);
  const flags = run(suite("flags.ts", "console.log(`FLAGS ${JSON.stringify(process.execArgv)}`);\n"));
  check("test runner: each suite is started with --no-install", flags.stdout.includes('FLAGS ["--no-install"]'), [flags.status, flags.stdout.slice(-200), flags.stderr.slice(-200)]);
  check("test runner: all suites passing exits 0", good.status === 0 && /all 1 suites passed/.test(good.stdout), [good.status, good.stdout.slice(-200), good.stderr.slice(-200)]);
}

console.log("test runner deadline");
// running: signal 0 reaches it and, on POSIX, it is not a zombie (a killed process its parent has not reaped yet). Self-contained, not the harness's
// isAlive: its source is pasted into a suite this file writes (next.ts), which has no harness
const alive = (pid: number) => { try { process.kill(pid, 0); } catch { return false; }
  return process.platform === "win32" || !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z"); };
{ // a suite that hangs is cut at its deadline: it fails by name with the deadline, it and every process under it are killed, and the next suite still runs
  const d = join(tmp, "runner"), pids = join(d, "pids"), hang = join(d, "hang.ts"), ok = join(d, "ok.ts");
  mkdirSync(d, { recursive: true });
  writeFileSync(hang, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid);
setInterval(() => {}, 1000);
`);
  writeFileSync(ok, `console.log("ok suite ran");\n`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang, ok], { encoding: "utf8", timeout: 30_000 });
  const secs = (performance.now() - t0) / 1000;
  const listed = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  let left = listed.filter(alive);
  for (let i = 0; i < 60 && left.length; i++) { await sleep(50); left = listed.filter(alive); }
  for (const p of left) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite fails at its deadline, named with the deadline; it and its child are killed; the next suite still runs",
    r.status === 1 && secs < 20 && listed.length === 2 && !left.length && r.stderr.includes(hang) && r.stderr.includes("timed out after 2s") && r.stdout.includes("ok suite ran"),
    { status: r.status, signal: r.signal, secs, listed, left, err: r.stderr.slice(-400), out: r.stdout.slice(-200) });
  // a kill that is refused (not a process already gone) is reported by pid, not counted as done: a preload makes every SIGKILL after the suite's own one fail with EPERM
  // refuser(k): a preload under which every SIGKILL from the k-th one on (0: the first) throws EPERM
  const refuser = (k: number) => { const f = join(d, `refuse-${k}.ts`); writeFileSync(f, `const kill = process.kill.bind(process); let n = 0;
process.kill = ((pid: number, sig?: string | number) => { if (sig === "SIGKILL" && n++ >= ${k}) throw Object.assign(new Error("refused"), { code: "EPERM" }); return kill(pid, sig); }) as typeof process.kill;
`); return f; };
  const refuse = refuser(1);
  rmSync(pids, { force: true });
  const rr = spawnSync(process.execPath, ["--no-install", "--preload", refuse, resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 30_000 });
  const two = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  let suiteUp = two.length === 2 && alive(two[0]);
  for (let i = 0; i < 60 && suiteUp; i++) { await sleep(50); suiteUp = alive(two[0]); }
  const childUp = two.length === 2 && alive(two[1]);
  for (const p of two) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite whose child refuses the kill: the suite is killed, and the failure names the child that could not be killed instead of claiming it was",
    rr.status === 1 && two.length === 2 && !suiteUp && childUp && rr.stderr.includes(`could not be killed: ${two[1]} (EPERM)`) && !rr.stderr.includes("child processes were killed"),
    { status: rr.status, two, suiteUp, childUp, err: rr.stderr.slice(-400) });
  // the suite itself refuses the kill: it stays up and never closes, so the runner must not wait for it; it fails by pid and the next suite runs.
  // Output goes to files: a pipe would stay open as long as the refusing suite, which holds it
  // the next suite reports whether the refused one is still up while it runs (on Windows it may go when the runner exits)
  rmSync(pids, { force: true });
  const next = join(d, "next.ts");
  writeFileSync(next, `const pid = Number(require("node:fs").readFileSync(${JSON.stringify(pids)}, "utf8").split(" ")[0]);
const { spawnSync } = require("node:child_process"), alive = ${alive.toString()};
console.log("refused suite up: " + alive(pid));
`);
  const so = join(d, "stuck.out"), se = join(d, "stuck.err"), [fo, fe] = [openSync(so, "w"), openSync(se, "w")], t1 = performance.now();
  const rs = spawnSync(process.execPath, ["--no-install", "--preload", refuser(0), resolve(root, "scripts/test.ts"), "--timeout", "2", hang, next], { stdio: ["ignore", fo, fe], timeout: 30_000 });
  const secs1 = (performance.now() - t1) / 1000;
  closeSync(fo); closeSync(fe);
  const sOut = readFileSync(so, "utf8"), sErr = readFileSync(se, "utf8");
  const stuck = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  for (const p of stuck) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite that refuses its own kill: the runner fails it at the deadline naming its pid, and the next suite runs while it is still up",
    rs.status === 1 && secs1 < 20 && stuck.length === 2 && sErr.includes(`could not be killed: ${stuck[0]} (EPERM)`) && sOut.includes("refused suite up: true"),
    { status: rs.status, signal: rs.signal, secs1, stuck, err: sErr.slice(-400), out: sOut.slice(-200) });
  // --timeout with no value, or a deadline a timer cannot hold (past 2^31-1 ms, which would fire at once), is a usage error and runs nothing
  const usage = [[ok, "--timeout"], ["--timeout", "1e10", ok], ["--timeout", "Infinity", ok], ["--timeout=", ok], ["--timeout=1e10", ok]].map((a) => spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), ...a], { encoding: "utf8", timeout: 30_000 }));
  check("--timeout with no value (--timeout, --timeout=), or past the timer limit (1e10 s, Infinity), is a usage error: exit 2 and no suite runs",
    usage.every((u) => u.status === 2 && !u.stdout.includes("ok suite ran") && u.stderr.includes("--timeout takes")), usage.map((u) => ({ status: u.status, out: u.stdout.slice(-120), err: u.stderr.slice(-160) })));
  // --timeout=N is the deadline, not a suite path
  const eq = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout=30", ok], { encoding: "utf8", timeout: 30_000 });
  check("--timeout=30 sets the deadline: the one suite given runs and passes", eq.status === 0 && eq.stdout.includes("ok suite ran") && /all 1 suites passed/.test(eq.stdout), { status: eq.status, out: eq.stdout.slice(-200), err: eq.stderr.slice(-200) });
  // On Windows a process that started before the suite but names the suite's pid as its parent is not the suite's child: ParentProcessId keeps an
  // exited parent's pid, which a later process may get (diag #87). A stand-in for the process table lists such a decoy, and the suite's real child,
  // under the suite, with their start times. POSIX re-parents an orphan and the table has no start times, so there every process listed under the
  // suite is its child and is killed, the decoy too.
  const win = process.platform === "win32", bin = join(d, "table-bin"), decoyF = join(d, "decoy"), modeF = join(d, "table-mode");
  fakeBin(bin, win ? "powershell" : "ps", `${ARGS}const [suite, child] = fs.readFileSync(${JSON.stringify(pids)}, "utf8").split(" ").map(Number), decoy = Number(fs.readFileSync(${JSON.stringify(decoyF)}, "utf8"));
const undated = fs.readFileSync(${JSON.stringify(modeF)}, "utf8") === "undated", now = Date.now();
console.log([[suite, 1, now - 10000], [child, suite, undated ? NaN : now], [decoy, suite, now - 3600000]].map(([p, pp, t]) => p + " " + pp + (${win} ? " " + t : "")).join("\\n") + (${win} ? "\\nend" : ""));`);
  const runDecoy = async (mode: "dated" | "undated") => {
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(decoyF, String(decoy.pid)); writeFileSync(modeF, mode);
    rmSync(pids, { force: true });
    const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
    const sc = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
    let up = sc.filter(alive);
    for (let i = 0; i < 60 && up.length > (mode === "undated" ? 1 : 0); i++) { await sleep(50); up = sc.filter(alive); }
    const decoyUp = alive(decoy.pid!);
    for (const p of [...sc, decoy.pid!]) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
    return { status: r.status, sc, up, decoyUp, err: r.stderr.slice(-400) };
  };
  const dated = await runDecoy("dated");
  check(win ? "a hung suite is killed with its real child, but not a process that started before it and names its pid as parent (a reused pid)"
    : "a hung suite is killed with every process listed under it (POSIX re-parents an orphan, so the decoy is a child there)",
    dated.status === 1 && dated.sc.length === 2 && !dated.up.length && dated.decoyUp === win && dated.err.includes("timed out after 2s") && dated.err.includes("it and its child processes were killed"), dated);
  if (win) { // only Windows reads start times: a process whose start cannot be read is not killed, and the failure names it
    const und = await runDecoy("undated");
    check("a process listed under a hung suite whose start cannot be read is left alone, and the failure names it as left running",
      und.status === 1 && und.up.length === 1 && und.up[0] === und.sc[1] && und.decoyUp && und.err.includes(`could not be dated, so were left running: ${und.sc[1]}`), und);
  }
  // a suite that ends by itself while the deadline's table lookup still runs: the runner reports only once that kill is done (as the last suite,
  // it must not exit before). The stand-in table answers 1.5 s late, after the suite has exited, and writes `looked` when done. On POSIX a row for
  // the suite's pid whose parent is the runner is the suite as ps read it, so its listed child is its child: that child is killed. A row for that pid
  // under another parent is another process that took the pid: nothing under it is touched, however old it looks (a wall clock stepped back makes a
  // new process look old). On Windows the exited suite's child is not dated against it, so it is left running and named
  const lateRun = async (other: boolean) => {
    const lateBin = join(d, "late-bin"), looked = join(d, "looked"), late = join(d, "late.ts");
    fakeBin(lateBin, win ? "powershell" : "ps", `${ARGS}await new Promise((r) => setTimeout(r, 1500));
const [suite, child, runner] = fs.readFileSync(${JSON.stringify(pids)}, "utf8").split(" ").map(Number), now = Date.now();
const other = fs.existsSync(${JSON.stringify(join(d, "other"))});
console.log([[suite, other ? 1 : runner, now - 10000], [child, suite, now]].map(([p, pp, t]) => p + " " + pp + (${win} ? " " + t : "")).join("\\n") + (${win} ? "\\nend" : ""));
fs.writeFileSync(${JSON.stringify(looked)}, "");
${win ? "setInterval(() => {}, 1000);" : ""}`);
    writeFileSync(late, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid + " " + process.ppid);
setTimeout(() => process.exit(0), 2500);
`);
    rmSync(pids, { force: true }); rmSync(looked, { force: true });
    if (other) writeFileSync(join(d, "other"), ""); else rmSync(join(d, "other"), { force: true });
    const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", late], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${lateBin}${delimiter}${process.env.PATH}` } });
    const doneFirst = existsSync(looked), sc = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number).slice(0, 2) : [];
    let childUp = sc.length === 2 && alive(sc[1]);
    for (let i = 0; i < 60 && childUp && !other && !win; i++) { await sleep(50); childUp = alive(sc[1]); }
    for (const p of sc) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
    return { status: r.status, doneFirst, sc, childUp, err: r.stderr.slice(-400) };
  };
  {
    const l = await lateRun(false);
    check(win ? "a suite that ends by itself during the deadline's table lookup: the runner reports once the lookup is done, says it ended by itself, and leaves its undated child running, named"
      : "a suite that ends by itself during the deadline's table lookup: the runner reports once the lookup is done, says it ended by itself, and kills the child the table listed under it",
      l.status === 1 && l.doneFirst && l.sc.length === 2 && l.err.includes("timed out after 2s") && l.err.includes("ended by itself")
        && (win ? l.childUp && l.err.includes(`could not be dated, so were left running: ${l.sc[1]}`) : !l.childUp && l.err.includes("listed under it were killed")), l);
  }
  if (!win) {
    const l = await lateRun(true);
    check("a suite that ends by itself during the lookup, its pid listed under another parent (another process took it) that looks older than the deadline: nothing under that pid is killed, and no kill is claimed",
      l.status === 1 && l.doneFirst && l.sc.length === 2 && l.childUp && l.err.includes("ended by itself") && !l.err.includes("were killed"), l);
  }
  // the real lookup (ps, or PowerShell on Windows): it lists this process under its parent, and on Windows with its start time; a start of 0 or 1970
  // for every process would pass the stand-in rows yet drop the reused-pid guard. The 10 s bound leaves room for a loaded or scanning runner
  const table = await procTable(), self = table?.rows.find(([p]) => p === process.pid), began = performance.timeOrigin;
  check(win ? "the runner's process table lists this process under its parent, with its real start time" : "the runner's process table lists this process under its parent",
    !!self && self[1] === process.ppid && (!win || (self[2] > began - 10_000 && self[2] <= Date.now())), { self, began, ppid: process.ppid });
  if (win) { // Windows reuses a pid once no handle to its process is left: the lookup holds one to every process it listed until release(), so a pid
    // it listed cannot name another process before the runner's kills. Its PowerShell (a child of this process) is still listed by a second lookup,
    // which adds its own; once released, that second one is gone from a third
    const mine = (t?: { rows: number[][] }) => t?.rows.filter(([, pp]) => pp === process.pid).map(([p]) => p) ?? [];
    const during = await procTable(), first = mine(table), second = mine(during).filter((p) => !first.includes(p));
    during?.release(); table?.release();
    let after = await procTable();
    for (let i = 0; i < 10 && mine(after).some((p) => second.includes(p)); i++) { after?.release(); await sleep(50); after = await procTable(); }
    after?.release();
    check("the Windows process table holds every process it listed until released: its lookup stays up while the table is used and ends on release",
      first.length > 0 && first.every((p) => mine(during).includes(p)) && second.length === 1 && !mine(after).some((p) => second.includes(p)), { first, during: mine(during), after: mine(after) });
  } else table?.release();
}
if (process.platform !== "win32") { // the process table cannot be read (a ps that never returns): the deadline still kills the suite, after the lookup's 20 s bound. POSIX only: Windows reads it with PowerShell
  const d = join(tmp, "runner-ps"), bin = join(d, "bin"), pids = join(d, "pids"), hang = join(d, "hang.ts");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\nexec sleep 3600\n", { mode: 0o755 });
  writeFileSync(hang, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pids)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  const secs = (performance.now() - t0) / 1000, pid = existsSync(pids) ? Number(readFileSync(pids, "utf8")) : 0;
  let up = pid > 0 && alive(pid);
  for (let i = 0; i < 60 && up; i++) { await sleep(50); up = alive(pid); }
  if (up) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite whose process table cannot be read (ps hangs) still fails at its deadline and is killed, within the lookup's bound, and says its child processes were not listed",
    r.status === 1 && secs < 40 && pid > 0 && !up && r.stderr.includes("timed out after 2s") && r.stderr.includes("could not be listed"), { status: r.status, signal: r.signal, secs, pid, up, err: r.stderr.slice(-400) });
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"}  (${tmp})`);
if (!failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
