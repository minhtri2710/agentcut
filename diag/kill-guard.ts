// DIAG (do not merge): before every process.kill of this test process, read the target's name, start and parent (one WMI query);
// a target that started before this test process cannot be one of its children, so the kill is refused and logged ("KILL REFUSED-OLD").
// Hypothesis: tree() trusts ParentProcessId, which Windows never clears; a server pid reused from a long-dead process (smss, a session's
// init) makes csrss/wininit look like the server's children, and TerminateProcess of a critical process stops the machine.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const log = process.env.KILL_LOG ?? "kill-log.txt";
const born = Date.now();
const orig = process.kill.bind(process);
const info = (pid: number) => {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.Name + '|' + ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() + '|' + $p.ParentProcessId }`], { encoding: "utf8" });
  const [name = "none", start = "0", ppid = "?"] = (r.stdout ?? "").trim().split("|");
  return { name, start: Number(start), ppid };
};
(process as any).kill = (pid: number, sig?: string | number) => {
  if (sig === 0 || process.platform !== "win32") return orig(pid, sig as any);
  const t = info(Math.abs(pid));
  const at = new Error().stack?.split("\n").find((l) => /jobs\.ts:\d+/.test(l))?.trim().replace(/^at /, "") ?? "?";
  const old = t.start > 0 && t.start < born;
  appendFileSync(log, `KILL${old ? " REFUSED-OLD" : ""} pid=${pid} sig=${sig ?? "SIGTERM"} name=${t.name} ppid=${t.ppid} age=${t.start ? Math.round((Date.now() - t.start) / 1000) : "?"}s at=${at}\n`);
  if (old) return true;
  return orig(pid, sig as any);
};
