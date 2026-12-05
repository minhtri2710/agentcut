// The process table scripts/test.ts reads to kill a hung suite's tree. Its own module so tests/launchers.ts can check the real lookup.
import { spawn } from "node:child_process";

// the process table is read within this time: a lookup that hangs (ps, PowerShell) must not hold the deadline up, the suite is then killed without its tree
const LOOKUP_MS = 20_000;
const ms = (p: string) => `[DateTimeOffset]::new(${p}.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`;
// Windows: a handle is opened to every process first and held until release() ends the lookup (at most 60 s), so no listed pid can go to another
// process before the caller has killed what it chose (Windows reuses a pid only once every handle to its process is closed); a row's start is read from that same process.
// A process with no handle (the system's own, one started after the handles were taken) gets start NaN. Process.StartTime is built from the
// FILETIME, so ToUniversalTime is exact in the hour a DST fall-back repeats
const WIN_TABLE = `$ps = [Diagnostics.Process]::GetProcesses(); $s = @{}; foreach ($p in $ps) { try { $null = $p.Handle; $s[$p.Id] = ${ms("$p")} } catch { $s[$p.Id] = 'NaN' } }; ` +
  "Get-CimInstance Win32_Process | ForEach-Object { $t = $s[[int]$_.ProcessId]; if ($null -eq $t) { $t = 'NaN' }; [Console]::Out.WriteLine(\"$($_.ProcessId) $($_.ParentProcessId) $t\") }; " +
  "[Console]::Out.WriteLine('end'); [Console]::Out.Flush(); Start-Sleep -Seconds 60";

/** The processes under `pid` in `rows` ([pid, parent pid, start ms]), each after its parent. On Windows (`dated`) a row that started before the pid
 *  it names as parent is not its child: Windows keeps an exited parent's pid as ParentProcessId and gives that pid to a later process (diag #87; in
 *  diag #138 an MCP server under test inherited csrss and winlogon this way, and killing them stopped the CI runner). A row whose start, or whose
 *  parent's, is unknown is in `undated` and not walked. POSIX re-parents an orphan, so there every row under a pid is its child. `start` gives each
 *  pid's start (NaN: unknown); by default the table's. */
export function descendants(pid: number, rows: number[][], dated: boolean, start = new Map(rows.map(([p, , t]) => [p, t]))): { tree: number[]; undated: number[] } {
  const seen = new Set([pid]), tree: number[] = [], undated: number[] = [];
  for (let i = -1; i < tree.length; i++) {
    const parent = i < 0 ? pid : tree[i], since = start.get(parent) ?? NaN;
    for (const [c, p, at] of rows) {
      if (p !== parent || seen.has(c)) continue;
      seen.add(c);
      if (!dated) tree.push(c);
      else if (!Number.isFinite(at) || !Number.isFinite(since)) undated.push(c); // maybe an older process under a reused pid, maybe a child (a cut-off row has no start)
      else if (at >= since) tree.push(c);
    }
  }
  return { tree, undated };
}

/** rows: [pid, parent pid] of every process, read once, plus on Windows its start time in ms (NaN if unknown); on Windows every dated pid stays that
 *  process's until release(). undefined when the lookup failed to start, failed or timed out. POSIX needs no start time: an orphan is re-parented, so
 *  a parent pid there is always the live parent. shortcut: POSIX does not pin pids, so a listed process that exits before the caller's kill may hand
 *  its pid to another; upgrade if a suite is ever seen leaving short-lived children at its deadline. */
export function procTable(): Promise<{ rows: number[][]; release: () => void } | undefined> {
  const win = process.platform === "win32";
  const ch = spawn(win ? "powershell" : "ps", win ? ["-NoProfile", "-Command", WIN_TABLE] : ["-A", "-o", "pid=,ppid="], { stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((done) => {
    let out = "";
    const timer = setTimeout(() => { ch.kill("SIGKILL"); done(undefined); }, LOOKUP_MS);
    const finish = () => {
      clearTimeout(timer);
      const rows = out.split(/\r?\n/).map((l) => l.trim().split(/\s+/).slice(0, win ? 3 : 2).map(Number)).filter(([pid, ppid]) => pid > 0 && ppid > 0);
      done({ rows, release: () => ch.kill("SIGKILL") });
    };
    ch.stdout!.setEncoding("utf8").on("data", (b: string) => { out += b; if (win && /(^|\n)end\r?\n/.test(out)) finish(); });
    ch.once("error", () => { clearTimeout(timer); done(undefined); });
    ch.once("close", (code) => { if (!win && code === 0) finish(); else { clearTimeout(timer); done(undefined); } }); // after finish: no effect
  });
}

