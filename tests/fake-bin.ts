// Stand-ins for external programs (ffmpeg, uv, whisper, say, piper, agent CLIs) that run on every OS. Windows starts only real
// executables by name, so a stand-in is one host compiled once per test process (bun build --compile), linked as <base>[.exe];
// it runs the logic in <base>.mjs beside it inside its own process (no child left behind when it is killed). The logic sees the
// program's own arguments as process.argv.slice(2), its stdin, stdout and exit code, as a script would.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

export const EXE = process.platform === "win32" ? ".exe" : "";

const HOST = `import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
await import(pathToFileURL(join(dirname(process.execPath), basename(process.execPath).replace(/\\.exe$/i, "") + ".mjs")).href);
`;

let host: string | undefined;
function hostExe(): string {
  if (host) return host;
  const d = mkdtempSync(join(tmpdir(), "agentcut-fake-host-"));
  writeFileSync(join(d, "host.ts"), HOST);
  const out = join(d, `host${EXE}`);
  const r = spawnSync(process.execPath, ["build", "--compile", join(d, "host.ts"), "--outfile", out], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`cannot build the stand-in host: ${r.stderr || r.error?.message}`);
  process.once("exit", () => rmSync(d, { recursive: true, force: true }));
  return (host = out);
}

/** The path the stand-in for `base` (a path without extension: <dir>/<program name>) is started by. */
export const fakePath = (base: string) => base + EXE;

/** Make `exe` (from fakePath) a stand-in that runs the JavaScript module `js`; writing again replaces the logic, the executable stays. */
export function writeFake(exe: string, js: string): string {
  mkdirSync(dirname(exe), { recursive: true });
  writeFileSync(join(dirname(exe), `${basename(exe).replace(/\.exe$/i, "")}.mjs`), js); // the name the host looks for
  if (!existsSync(exe)) try { linkSync(hostExe(), exe); } catch { copyFileSync(hostExe(), exe); }
  return exe;
}

/** A stand-in for program `name` in folder `dir` (put `dir` first on PATH to use it). */
export const fakeBin = (dir: string, name: string, js: string) => writeFake(fakePath(join(dir, name)), js);

/** The real `name` on PATH, for a stand-in that hands some calls to it. */
export function realBin(name: string, path = process.env.PATH ?? ""): string {
  for (const d of path.split(delimiter)) {
    const f = join(d, name + EXE);
    if (d && statSync(f, { throwIfNoEntry: false })?.isFile()) return f;
  }
  throw new Error(`${name} is not on PATH`);
}

/** Logic text for a stand-in that hands its call to the real program `real` (stdio and catchable signals passed on) and exits with its status. */
export const passThrough = (real: string) =>
  `{ const c = (await import("node:child_process")).spawn(${JSON.stringify(real)}, process.argv.slice(2), { stdio: "inherit" });
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => c.kill(s));
c.on("exit", (code) => process.exit(code ?? 1)); }`;

/** Put first in a stand-in's logic: `fs`, its arguments `args`, `after(flag)` (the argument after `flag`) and `hold(pidFile)`
 *  (writes its pid there, then waits 60 s: a test that stops it sees that very process end). */
export const ARGS = `import * as fs from "node:fs";
const args = process.argv.slice(2), after = (f) => { const i = args.indexOf(f); return i < 0 ? undefined : args[i + 1]; };
const hold = async (pidFile) => { fs.writeFileSync(pidFile, String(process.pid)); await new Promise((r) => setTimeout(r, 60000)); process.exit(0); };
`;
