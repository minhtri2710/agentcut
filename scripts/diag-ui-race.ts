// diag: tests/ui.ts's concurrency rows ("6 parallel writers at one revision", "6 writers that resend after a conflict"), repeated on this
// commit's own code. Each round: a fresh project, 6 CLI writers at one revision, then the losers resend until applied. Prints every
// non-conflict error a writer met (code, message) and the rounds that lost an edit.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const tmp = mkdtempSync(join(tmpdir(), "diag-ui-race-"));
process.env.AGENTCUT_HOME = join(tmp, "home");
const api = await import("../tests/author-api.ts");
const CLI = [process.execPath, resolve(import.meta.dir, "../src/cli.ts")];
const cliAsync = (args: (string | number)[]) => new Promise<any>((ok) => {
  const { AGENTCUT_AUTHOR: _inherited, ...inherited } = process.env;
  const ch = spawn(CLI[0], [...CLI.slice(1), ...args.map(String)], { env: { ...inherited, AGENTCUT_AUTHOR: "ui-test" } });
  let out = ""; ch.stdout.on("data", (d) => (out += d)); ch.stderr.on("data", () => {});
  ch.on("close", () => { try { ok(JSON.parse(out)); } catch { ok({ ok: false, error: { code: "no_json", message: out.slice(0, 200) } }); } });
});
const N = 6, marker = (i: number) => ["op", "add_marker", `t=${i + 1}`, `label=m${i}`];
let lost = 0, errs = 0;
const rounds = Number(process.argv[2] ?? 20);
for (let round = 1; round <= rounds; round++) {
  const dir = join(tmp, `p${round}`), made = api.create(dir, { preset: "square" }), r0 = made.revision;
  const bad: string[] = [];
  const note = (x: any) => { if (!x.ok && x.error?.code !== "conflict") bad.push(`${x.error?.code}: ${x.error?.message}`); return x; };
  const par = await Promise.all(Array.from({ length: N }, (_, i) => cliAsync(["-p", dir, ...marker(i), "--revision", r0]).then(note)));
  const resend = async (i: number) => { for (;;) { const now = await cliAsync(["-p", dir, "info"]); note(now); const r = note(await cliAsync(["-p", dir, ...marker(i), "--revision", now.revision])); if (r.ok || r.error.code !== "conflict") return r; } };
  const again = await Promise.all(par.flatMap((x, i) => (x.ok ? [] : [resend(i)])));
  const tl = JSON.parse(readFileSync(join(dir, "project.json"), "utf8")), labels = new Set(tl.markers.map((m: any) => m.label));
  const kept = again.every((x) => x.ok) && Array.from({ length: N }, (_, i) => `m${i}`).every((l) => labels.has(l)) && tl.revision === r0 + N;
  if (!kept) lost++;
  errs += bad.length;
  console.log(`round ${round}: ${kept ? "kept" : "LOST"} revision=${tl.revision - r0}/${N}${bad.length ? " errors: " + bad.join(" | ") : ""}`);
}
console.log(`rounds that lost an edit: ${lost}/${rounds}; non-conflict errors: ${errs}`);
