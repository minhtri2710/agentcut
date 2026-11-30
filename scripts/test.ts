// `bun run test`: every suite one at a time by default, or in parallel with `--parallel` / `-j N`; a failing suite does not hide the later ones. Exit 1 if any failed, and name them at the end.
// Suite files may be given as arguments (paths) instead of the default list. Each suite's own output is passed through unchanged (buffered per suite in parallel mode).
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITES = ["ffmpeg-version", "smoke", "mcp", "edit-ops", "compound", "codecs", "frames", "export", "ui", "audio", "color-tts", "verify", "writes", "vision", "review", "jobs", "ui-browser", "realmedia", "launchers"]
  .map((n) => `tests/${n}.ts`);

let concurrency = 1;
const args: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--parallel") concurrency = Math.max(2, Math.min(4, Math.floor((availableParallelism?.() ?? 4) / 2)));
  else if (a === "-j" && process.argv[i + 1]) concurrency = Math.max(1, Number(process.argv[++i]) || 1);
  else if (a.startsWith("-j=")) concurrency = Math.max(1, Number(a.slice(3)) || 1);
  else args.push(a);
}
const suites = args.length ? args : SUITES;

const failed: string[] = [];
if (concurrency <= 1) {
  for (const s of suites) {
    const r = spawnSync(process.execPath, ["--no-install", s], { cwd: root, stdio: "inherit" });
    if (r.status !== 0) failed.push(`${s} (${r.status === null ? `signal ${r.signal ?? "?"}` : `exit ${r.status}`}${r.error ? `: ${r.error.message}` : ""})`);
  }
} else {
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= suites.length) return;
      const s = suites[i];
      const r = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; out: string; err: string; error?: Error }>((done) => {
        const ch = spawn(process.execPath, ["--no-install", s], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        ch.stdout.on("data", (d) => (out += d));
        ch.stderr.on("data", (d) => (err += d));
        ch.once("error", (error) => done({ status: null, signal: null, out, err, error }));
        ch.once("close", (status, signal) => done({ status, signal, out, err }));
      });
      if (r.out) process.stdout.write(r.out);
      if (r.err) process.stderr.write(r.err);
      if (r.status !== 0) failed.push(`${s} (${r.status === null ? `signal ${r.signal ?? "?"}` : `exit ${r.status}`}${r.error ? `: ${r.error.message}` : ""})`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, suites.length) }, worker));
}
if (failed.length) console.error(`\n${failed.length} of ${suites.length} suites failed:\n${failed.map((f) => `  ${f}`).join("\n")}`);
else console.log(`\nall ${suites.length} suites passed`);
process.exit(failed.length ? 1 : 0);
