// Windows probe: the jobs R7 uv row's fake (uv starts the helper, which starts two ffmpeg), under helper-spawn variants; what runs, what the
// helper's stdin is, its stdin events, and who outlives a SIGKILL of uv.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFake, fakePath } from "../tests/fake-bin.ts";

const tmp = mkdtempSync(join(tmpdir(), "uvsplit-"));
const uv = fakePath(join(tmp, "uv"));
writeFake(uv, `import { appendFileSync, fstatSync } from "node:fs";
import { spawn } from "node:child_process";
const L = process.env.PLOG, log = (s) => appendFileSync(L, (process.env.HELPER ? "helper " : "uv ") + process.pid + ": " + s + "\\n");
const v = process.env.VARIANT;
if (!process.env.HELPER) {
  const o = v === "A" ? { stdio: "inherit", detached: true } : v === "B" ? { stdio: "inherit" } : { stdio: ["pipe", "inherit", "inherit"], detached: true };
  const h = spawn(process.execPath, process.argv.slice(2), { ...o, env: { ...process.env, HELPER: "1" } });
  if (v === "C") process.stdin.pipe(h.stdin);
  log("started helper " + h.pid + " variant " + v);
  h.on("exit", (code) => { log("helper exited " + code); process.exit(code ?? 1); });
} else {
  let st = "?"; try { const s = fstatSync(0); st = JSON.stringify({ fifo: s.isFIFO(), file: s.isFile(), chr: s.isCharacterDevice(), sock: s.isSocket(), size: s.size }); } catch (e) { st = "fstat error " + e.message; }
  log("stdin " + st + " isTTY " + process.stdin.isTTY);
  const own = { detached: true };
  const dec = spawn("ffmpeg", ["-v", "error", "-nostdin", "-re", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=25", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { stdio: ["ignore", "pipe", "ignore"], ...own });
  const enc = spawn("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "320x240", "-framerate", "30", "-i", "-", "-c:v", "prores_ks", "-f", "mov", process.env.POUT], { stdio: ["pipe", "ignore", "ignore"], ...own });
  log("dec " + dec.pid + " enc " + enc.pid);
  enc.stdin.on("error", () => {});
  dec.stdout.pipe(enc.stdin);
  for (const ev of ["end", "close", "error"]) process.stdin.on(ev, (e) => { log("stdin " + ev + (e ? " " + e.message : "")); dec.kill("SIGKILL"); enc.kill("SIGKILL"); process.exit(143); });
  process.stdin.resume();
  enc.on("exit", () => { log("enc exited"); process.exit(0); });
}
`);
const table = () => (process.platform === "win32" ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }"], { encoding: "utf8" }) : spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })).stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 3).map(([a, b, n]) => ({ pid: +a, ppid: +b, name: n }));
const under = (root: number) => { const t = table(), out = [root]; for (let i = 0; i < out.length; i++) for (const r of t) if (r.ppid === out[i] && !out.includes(r.pid)) out.push(r.pid); return t.filter((r) => out.includes(r.pid)); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (const variant of ["A", "B", "C"]) {
  const plog = join(tmp, `log-${variant}.txt`), pout = join(tmp, `out-${variant}.mov`);
  console.log(`\n=== variant ${variant}`);
  const ch = spawn(uv, ["run", "helper.py", "{}"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PLOG: plog, POUT: pout, VARIANT: variant } });
  ch.stderr.on("data", (d) => process.stdout.write("uv stderr: " + d));
  await sleep(4000);
  const tree = under(ch.pid!);
  console.log("tree after 4 s:", JSON.stringify(tree), "out bytes:", existsSync(pout) ? statSync(pout).size : "none");
  const logged = existsSync(plog) ? [...readFileSync(plog, "utf8").matchAll(/(?:helper|dec|enc|uv) (\d+)/g)].map((m) => +m[1]) : [];
  const pids = [...new Set([...tree.map((r) => r.pid), ...logged])];
  ch.kill("SIGKILL");
  for (let s = 1; s <= 4; s++) { await sleep(1000); console.log(`${s} s after SIGKILL of uv: alive`, JSON.stringify(pids.filter(alive))); }
  console.log("log:\n" + (existsSync(plog) ? readFileSync(plog, "utf8") : "(none)"));
  for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {}
}
