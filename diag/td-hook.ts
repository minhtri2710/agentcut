// Preload: when a suite's final removal of its temp root fails, print what still exists, which files cannot be deleted one by one,
// every process that could hold them (with parent, start time and command line), handle.exe's answer for the dir, and how long a
// retry every 50 ms takes. The original error is rethrown, so the suite fails as it does today.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const fs = createRequire(import.meta.url)("node:fs");
const orig = fs.rmSync;
const procs = () => spawnSync("powershell", ["-NoProfile", "-Command",
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'ffmpeg|bun|node|python|uv|devin|piper|whisper' } | ForEach-Object { \"$($_.ProcessId) parent=$($_.ParentProcessId) $($_.CreationDate.ToString('HH:mm:ss.fff')) $($_.Name) $($_.CommandLine)\" }"], { encoding: "utf8" }).stdout;
const walk = (d: string): string[] => { try { return fs.readdirSync(d, { withFileTypes: true }).flatMap((e: any) => e.isDirectory() ? [join(d, e.name) + "\\", ...walk(join(d, e.name))] : [join(d, e.name)]); } catch { return []; } };
fs.rmSync = (p: string, o: unknown) => {
  if (!/agentcut-[a-z-]+-[A-Za-z0-9]{6}$/.test(String(p))) return orig(p, o);
  try { return orig(p, o); } catch (e: any) {
    const atFail = procs(), left = walk(p);
    const handle = spawnSync("handle.exe", ["-accepteula", "-nobanner", p], { encoding: "utf8" });
    const locked = left.filter((f) => !f.endsWith("\\")).flatMap((f) => { try { fs.unlinkSync(f); return []; } catch (e2: any) { return [`${e2.code} ${f}`]; } });
    const t0 = Date.now();
    let ok = false, last = "";
    while (Date.now() - t0 < 15000) {
      try { orig(p, { recursive: true, force: true }); ok = true; break; } catch (e3: any) { last = `${e3.code} ${e3.path ?? ""}`; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    console.log(`TEARDOWN RM FAILED ${e.code} ${e.path ?? p} at ${new Date().toISOString()}\n  left (${left.length}): ${JSON.stringify(left.slice(0, 40))}\n  not deletable one by one: ${JSON.stringify(locked)}\n  processes:\n${atFail}  handle.exe: ${handle.error ? `not run (${handle.error.message})` : handle.stdout.trim() || "(nothing)"}\n  retry: ${ok ? `removed after ${Date.now() - t0} ms` : `still failing after 15 s: ${last}`}`);
    throw e;
  }
};
