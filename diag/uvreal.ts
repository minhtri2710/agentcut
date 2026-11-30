// Windows probe with the real uv: a server (this runtime, children not detached, as spawnChild on Windows) starts `uv run python` with piped
// stdio as vision-py.ts does; python starts a child of its own and either leaves on its stdin's end ("watch") or ignores it ("deaf").
// The server is killed outright; which of uv, python and python's child are still alive afterwards?
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "uvreal-"));
const py = join(tmp, "h.py"), server = join(tmp, "server.ts");
writeFileSync(py, `import os, sys, subprocess, time
log = open(sys.argv[1], "a", buffering=1)
c = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
log.write(f"python {os.getpid()} ppid {os.getppid()} child {c.pid}\\n")
if sys.argv[2] == "watch":
    sys.stdin.buffer.read()
    log.write("eof\\n")
    c.kill()
    sys.exit(0)
time.sleep(60)
`);
writeFileSync(server, `import { spawn } from "node:child_process";
const uv = spawn("uv", ["run", "--no-project", "python", ${JSON.stringify(py)}, process.argv[2], process.argv[3]], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
console.log(JSON.stringify({ server: process.pid, uv: uv.pid }));
setInterval(() => {}, 1000);
`);
const table = () => (process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }"], { encoding: "utf8" })
  : spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })).stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 3).map(([a, b, n]) => ({ pid: +a, ppid: +b, name: n }));
const under = (root: number) => { const t = table(), out = [root]; for (let i = 0; i < out.length; i++) for (const r of t) if (r.ppid === out[i] && !out.includes(r.pid)) out.push(r.pid); return t.filter((r) => out.includes(r.pid)); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
console.log("uv:", spawnSync("uv", ["--version"], { encoding: "utf8" }).stdout.trim(), "python:", spawnSync("uv", ["run", "--no-project", "python", "--version"], { encoding: "utf8" }).stdout.trim());
for (const mode of ["watch", "deaf"]) {
  const log = join(tmp, `log-${mode}.txt`);
  console.log(`\n=== real uv, python ${mode}`);
  const s = spawn(process.execPath, [server, log, mode], { stdio: ["ignore", "pipe", "inherit"] });
  let head = ""; s.stdout.on("data", (d) => (head += d));
  for (let i = 0; i < 300 && !(existsSync(log) && readFileSync(log, "utf8").includes("child")); i++) await sleep(100);
  const ids = JSON.parse(head.split("\n")[0] || "{}"), tree = under(s.pid!);
  const m = /python (\d+) ppid (\d+) child (\d+)/.exec(existsSync(log) ? readFileSync(log, "utf8") : "");
  const named = { server: s.pid, uv: ids.uv, python: m ? +m[1] : null, pythonParent: m ? +m[2] : null, pythonChild: m ? +m[3] : null };
  console.log("started:", JSON.stringify(named), "tree:", JSON.stringify(tree));
  const pids = [...new Set([...tree.map((r) => r.pid), ...[named.uv, named.python, named.pythonChild].filter((p): p is number => !!p)])];
  s.kill("SIGKILL");
  for (let t = 1; t <= 5; t++) { await sleep(1000); console.log(`${t} s after killing the server: alive`, JSON.stringify(Object.fromEntries(Object.entries(named).filter(([k, p]) => k !== "pythonParent" && p && alive(p as number)))), "others", JSON.stringify(pids.filter((p) => alive(p) && !Object.values(named).includes(p)))); }
  console.log("python log:\n" + (existsSync(log) ? readFileSync(log, "utf8") : "(none)"));
  for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {}
}
