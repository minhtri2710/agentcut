// diag (not for merge): how often renaming a finished temp file onto a file that other processes read or replace fails, with which code,
// and how long a retry takes to succeed. Modes: readers (R readers, 1 writer), writers (W writers), both. Each writer prints JSON stats.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [role, dir, secs] = process.argv.slice(2);
const until = Date.now() + Number(secs ?? 20) * 1000, file = join(dir ?? "", "project.json");
const nap = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (role === "reader") {
  let n = 0; while (Date.now() < until) { try { readFileSync(file); n++; } catch {} }
  console.log(JSON.stringify({ role, n }));
} else if (role === "writer") {
  const codes: Record<string, number> = {}, waits: number[] = []; let n = 0, gaveUp = 0;
  while (Date.now() < until) {
    const tmp = `${file}.part-${process.pid}-${n}`;
    writeFileSync(tmp, JSON.stringify({ n, pad: "x".repeat(4000) }));
    const t0 = performance.now();
    for (let tries = 0; ; tries++) {
      try { renameSync(tmp, file); break; }
      catch (e: any) { codes[e.code] = (codes[e.code] ?? 0) + 1; if (performance.now() - t0 > 10_000) { gaveUp++; break; } nap(1); }
    }
    const w = performance.now() - t0; if (w > 0.5) waits.push(w); n++;
  }
  waits.sort((a, b) => a - b);
  const q = (p: number) => waits.length ? Math.round(waits[Math.min(waits.length - 1, Math.floor(p * waits.length))]) : 0;
  console.log(JSON.stringify({ role, renames: n, failedTries: codes, slowRenames: waits.length, p50: q(0.5), p99: q(0.99), max: q(1), gaveUp }));
} else {
  for (const [mode, R, W] of [["readers", 4, 1], ["writers", 0, 4], ["both", 4, 4]] as const) {
    const d = mkdtempSync(join(tmpdir(), "diag-rename-"));
    writeFileSync(join(d, "project.json"), "{}");
    const kids = [...Array(R).fill("reader"), ...Array(W).fill("writer")].map((r) => spawn(process.execPath, [process.argv[1], r, d, "20"], { stdio: ["ignore", "pipe", "inherit"] }));
    const outs = await Promise.all(kids.map((k) => new Promise<string>((res) => { let o = ""; k.stdout.on("data", (b) => (o += b)); k.on("close", () => res(o.trim())); })));
    console.log(`== ${process.platform} mode=${mode} readers=${R} writers=${W}`); for (const o of outs) console.log(o);
  }
}
