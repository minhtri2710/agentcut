// The process table scripts/test.ts reads to kill a hung suite's tree. Its own module so tests/launchers.ts can check the real lookup.
import { spawnSync } from "node:child_process";

// the process table is read within this time: a lookup that hangs (ps, PowerShell) must not hold the deadline up, the suite is then killed without its tree
const LOOKUP_MS = 20_000;
/** [pid, parent pid, start time in ms] of every process, read once; undefined when the lookup failed to start, failed or timed out.
 *  Windows gives the start to the ms, ps (lstart, in the C locale and UTC: local time has no offset, so a clock rollback would reorder starts) to the second; a process with no start time (the system's own) gets 0 */
export function procTable(): number[][] | undefined {
  const win = process.platform === "win32", opts = { encoding: "utf8" as const, timeout: LOOKUP_MS, killSignal: "SIGKILL" as const, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" } };
  const r = win
    ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 })\" }"], opts)
    : spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], opts);
  if (r.status !== 0) return undefined;
  return r.stdout.split(/\r?\n/).map((l) => { const [pid, ppid, ...at] = l.trim().split(/\s+/); return [Number(pid), Number(ppid), win ? Number(at[0]) : Date.parse(`${at.join(" ")} UTC`)]; })
    .filter(([pid, ppid, at]) => pid > 0 && ppid > 0 && Number.isFinite(at));
}
