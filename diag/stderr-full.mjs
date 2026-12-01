// Diagnostic only (not for merge): does a stderr write to a full pipe nobody reads block the process on Windows?
// parent: node diag/stderr-full.mjs <runtime>    child: <runtime> diag/stderr-full.mjs child <mode>
import { spawn } from "node:child_process";
import { readFile, write, writeSync } from "node:fs";
const [, self, role, mode] = process.argv;
if (role === "child") {
  const t0 = Date.now(), mark = (s) => writeSync(1, `${s} ${Date.now() - t0}ms\n`);
  setTimeout(() => { mark("timer fired"); process.exit(0); }, 3000); // armed before the write: it fires only if the event loop runs
  if (mode === "listener") process.stderr.on("error", () => {});
  mark("before write");
  if (mode === "fswrite") { // fs.write on the thread pool, EAGAIN retried, the rest of a partial write sent again; one write in flight
    let buf = Buffer.from("x".repeat(4 << 20) + "\n");
    const go = () => write(2, buf, 0, buf.length, null, (e, n) => {
      if (e) { if (e.code === "EAGAIN") return setTimeout(go, 50); return mark("write error " + e.code); }
      buf = buf.subarray(n); if (buf.length) go(); else mark("write done");
    });
    go();
    readFile(self, (e) => mark("readFile " + (e ? e.code : "ok"))); // the pool still serves other fs calls
  } else process.stderr.write("x".repeat(4 << 20) + "\n");
  mark("after write");
} else {
  const rt = role;
  for (const m of ["plain", "listener", "fswrite"]) {
    const ch = spawn(rt, [self, "child", m], { stdio: ["ignore", "pipe", "pipe"] }); // stderr is never read
    let out = "";
    ch.stdout.on("data", (d) => { out += d; });
    const done = await new Promise((r) => { const t = setTimeout(() => r("STILL RUNNING at 15 s"), 15_000); ch.on("exit", (c, s) => { clearTimeout(t); r(`exit ${c} ${s ?? ""}`); }); });
    console.log(`${rt} ${m}: ${done} | ${out.trim().replace(/\n/g, " | ")}`);
    ch.kill("SIGKILL");
  }
}
