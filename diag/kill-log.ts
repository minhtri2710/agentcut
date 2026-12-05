// DIAG (do not merge): log the name of every process this test process kills; refuse to kill the runner's own processes.
// Windows reuses pids quickly, so a kill by a pid recorded earlier can reach a process the test never started.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const log = process.env.KILL_LOG ?? "kill-log.txt";
const orig = process.kill.bind(process);
const foreign = /^(Runner\.|conhost|bash|sh|powershell|pwsh|cmd|node|git|svchost|explorer|MsMpEng|provisioner|hosted-compute)/i;
const nameOf = (pid: number) => {
  const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
  const m = /^"([^"]+)","(\d+)"/m.exec(r.stdout ?? "");
  return m ? m[1] : "none";
};
(process as any).kill = (pid: number, sig?: string | number) => {
  if (sig === 0) return orig(pid, 0);
  const name = nameOf(Math.abs(pid));
  const at = new Error().stack?.split("\n").find((l) => /jobs\.ts:\d+/.test(l))?.trim() ?? "?";
  const refused = foreign.test(name);
  appendFileSync(log, `KILL${refused ? " REFUSED" : ""} pid=${pid} sig=${sig ?? "SIGTERM"} name=${name} at=${at}\n`);
  if (refused) return true;
  return orig(pid, sig as any);
};
