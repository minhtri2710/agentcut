// Preload: when removing a render tmp dir fails, print what is left in it and which ffmpeg/bun processes are alive at that moment.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const fs = createRequire(import.meta.url)("node:fs");
const orig = fs.rmSync;
export const procs = () => spawnSync("powershell", ["-NoProfile", "-Command",
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'ffmpeg|bun' } | ForEach-Object { \"$($_.ProcessId) parent=$($_.ParentProcessId) $($_.Name) $($_.CommandLine)\" }"], { encoding: "utf8" }).stdout;
(globalThis as any).__rmCalls = 0;
fs.rmSync = (p: string, o: unknown) => {
  if (!String(p).includes("render-")) return orig(p, o);
  (globalThis as any).__rmCalls++;
  let files: string[] = [];
  try { files = fs.readdirSync(p); } catch {}
  try { return orig(p, o); } catch (e: any) {
    console.log(`RM FAILED ${e.code} ${p}\n  files: ${JSON.stringify(files)}\n  pid ${process.pid}, procs:\n${procs()}`);
    throw e;
  }
};
