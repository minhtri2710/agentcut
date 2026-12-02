// diag (not for merge): the smoke row "two processes appending events while one trims events.jsonl: no event is lost", repeated.
// Each round: a fresh AGENTCUT_HOME, events.jsonl seeded over the limit as the row does, two workers released together, 400 events each.
// Prints per round the exit codes, kept count, missing ids, size; the workers' DIAG lines (drops, trims, slow lock waits) pass through stderr.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const rounds = Number(process.argv[2] ?? 20);
const root = mkdtempSync(join(resolve(tmpdir()), "diag-ev-"));
const worker = join(root, "w.ts");
writeFileSync(worker, `import { existsSync, writeFileSync } from "node:fs";
const [tag, n, dir] = process.argv.slice(2);
const F = await import(${JSON.stringify(resolve(import.meta.dir, "../src/feedback.ts"))});
writeFileSync(dir + "/ready-" + tag, "");
while (!existsSync(dir + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < Number(n); i++) F.recordEvent({ type: "race", id: tag + "-" + i });
`);
let lost = 0;
for (let r = 1; r <= rounds; r++) {
  const home = join(root, `home-${r}`), fb = join(home, "feedback"), dir = join(root, `race-${r}`);
  mkdirSync(fb, { recursive: true }); mkdirSync(dir);
  const ev = join(fb, "events.jsonl"), seed = '{"cmd":"seed"}\n';
  writeFileSync(ev, seed.repeat(Math.ceil(10_000_000 / seed.length)));
  const t = performance.now();
  const kids = ["a", "b"].map((tag) => spawn(process.execPath, ["--no-install", worker, tag, "400", dir], { env: { ...process.env, AGENTCUT_HOME: home }, stdio: ["ignore", "ignore", "inherit"] }));
  const done = kids.map((k) => new Promise<number | null>((res) => k.on("exit", res)));
  for (let i = 0; i < 400 && !(existsSync(join(dir, "ready-a")) && existsSync(join(dir, "ready-b"))); i++) await new Promise((res) => setTimeout(res, 50));
  writeFileSync(join(dir, "go"), "");
  const codes = await Promise.all(done);
  const ids = new Set(readFileSync(ev, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id).filter(Boolean));
  const missing = ["a", "b"].flatMap((tag) => Array.from({ length: 400 }, (_, i) => `${tag}-${i}`)).filter((id) => !ids.has(id));
  if (missing.length) lost++;
  console.log(`ROUND ${r} codes=${codes} kept=${ids.size} missing=${JSON.stringify(missing)} size=${statSync(ev).size} ms=${(performance.now() - t).toFixed(0)}`);
}
console.log(`SUMMARY rounds=${rounds} rounds_with_loss=${lost} platform=${process.platform}`);
