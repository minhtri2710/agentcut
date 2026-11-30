// Windows probe: ffmpeg on PATH is a shim (Chocolatey) that starts the real ffmpeg.exe. When the shim is killed mid-encode, how long does the
// real ffmpeg live, and what is left of its output? Three stops: AgentCut's terminate() (stdin end, then kill), a kill with the pipe kept open,
// and vision-py's stop from python (kill, then os._exit).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "shim-"));
const table = () => (process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $($_.ExecutablePath)\" }"], { encoding: "utf8" })
  : spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })).stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 3).map(([a, b, n, ...p]) => ({ pid: +a, ppid: +b, name: n, path: p.join(" ") }));
const under = (root: number) => { const t = table(), out = [root]; for (let i = 0; i < out.length; i++) for (const r of t) if (r.ppid === out[i] && !out.includes(r.pid)) out.push(r.pid); return t.filter((r) => out.includes(r.pid) && r.pid !== root); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const size = (f: string) => (existsSync(f) ? statSync(f).size : "none");
console.log("where ffmpeg:", spawnSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], { encoding: "utf8" }).stdout.trim());
async function watch(label: string, real: number[], out: string) {
  const t0 = performance.now();
  let gone = -1;
  for (let i = 0; i < 300; i++) { if (!real.some(alive)) { gone = (performance.now() - t0) / 1000; break; } await sleep(100); }
  console.log(`${label}: real ffmpeg ${JSON.stringify(real)} ${gone < 0 ? "STILL ALIVE after 30 s" : `gone ${gone.toFixed(1)} s after the stop`}; output ${size(out)} bytes`);
  for (const p of real) try { process.kill(p, "SIGKILL"); } catch {}
}
const encArgs = (out: string) => ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "320x240", "-framerate", "30", "-i", "-", "-c:v", "libx264", "-f", "mp4", out];
for (const how of ["terminate", "kill-pipe-open"]) {
  const out = join(tmp, `enc-${how}.mp4`);
  const ch = spawn("ffmpeg", encArgs(out), { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  ch.stdin.on("error", () => {});
  const frame = Buffer.alloc(320 * 240 * 4, 128);
  const feed = setInterval(() => ch.stdin.writable && ch.stdin.write(frame), 33);
  await sleep(3000);
  const kids = under(ch.pid!);
  console.log(`\n=== Bun encoder, stop by ${how}: shim ${ch.pid}, under it ${JSON.stringify(kids.map((k) => `${k.pid} ${k.name} ${k.path}`))}, output so far ${size(out)}`);
  clearInterval(feed);
  if (how === "terminate") ch.stdin.end();
  ch.kill();
  await watch(`Bun encoder, ${how}`, kids.filter((k) => k.name.toLowerCase().startsWith("ffmpeg")).map((k) => k.pid), out);
  ch.stdin.destroy();
}
// vision-py's stop: python starts a decoder and an encoder (a pipe between them through python), kills both, os._exit
const py = join(tmp, "stop.py"), out = join(tmp, "enc-python.mov"), pids = join(tmp, "pids");
writeFileSync(py, `import os, subprocess, sys, threading, time
dec = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=30", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], stdout=subprocess.PIPE)
enc = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "320x240", "-framerate", "30", "-i", "-", "-c:v", "prores_ks", "-f", "mov", sys.argv[1]], stdin=subprocess.PIPE)
def pump():
    try:
        while True:
            b = dec.stdout.read(65536)
            if not b: break
            enc.stdin.write(b)
    except Exception: pass
threading.Thread(target=pump, daemon=True).start()
open(sys.argv[2], "w").write(f"{os.getpid()} {dec.pid} {enc.pid}")
time.sleep(3)
for p in (dec, enc): p.kill()
for p in (dec, enc): p.wait()
os._exit(143)
`);
const p = spawn(process.platform === "win32" ? "python" : "python3", [py, out, pids], { stdio: "inherit" });
await sleep(2500);
const kids = under(p.pid!);
console.log(`\n=== python (vision-py stop): under python ${JSON.stringify(kids.map((k) => `${k.pid}<-${k.ppid} ${k.name} ${k.path}`))}`);
await new Promise((r) => p.once("exit", r));
const shims = new Set((existsSync(pids) ? (await import("node:fs")).readFileSync(pids, "utf8").split(" ").slice(1).map(Number) : []));
await watch("python kill + os._exit", kids.map((k) => k.pid).filter((x) => !shims.has(x) && kids.find((k) => k.pid === x)?.name.toLowerCase().startsWith("ffmpeg")), out);
