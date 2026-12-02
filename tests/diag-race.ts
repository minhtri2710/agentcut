// DIAG, no-merge branch: repeat the race rows (smoke events append/trim; jobs lock count, stale-lock reclaim, crashed reclaimer) DIAG_N times
// and print, per round, what each row asserts plus the cause of any loss: dropped events with their error and wait, trim time, worker exit codes and stderr.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const N = Number(process.env.DIAG_N ?? 30), tmp = mkdtempSync(join(tmpdir(), "agentcut-diag-")), src = resolve(import.meta.dir, "../src");
const proc = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; err: string; out: string }>((res) => {
  const c = spawn(process.execPath, ["--no-install", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "", out = "";
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
  c.on("close", (code) => res({ code, err, out }));
});
const fails: Record<string, number> = {};
const row = (name: string, ok: boolean, detail: unknown) => { if (!ok) fails[name] = (fails[name] ?? 0) + 1; console.log(`${ok ? "ok  " : "FAIL"} ${name} ${JSON.stringify(detail)}`); };

const fbWorker = join(tmp, "fb-worker.ts");
writeFileSync(fbWorker, `import { existsSync, writeFileSync } from "node:fs";
const [tag, n, dir] = process.argv.slice(2);
const F = await import(${JSON.stringify(join(src, "feedback.ts"))});
writeFileSync(dir + "/ready-" + tag, "");
while (!existsSync(dir + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < Number(n); i++) F.recordEvent({ type: "race", id: tag + "-" + i });
`);
const lockWorker = resolve(import.meta.dir, "lock-worker.ts");
const deadPid = async () => Number((await proc(["-e", "process.stdout.write(String(process.pid))"])).out);

for (let r = 1; r <= N; r++) {
  console.log(`--- round ${r}`);
  { // smoke: two processes append 400 events each while the first append trims a 10 MB events.jsonl
    const home = join(tmp, `home-${r}`), fb = join(home, "feedback"), race = join(tmp, `race-${r}`);
    mkdirSync(fb, { recursive: true }); mkdirSync(race);
    const ev = join(fb, "events.jsonl"), seed = '{"cmd":"seed"}\n';
    writeFileSync(ev, seed.repeat(Math.ceil(10_000_000 / seed.length)));
    const kids = ["a", "b"].map((t) => proc([fbWorker, t, "400", race], { AGENTCUT_HOME: home, AGENTCUT_DIAG: "1" }));
    for (let i = 0; i < 400 && !(existsSync(join(race, "ready-a")) && existsSync(join(race, "ready-b"))); i++) await new Promise((res) => setTimeout(res, 50));
    writeFileSync(join(race, "go"), "");
    const res = await Promise.all(kids);
    const ids = new Set(readFileSync(ev, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id).filter(Boolean));
    const lines = res.flatMap((x, i) => x.err.split("\n").filter(Boolean).map((l) => `${"ab"[i]}: ${l}`));
    row("events append/trim: no event lost", res.every((x) => x.code === 0) && ids.size === 800, { codes: res.map((x) => x.code), kept: ids.size, diag: lines.slice(0, 12) });
  }
  { // jobs: 8 x 40 locked increments; a stale lock (SIGKILLed holder) reclaimed by 8; a crashed reclaimer's token
    const D = join(tmp, `lock1-${r}`); mkdirSync(D); writeFileSync(join(D, "counter"), "0");
    const a = await Promise.all(Array.from({ length: 8 }, () => proc([lockWorker, "count", D, "40"])));
    const errs = (xs: { code: number | null; err: string }[]) => xs.filter((x) => x.code !== 0).map((x) => `${x.code}: ${x.err.trim().split("\n").slice(0, 3).join(" | ")}`);
    row("8 x 40 locked increments", a.every((x) => x.code === 0) && readFileSync(join(D, "counter"), "utf8") === "320", { n: readFileSync(join(D, "counter"), "utf8"), errs: errs(a) });
    const D2 = join(tmp, `lock2-${r}`); mkdirSync(D2); writeFileSync(join(D2, "counter"), "0");
    const holder = spawn(process.execPath, [lockWorker, "hold", join(D2, "lock")], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((res) => holder.stdout!.once("data", () => res()));
    holder.kill("SIGKILL"); await new Promise((res) => holder.on("close", res));
    const b = await Promise.all(Array.from({ length: 8 }, () => proc([lockWorker, "count", D2, "40"])));
    row("stale lock reclaimed by 8", b.every((x) => x.code === 0) && readFileSync(join(D2, "counter"), "utf8") === "320", { n: readFileSync(join(D2, "counter"), "utf8"), errs: errs(b), left: readdirSync(D2) });
    writeFileSync(join(D2, "lock"), `${await deadPid()} ${"a".repeat(16)} ${hostname()}`);
    await proc([lockWorker, "claim", join(D2, "lock")]);
    const before = readdirSync(D2), prev = Number(readFileSync(join(D2, "counter"), "utf8"));
    const c = await Promise.all(Array.from({ length: 4 }, () => proc([lockWorker, "count", D2, "5"])));
    row("crashed reclaimer's token", before.length === 3 && c.every((x) => x.code === 0) && readFileSync(join(D2, "counter"), "utf8") === String(prev + 20) && readdirSync(D2).join() === "counter",
      { before, n: readFileSync(join(D2, "counter"), "utf8"), errs: errs(c), left: readdirSync(D2) });
  }
}
console.log(`\nDIAG SUMMARY over ${N} rounds on ${process.platform}: ${JSON.stringify(fails)}`);
