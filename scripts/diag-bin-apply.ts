// diag (not for merge): why `agentcut.exe apply -` prints nothing on Windows (launchers row "[binary] apply - keeps multi-byte text whole across
// stdin chunks"). Builds the binary like tests/launchers.ts, then runs `apply -` with stdin bodies of two sizes, sent whole or split inside a
// multi-byte character, through the binary and through the source CLI. For each: exit code, signal, stdout, stderr, and whether the edit was saved.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(resolve(tmpdir()), "diag-bin-apply-"));
const env = { ...(process.env as Record<string, string>), HOME: join(tmp, "home"), USERPROFILE: join(tmp, "home"), AGENTCUT_AUTHOR: "diag" };
const built = join(tmp, "built");
mkdirSync(built);
for (const f of ["src", "scripts", "package.json", "bun.lock", "tsconfig.json"]) cpSync(join(root, f), join(built, f), { recursive: true });
symlinkSync(join(root, "node_modules"), join(built, "node_modules"), "junction");
const b = spawnSync(process.execPath, ["--no-install", "scripts/build.ts", "--compile"], { cwd: built, encoding: "utf8", timeout: 300_000 });
if (b.status !== 0) throw new Error(`build failed: ${b.stderr.slice(-800)}`);
const launchers: Record<string, string[]> = {
  binary: [join(built, "bin", process.platform === "win32" ? "agentcut.exe" : "agentcut")],
  source: [process.execPath, "--no-install", "--no-env-file", `--config=${join(root, "scripts", "bunfig.empty.toml")}`, join(root, "src", "cli.ts")],
};

const body = (pad: number, id: string) => Buffer.from(JSON.stringify([{ op: "add_clip", track: "text", id, text: "ệ".repeat(20) + "x".repeat(pad), at: 0, duration: 1 }]));
const runOne = (cmd: string[], io: string, data: Buffer, split: boolean) => new Promise<Record<string, unknown>>((done) => {
  const t = performance.now();
  const p = spawn(cmd[0], [...cmd.slice(1), "apply", "-", "-p", io, "--revision", "0"], { cwd: tmp, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "", wrote: string | undefined;
  p.stdout!.on("data", (d) => (out += d)); p.stderr!.on("data", (d) => (err += d));
  p.stdin!.on("error", (e: any) => (wrote = e.code ?? e.message));
  p.on("close", (code, signal) => {
    let saved: unknown;
    try { const j = JSON.parse(readFileSync(join(io, "project.json"), "utf8")); saved = { revision: j.revision, clips: j.tracks.flatMap((t: any) => t.clips.map((c: any) => c.id)), replacement: readFileSync(join(io, "project.json"), "utf8").includes("�") }; }
    catch (e: any) { saved = e.message; }
    done({ code, signal, ms: Math.round(performance.now() - t), stdinError: wrote, out: out.slice(0, 400), err: err.slice(-2500), saved });
  });
  if (split) { const cut = data.indexOf(Buffer.from("ệ")) + 1; p.stdin!.write(data.subarray(0, cut)); setTimeout(() => p.stdin!.end(data.subarray(cut)), 500); }
  else p.stdin!.end(data);
});

let n = 0;
for (const [name, cmd] of Object.entries(launchers)) {
  for (const pad of [10, 70_000, 3_000_000]) {
    for (const split of [false, true]) {
      for (let rep = 0; rep < 2; rep++) {
        const io = join(tmp, `io-${++n}`);
        spawnSync(launchers.source[0], [...launchers.source.slice(1), "init", io, "--preset", "square"], { cwd: tmp, env, encoding: "utf8" });
        const r = await runOne(cmd, io, body(pad, `c${n}`), split);
        console.log(`DIAG ${name} pad=${pad} split=${split} rep=${rep} ${JSON.stringify(r)}`);
      }
    }
  }
}
// the binary reading a file instead of stdin: is it stdin, or apply itself?
{
  const io = join(tmp, "io-file"), f = join(tmp, "ops.json");
  spawnSync(launchers.source[0], [...launchers.source.slice(1), "init", io, "--preset", "square"], { cwd: tmp, env, encoding: "utf8" });
  (await import("node:fs")).writeFileSync(f, body(3_000_000, "cf"));
  const r = spawnSync(launchers.binary[0], ["apply", f, "-p", io, "--revision", "0"], { cwd: tmp, env, encoding: "utf8", maxBuffer: 1 << 26 });
  console.log(`DIAG binary file pad=3000000 ${JSON.stringify({ code: r.status, signal: r.signal, out: r.stdout.slice(0, 400), err: r.stderr.slice(-2500) })}`);
}
