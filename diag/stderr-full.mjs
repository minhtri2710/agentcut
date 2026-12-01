// Diagnostic only (not for merge): does a stderr write to a full pipe nobody reads block the process on Windows?
// parent: node diag/stderr-full.mjs <runtime>    child: <runtime> diag/stderr-full.mjs child <mode>
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
const [, self, role, mode] = process.argv;
if (role === "child") {
  const t0 = Date.now(), mark = (s) => writeSync(1, `${s} ${Date.now() - t0}ms\n`);
  setTimeout(() => { mark("timer fired"); process.exit(0); }, 3000); // armed before the write: it fires only if the event loop runs
  if (mode === "listener") process.stderr.on("error", () => {});
  mark("before write");
  process.stderr.write("x".repeat(4 << 20) + "\n");
  mark("after write");
} else {
  const rt = role;
  for (const m of ["plain", "listener"]) {
    const ch = spawn(rt, [self, "child", m], { stdio: ["ignore", "pipe", "pipe"] }); // stderr is never read
    let out = "";
    ch.stdout.on("data", (d) => { out += d; });
    const done = await new Promise((r) => { const t = setTimeout(() => r("STILL RUNNING at 15 s"), 15_000); ch.on("exit", (c, s) => { clearTimeout(t); r(`exit ${c} ${s ?? ""}`); }); });
    console.log(`${rt} ${m}: ${done} | ${out.trim().replace(/\n/g, " | ")}`);
    ch.kill("SIGKILL");
  }
}
