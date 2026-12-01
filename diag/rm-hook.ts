// Preload: when removing a render tmp dir fails, print the processes alive when the removal began and when it failed, the files left,
// and how long a retry every 50 ms takes to remove it.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const fs = createRequire(import.meta.url)("node:fs");
const orig = fs.rmSync;
export const procs = () => spawnSync("powershell", ["-NoProfile", "-Command",
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'ffmpeg|bun|MsMpEng' } | ForEach-Object { \"$($_.ProcessId) parent=$($_.ParentProcessId) $($_.Name) $($_.CommandLine)\" }"], { encoding: "utf8" }).stdout;
(globalThis as any).__rmCalls = 0;
(globalThis as any).__waits = [];
fs.rmSync = (p: string, o: unknown) => {
  if (!String(p).includes("render-")) return orig(p, o);
  (globalThis as any).__rmCalls++;
  const atStart = process.env.SNAP ? procs() : "(not taken)\n";
  let files: string[] = [];
  try { files = fs.readdirSync(p); } catch {}
  try { return orig(p, o); } catch (e: any) {
    const atFail = procs(), t0 = Date.now();
    let left = "", ok = false;
    while (Date.now() - t0 < 15000) {
      try { orig(p, { recursive: true, force: true }); ok = true; break; } catch (e2: any) { left = `${e2.code} ${e2.path ?? ""}`; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    const ms = Date.now() - t0;
    (globalThis as any).__waits.push(ok ? ms : -1);
    console.log(`RM FAILED ${e.code} ${e.path ?? p}\n  files: ${JSON.stringify(files)}\n  procs when the removal began:\n${atStart}  procs when it failed:\n${atFail}  retry: ${ok ? `removed after ${ms} ms` : `still failing after ${ms} ms: ${left}`}`);
    throw e;
  }
};
