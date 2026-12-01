// Windows: does Win32_Process.ParentProcessId of an orphan keep naming its exited parent, does a new process that reuses that pid then
// look like the orphan's parent, and does CreationDate tell them apart (a child is never older than its real parent)?
import { spawn, spawnSync } from "node:child_process";
const table = () => spawnSync("powershell", ["-NoProfile", "-Command",
  "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))\" }"],
  { encoding: "utf8" }).stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((r) => r.length === 3);
// A starts C detached (outside A's job object, so C outlives A) and exits
const a = spawnSync(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { detached: true, stdio: "ignore" }); c.unref(); console.log(process.pid + " " + c.pid);`], { encoding: "utf8" });
const [aPid, cPid] = a.stdout.trim().split(" ").map(Number);
let t = table(), row = (p) => t.find((r) => +r[0] === p);
console.log(`A ${aPid} alive after exit: ${!!row(aPid)}; C ${row(cPid)?.join(" ")}; C's ParentProcessId is A: ${+row(cPid)?.[1] === aPid}`);
// provoke reuse of A's pid: start short processes until one gets it (bounded)
const t0 = Date.now();
let hit = null, n = 0;
while (!hit && Date.now() - t0 < 240_000) {
  const ps = Array.from({ length: 20 }, () => spawn("cmd", ["/c", "ping -n 3 127.0.0.1 >nul"], { stdio: "ignore", windowsHide: true }));
  n += ps.length;
  if (ps.some((p) => p.pid === aPid)) {
    t = table();
    hit = { reused: row(aPid)?.join(" "), child: row(cPid)?.join(" ") };
  }
  await Promise.all(ps.map((p) => new Promise((r) => p.once("exit", r))));
}
console.log(`spawned ${n} in ${Date.now() - t0} ms; A's pid reused: ${JSON.stringify(hit)}`);
if (hit) {
  const [, , reusedAt] = hit.reused.split(" "), [, cParent, childAt] = hit.child.split(" ");
  console.log(`C still names ${cParent} as parent; the new owner of that pid was created ${reusedAt}, after C (${childAt}): ${reusedAt > childAt}`);
}
// on the runner as it is: live rows whose recorded parent is alive but was created after them (a reused pid)
t = table();
const by = new Map(t.map((r) => [+r[0], r])), reused = t.filter((r) => by.has(+r[1]) && by.get(+r[1])[2] > r[2] && +r[1] !== 0);
console.log(`rows ${t.length}; parent gone ${t.filter((r) => !by.has(+r[1])).length}; parent created after child ${reused.length}`);
for (const r of reused.slice(0, 10)) console.log(`  ${r.join(" ")} <- ${by.get(+r[1]).join(" ")}`);
try { process.kill(cPid); } catch {}
