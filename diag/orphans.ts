// Diagnostic only (never merged): which children outlive a parent that is terminated outright (taskkill /F without /T on Windows,
// SIGKILL elsewhere). `orphans` alone drives every scenario; the other modes are the processes it starts.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const self = process.argv[1]?.endsWith(".ts") ? [process.execPath, process.argv[1]] : [process.execPath];
const [mode, a, b] = process.argv.slice(2);
const start = (args: string[], o: object = {}) => spawn(self[0], [...self.slice(1), ...args], { stdio: "ignore", ...o });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = (f: string) => (existsSync(f) ? Number(readFileSync(f, "utf8")) : 0);
const hold = () => setTimeout(() => {}, 60000);

if (mode === "sleep") { writeFileSync(a, String(process.pid)); hold(); }
else if (mode === "middle") { start(["sleep", a]); writeFileSync(b, String(process.pid)); hold(); } // a libuv parent of the grandchild
else if (mode === "parent") {
  const d = b;
  if (a === "plain") start(["sleep", join(d, "child")]);
  if (a === "detached") start(["sleep", join(d, "child")], { detached: true }).unref();
  if (a === "grand-libuv") start(["middle", join(d, "child"), join(d, "middle")]);
  if (a === "grand-python") spawn(process.platform === "win32" ? "python" : "python3", ["-c", "import subprocess,sys,time; subprocess.Popen(sys.argv[1:]); open(sys.argv[-1]+'.mid','w').write(str(__import__('os').getpid())); time.sleep(60)", ...self, "sleep", join(d, "child")], { stdio: "ignore" });
  writeFileSync(join(d, "parent"), String(process.pid));
  hold();
} else {
  for (const sc of ["plain", "detached", "grand-libuv", "grand-python"]) {
    const d = mkdtempSync(join(tmpdir(), `orph-${sc}-`));
    const p = start(["parent", sc, d]);
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && !(pidOf(join(d, "child")) && pidOf(join(d, "parent")))) await new Promise((r) => setTimeout(r, 50));
    const child = pidOf(join(d, "child")), mid = pidOf(join(d, "middle")) || pidOf(join(d, "child.mid"));
    if (process.platform === "win32") spawnSync("taskkill", ["/F", "/PID", String(p.pid)], { stdio: "ignore" }); else p.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1500));
    console.log(`${sc}: parent=${alive(p.pid!)} middle=${mid ? alive(mid) : "-"} child=${child ? alive(child) : "never started"}`);
    for (const x of [child, mid]) if (x && alive(x)) { if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(x)], { stdio: "ignore" }); else process.kill(x, "SIGKILL"); }
  }
  process.exit(0);
}
