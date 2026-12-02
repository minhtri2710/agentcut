// diag: the smoke race "two processes appending events while one trims events.jsonl", repeated; drops are printed by recordEvent (AC_DIAG_FB)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const tmp = mkdtempSync(join(tmpdir(), "diag-fb-")), home = join(tmp, "home"), fbDir = join(home, "feedback"), worker = join(tmp, "w.ts");
mkdirSync(fbDir, { recursive: true });
writeFileSync(worker, `import { existsSync, writeFileSync } from "node:fs";
const [tag, n, dir] = process.argv.slice(2);
const F = await import(${JSON.stringify(resolve(import.meta.dir, "../src/feedback.ts"))});
writeFileSync(dir + "/ready-" + tag, "");
while (!existsSync(dir + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < Number(n); i++) F.recordEvent({ type: "race", id: tag + "-" + i });
`);
const env = { ...process.env, AGENTCUT_HOME: home, AC_DIAG_FB: "1" };
let lost = 0;
for (let round = 1; round <= Number(process.argv[2] ?? 10); round++) {
  const dir = join(tmp, "race"); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir);
  const evFile = join(fbDir, "events.jsonl"), seed = '{"cmd":"seed"}\n';
  writeFileSync(evFile, seed.repeat(Math.ceil(10_000_000 / seed.length)));
  const kids = ["a", "b"].map((tag) => spawn(process.execPath, ["--no-install", worker, tag, "400", dir], { env, stdio: ["ignore", "ignore", "inherit"] }));
  const done = kids.map((k) => new Promise<number | null>((res) => k.on("exit", res)));
  while (!(existsSync(join(dir, "ready-a")) && existsSync(join(dir, "ready-b")))) await new Promise((r) => setTimeout(r, 50));
  writeFileSync(join(dir, "go"), "");
  const codes = await Promise.all(done);
  const ids = new Set(readFileSync(evFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id).filter(Boolean));
  if (ids.size !== 800) lost++;
  console.log(`round ${round}: codes=${codes} kept=${ids.size}`);
}
console.log(`rounds with a lost event: ${lost}`);
