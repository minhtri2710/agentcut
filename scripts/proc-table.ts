// The process table scripts/test.ts reads to kill a hung suite's tree. Its own module so tests/launchers.ts can check the real lookup.
import { spawnSync } from "node:child_process";

// the process table is read within this time: a lookup that hangs (ps, PowerShell) must not hold the deadline up, the suite is then killed without its tree
const LOOKUP_MS = 20_000;
// Windows: the start in UTC ms, read for each row as it is listed (so a process that started or ended between two reads cannot get another's start), from
// Process.StartTime: built from the FILETIME, so ToUniversalTime is exact in the hour a DST fall-back repeats. NaN when it cannot be read (the system's
// own processes, one that ended since it was listed)
const WIN_TABLE = "Get-CimInstance Win32_Process | ForEach-Object { try { $t = [DateTimeOffset]::new([Diagnostics.Process]::GetProcessById($_.ProcessId).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } " +
  "catch { $t = 'NaN' }; \"$($_.ProcessId) $($_.ParentProcessId) $t\" }";

/** [pid, parent pid] of every process, read once, plus on Windows its start time in ms (NaN if unknown); undefined when the lookup failed to start, failed or
 *  timed out. POSIX needs no start time: an orphan is re-parented, so a parent pid there is always the live parent. */
export function procTable(): number[][] | undefined {
  const win = process.platform === "win32", opts = { encoding: "utf8" as const, timeout: LOOKUP_MS, killSignal: "SIGKILL" as const };
  const r = win ? spawnSync("powershell", ["-NoProfile", "-Command", WIN_TABLE], opts) : spawnSync("ps", ["-A", "-o", "pid=,ppid="], opts);
  if (r.status !== 0) return undefined;
  return r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/).slice(0, win ? 3 : 2).map(Number)).filter(([pid, ppid]) => pid > 0 && ppid > 0);
}
