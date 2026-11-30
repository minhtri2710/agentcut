// Windows probe (diag branch only): one compiled fake host, copied under tool names, runs <name>.mjs beside it.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, linkSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const d = mkdtempSync(join(tmpdir(), "fk-")), exe = process.platform === "win32" ? ".exe" : "";
writeFileSync(join(d, "host.ts"), `import { basename, dirname, join } from "node:path"; import { pathToFileURL } from "node:url";
const name = basename(process.execPath).replace(/\\.exe$/i, ""); await import(pathToFileURL(join(dirname(process.execPath), name + ".mjs")).href);`);
let t = Date.now();
const b = spawnSync(process.execPath, ["build", "--compile", join(d, "host.ts"), "--outfile", join(d, "host" + exe)], { encoding: "utf8" });
console.log("compile", b.status, Date.now() - t, "ms", b.stderr.slice(-300));
copyFileSync(join(d, "host" + exe), join(d, "ffmpeg" + exe));
try { linkSync(join(d, "host" + exe), join(d, "sleeper" + exe)); console.log("hardlink ok"); } catch (e: any) { console.log("hardlink", e.code); copyFileSync(join(d, "host" + exe), join(d, "sleeper" + exe)); }
writeFileSync(join(d, "ffmpeg.mjs"), `let s = ""; process.stdin.on("data", (c) => s += c); process.stdin.on("end", () => { console.log(JSON.stringify({ args: process.argv.slice(2), stdin: s, exe: process.execPath })); process.exit(process.argv.includes("fail") ? 4 : 0); });`);
writeFileSync(join(d, "sleeper.mjs"), `console.log("up"); setTimeout(() => {}, 60000);`);
const env = { ...process.env, PATH: d + (process.platform === "win32" ? ";" : ":") + process.env.PATH };
const r = spawnSync("ffmpeg", ["-i", "a b.mp4", "fail"], { input: "hello", encoding: "utf8", env });
console.log("by name:", r.status, r.stdout.trim(), r.error?.message ?? "");
const s = spawn("sleeper", [], { env, stdio: ["pipe", "pipe", "pipe"] });
s.stdout.once("data", () => { t = Date.now(); s.kill(); });
s.on("close", (code, sig) => { console.log("killed sleeper closed after", Date.now() - t, "ms", code, sig); process.exit(0); });
setTimeout(() => { console.log("sleeper did not close in 10 s"); process.exit(1); }, 10000);
