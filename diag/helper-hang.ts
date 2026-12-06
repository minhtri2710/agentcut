// DIAG (do not merge): tests/jobs.ts "helper exits normally (code 1, KeyError)" hung once on Windows (diag #138 round 12, 1 of 72 runs):
// killed by the 15 s guard, empty stderr. Runs the same bogus job N times. Odd runs as the row does; even runs through a wrapper that
// prints a marker at start and arms faulthandler.dump_traceback_later, so a hang shows where every Python thread is. On any run still
// alive after 12 s, the python process's children and threads (state, wait reason) are listed before the kill.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VISION_PY } from "../src/vision-py.ts";

const N = Number(process.argv[2] ?? 400), tmp = mkdtempSync(join(tmpdir(), "hh-"));
const file = join(tmp, "helper.py"), wrap = join(tmp, "wrap.py");
writeFileSync(file, VISION_PY);
writeFileSync(wrap, `import faulthandler, runpy, sys
sys.stderr.write("W0 started\\n"); sys.stderr.flush()
faulthandler.dump_traceback_later(8, exit=False)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`);
const win = process.platform === "win32";
const probe = (pid: number) => win ? spawnSync("powershell", ["-NoProfile", "-Command",
  `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | Select-Object ProcessId,Name,CommandLine | Format-List | Out-String -Width 300; Get-CimInstance Win32_Thread -Filter "ProcessHandle='${pid}'" | Select-Object Handle,ThreadState,ThreadWaitReason,UserModeTime,KernelModeTime | Format-Table | Out-String -Width 200`], { encoding: "utf8" }).stdout : "";
const run = (args: string[]) => new Promise<{ code: number | null; signal: string | null; ms: number; stderr: string; probe: string }>((res) => {
  const t = performance.now(), ch = spawn("python3", ["-I", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "", info = ""; ch.stderr!.on("data", (d) => (stderr += d));
  const look = setTimeout(() => { info = probe(ch.pid!); }, 12_000);
  const guard = setTimeout(() => ch.kill("SIGKILL"), 15_000);
  ch.on("exit", (code, signal) => { clearTimeout(look); clearTimeout(guard); setTimeout(() => res({ code, signal, ms: performance.now() - t, stderr, probe: info }), 100); });
});
console.log(`python: ${spawnSync("python3", ["--version"], { encoding: "utf8" }).stdout.trim()} at ${spawnSync(win ? "where" : "which", ["python3"], { encoding: "utf8" }).stdout.trim()}`);
const tally: Record<string, number> = {};
for (let i = 1; i <= N; i++) {
  const wrapped = i % 2 === 0, r = await run(wrapped ? [wrap, file, '{"cmd":"bogus"}'] : [file, '{"cmd":"bogus"}']);
  const ok = r.code === 1 && r.signal === null && /KeyError/.test(r.stderr), key = `${wrapped ? "wrapped" : "plain"} ${ok ? "ok" : "BAD"}`;
  tally[key] = (tally[key] ?? 0) + 1;
  if (!ok || r.ms > 5000) console.log(`HH run ${i} ${key} ${JSON.stringify({ code: r.code, signal: r.signal, ms: Math.round(r.ms) })}\n--- stderr ---\n${r.stderr}\n--- probe ---\n${r.probe}`);
  if (i % 50 === 0) console.log(`HH progress ${i} ${JSON.stringify(tally)}`);
}
console.log(`HH done ${JSON.stringify(tally)}`);
