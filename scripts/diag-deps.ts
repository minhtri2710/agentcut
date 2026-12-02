// diag (not for merge): which xmllint and python3 the test rows get on this runner: Bun resolves them by name as tests/export.ts and tests/jobs.ts do
import { spawnSync } from "node:child_process";
const where = process.platform === "win32" ? ["where.exe"] : ["sh", "-c", 'for n in "$@"; do command -v -a "$n" || type -a "$n"; done', "sh"];
for (const name of ["xmllint", "python3"]) {
  const v = spawnSync(name, [name === "xmllint" ? "--version" : "--version"], { encoding: "utf8" });
  const w = spawnSync(where[0], [...where.slice(1), name], { encoding: "utf8" });
  console.log(`DIAG ${name}: status=${v.status} error=${v.error?.message ?? "-"} version=${JSON.stringify(`${v.stdout ?? ""}${v.stderr ?? ""}`.trim().split(/\r?\n/)[0])} where=${JSON.stringify(`${w.stdout ?? ""}`.trim().split(/\r?\n/))}`);
}
