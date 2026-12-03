// Launchers: bun runs of scripts/ac, the .mcp.json command, the segment worker and the compiled binary ignore the bunfig.toml and .env in the working dir.
// A source tree without node_modules makes no registry request. Every bun command in the package.json scripts passes --no-install (checked statically), and the docs script runs from a tree without node_modules and regenerates AGENTS.md as committed. Run: bun tests/launchers.ts
// The launcher rows run for every way AgentCut is started: the source tree's launchers, the Node bundles of a build (what `npm install -g .` installs)
// and the compiled binary; the build and the binary are made once here, from a copy of the tree.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { procTable } from "../scripts/proc-table.ts";
import { ARGS, fakeBin } from "./fake-bin.ts";
import { check, failures, removeTmp } from "./harness.ts";

const root = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "agentcut-launchers-"));
const work = join(tmp, "work"); // the working dir of every launch: a project holding a bunfig.toml and .env
const home = join(tmp, "home"); // default AGENTCUT_HOME of the launches (HOME is set at spawn)
const dotenvHome = join(tmp, "dotenv-home"); // where the working dir's .env would send AGENTCUT_HOME
const dotenvCache = join(tmp, "dotenv-cache"); // where the working dir's .env would send AGENTCUT_CACHE
const marker = join(work, "preload-ran");

// launcher env: HOME at spawn; no AGENTCUT_HOME or AGENTCUT_CACHE (a set variable would win over .env), so both default under HOME
const env = (): Record<string, string> => {
  const e: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, USERPROFILE: home, AGENTCUT_AUTHOR: "launcher-test" }; // USERPROFILE: the home dir on Windows
  delete e.AGENTCUT_HOME; delete e.AGENTCUT_CACHE; delete e.AGENTCUT_PROJECT; delete e.NODE_ENV;
  return e;
};
// the .mcp.json command of a source tree; its paths are relative to the tree root, so resolve them to run from another working dir
const mcpOf = (tree: string) => {
  const m = JSON.parse(readFileSync(join(tree, ".mcp.json"), "utf8")).mcpServers.agentcut as { command: string; args: string[] };
  const abs = (a: string) => {
    const [flag, value] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=") + 1), a.slice(a.indexOf("=") + 1)] : ["", a];
    return !value.startsWith("/") && existsSync(resolve(tree, value)) ? flag + resolve(tree, value) : a;
  };
  return [m.command, ...m.args.map(abs)];
};
// the source CLI launcher of a tree: scripts/ac, an sh script; on Windows, which cannot start it, the command README gives there: the .mcp.json flags with src/cli.ts
const srcCli = (tree: string) => process.platform === "win32" ? mcpOf(tree).map((a) => (a === resolve(tree, "src/mcp.ts") ? resolve(tree, "src/cli.ts") : a)) : [join(tree, "scripts/ac")];
const cli = (cmd: string[], args: string[], cwd: string) => {
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { cwd, env: env(), encoding: "utf8" });
  try { return JSON.parse(r.stdout); } catch { throw new Error(`non-JSON output for ${args.join(" ")}: ${r.stdout.slice(0, 300)} ${r.stderr.slice(-500)}`); }
};
const reset = () => { for (const d of [marker, dotenvHome, dotenvCache, home]) rmSync(d, { recursive: true, force: true }); };
const ignored = (name: string, wrote: string) => {
  check(`${name}: bunfig.toml in the working dir is not loaded`, !existsSync(marker));
  check(`${name}: .env in the working dir is not loaded (feedback went to ${wrote})`, existsSync(join(home, ".agentcut", "feedback")) && !existsSync(dotenvHome));
};

// project and media are made before those files are written
const source = srcCli(root);
cli(source, ["init", work, "--preset", "square"], tmp);
cli(source, ["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "main", type: "color", color: "#204080", duration: 2 }, { op: "add_clip", track: "text", text: "Hi", at: 0, duration: 2 }]), "--revision", "0"], work); // init returns revision 0
writeFileSync(join(work, "pre.ts"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "x");\n`);
writeFileSync(join(work, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
for (const f of [".env", ".env.local"]) writeFileSync(join(work, f), `AGENTCUT_HOME=${dotenvHome}\nAGENTCUT_CACHE=${dotenvCache}\n`);

// the build: dist/ (Node bundles) and the binary, from a copy of the tree whose node_modules is this tree's
const built = join(tmp, "built");
mkdirSync(built);
for (const f of ["src", "scripts", "package.json", "bun.lock", "tsconfig.json"]) cpSync(join(root, f), join(built, f), { recursive: true });
symlinkSync(join(root, "node_modules"), join(built, "node_modules"), "junction");
const build = spawnSync(process.execPath, ["--no-install", "scripts/build.ts", "--compile"], { cwd: built, encoding: "utf8", timeout: 300_000 });
if (build.status !== 0) throw new Error(`bun run build -- --compile failed: ${build.stderr.slice(-800)}`);
const binary = join(built, "bin", process.platform === "win32" ? "agentcut.exe" : "agentcut");
// bin/ holds the binary and, on Windows, Skia's ICU data beside it: the compiled binary cannot carry that file, and without it any text the
// binary draws (a glyph check in apply, a title in a render) aborts it in Skia's text layout
const binFiles = readdirSync(join(built, "bin")).sort();
check(`the build's bin/ holds ${process.platform === "win32" ? "agentcut.exe and the icudtl.dat Skia reads beside it" : "only agentcut"}`,
  JSON.stringify(binFiles) === JSON.stringify(process.platform === "win32" ? ["agentcut.exe", "icudtl.dat"] : ["agentcut"]), binFiles);
/** [pid, command line] of every running process whose command line contains `marker` */
const procsWith = (marker: string): [number, string][] => (process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"], { encoding: "utf8", maxBuffer: 1 << 26 })
  : spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 1 << 26 })).stdout.split(/\r?\n/)
  .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m && m[2].includes(marker)).map((m) => [Number(m[1]), m[2]]);
// POSIX: an encoder that does not end by itself when the CLI dies (it ignores stdin EOF, SIGPIPE, SIGHUP and SIGTERM), so only the reaper's
// SIGKILL stops it; every other ffmpeg call is the real one. Windows keeps the real ffmpeg: there libuv's job object is what stops the children.
const stubborn = join(tmp, "stubborn-bin");
if (process.platform !== "win32") {
  const real = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(stubborn, { recursive: true });
  writeFileSync(join(stubborn, "ffmpeg"), `#!/bin/sh\ncase " $* " in *" pipe:0 "*) trap '' PIPE HUP TERM INT; exec 0</dev/null; while :; do sleep 1; done;; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
}
const until = async (cond: () => boolean, ms: number) => { const t = performance.now(); for (;;) { const ok = cond(); if (ok || performance.now() - t >= ms) return ok; await new Promise((r) => setTimeout(r, 100)); } };
const launchers = [
  { name: "source", cli: source, mcp: mcpOf(root) },
  { name: "node dist", cli: ["node", join(built, "dist", "cli.js")], mcp: ["node", join(built, "dist", "mcp.js")] },
  { name: "binary", cli: [binary], mcp: [binary, "mcp"] },
];
for (const L of launchers) {
  const named = (name: string, cond: unknown, info?: unknown) => check(`[${L.name}] ${name}`, cond, info);
  console.log(`launcher: ${L.cli.join(" ")}`);
  reset();
  const fb = cli(L.cli, ["feedback", "add", "kind=idea", "title=launcher check"], work);
  named("cli runs from the working dir", fb.ok === true, fb);
  ignored(`[${L.name}] cli`, "home");

  console.log("segment worker");
  reset();
  rmSync(join(work, "renders", "w.mp4"), { force: true }); // the working dir is shared: the file is this launcher's only if it was not there before
  const rd = cli(L.cli, ["render", "-o", "renders/w.mp4", "--draft", "--no-sheet", "--quiet", "--workers", "2"], work);
  named("render with 2 workers ran in the working dir", rd.ok !== false && rd.workers === 2 && existsSync(join(work, "renders", "w.mp4")), rd);
  named("segment workers: bunfig.toml in the working dir is not loaded", !existsSync(marker));
  // the workers resolve fonts and write the font cache under AGENTCUT_CACHE: it lands in the default place, not where the .env points
  named("segment workers: .env in the working dir is not loaded (font cache went to the default place)", existsSync(join(home, ".cache", "agentcut", "font-families.json")) && !existsSync(dotenvCache));

  console.log("hard kill mid-render");
  { // the CLI killed outright (SIGKILL; TerminateProcess on Windows) while its workers encode: no worker or ffmpeg of that render runs on
    // (the reaper on POSIX, libuv's job object on Windows; proc.ts), whichever way AgentCut was started
    const P = join(tmp, `kill-${L.name.replace(/\W+/g, "-")}`);
    cli(L.cli, ["init", P, "--preset", "square"], tmp);
    cli(L.cli, ["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "main", type: "color", color: "#204080", duration: 60 }]), "--revision", "0", "-p", P], tmp);
    const ch = spawn(L.cli[0], [...L.cli.slice(1), "render", "-p", P, "-o", "renders/k.mp4", "--no-sheet", "--quiet", "--workers", "2"], { cwd: tmp, env: process.platform === "win32" ? env() : { ...env(), PATH: `${stubborn}${delimiter}${process.env.PATH}` }, stdio: "ignore" });
    const encoding = await until(() => procsWith(P).some(([, c]) => /ffmpeg/i.test(c)), 30_000);
    ch.kill("SIGKILL");
    const gone = await until(() => procsWith(P).length === 0, 5000), left = procsWith(P);
    for (const [pid] of left) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    named("a CLI killed outright mid-render (2 workers) leaves no worker or ffmpeg of that render running", encoding && gone, { encoding, left });
  }

  console.log(`mcp: ${L.mcp.join(" ")}`);
  reset();
  {
    const client = new Client({ name: "agentcut-launchers-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: L.mcp[0], args: L.mcp.slice(1), cwd: work, env: env() }));
    const r: any = await client.callTool({ name: "report_feedback", arguments: { kind: "idea", title: "launcher check" } });
    named("mcp server runs from the working dir", !r.isError, r.content);
    await client.close();
    ignored(`[${L.name}] mcp`, "home");
  }

  // CLI input and flags: a raw run keeps the exit code, which cli() drops
  const run = (args: string[], cwd: string, input?: string) => {
    const r = spawnSync(L.cli[0], [...L.cli.slice(1), ...args], { cwd, env: env(), encoding: "utf8", input, maxBuffer: 1 << 28 });
    let json: any = null; try { json = JSON.parse(r.stdout); } catch { /* checked by the caller */ }
    return { status: r.status, json, out: r.stdout };
  };
  console.log("cli input and flags");
  {
    const io = join(tmp, `io-${L.name.replace(/\W+/g, "-")}`);
    cli(L.cli, ["init", io, "--preset", "square"], tmp);
    const clipIds = () => JSON.parse(readFileSync(join(io, "project.json"), "utf8")).tracks.flatMap((t: any) => t.clips.map((c: any) => c.id));
    // a 3-byte character split across two stdin writes
    const body = Buffer.from(JSON.stringify([{ op: "add_clip", track: "text", id: "big", text: "ệ".repeat(20) + "x".repeat(3000000), at: 0, duration: 1 }]));
    const cut = body.indexOf(Buffer.from("ệ")) + 1;
    const a = await new Promise<{ out: string }>((done) => {
      const p = spawn(L.cli[0], [...L.cli.slice(1), "apply", "-", "-p", io, "--revision", "0"], { cwd: tmp, env: env(), stdio: ["pipe", "pipe", "ignore"] });
      let out = ""; p.stdout!.on("data", (d) => (out += d)); p.on("close", () => done({ out }));
      p.stdin!.write(body.subarray(0, cut));
      setTimeout(() => p.stdin!.end(body.subarray(cut)), 500);
    });
    named("apply - keeps multi-byte text whole across stdin chunks", JSON.parse(a.out || "{}").ok === true && !readFileSync(join(io, "project.json"), "utf8").includes("\uFFFD"), a.out.slice(0, 300));
    const rev = () => run(["info", "-p", io], tmp).json?.revision;
    const r0 = rev();
    const dr = run(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "main", type: "color", color: "#204080", id: "c1", duration: 2 }]), "--dry-run=false", "--revision", String(r0), "-p", io], tmp);
    named("--dry-run=false saves the edit", dr.json?.dry_run === false && rev() > r0, dr.out.slice(0, 300));
    const u = run(["render", "--no-such-flag", "2", "-p", io], tmp);
    named("unknown flag: exit 2, code usage, names the flag", u.status === 2 && u.json?.error?.code === "usage" && u.json.error.message.includes("--no-such-flag"), u.out.slice(0, 300));
    const uc = run(["bogus"], tmp);
    named("unknown command: exit 2", uc.status === 2 && uc.json?.error?.code === "usage", uc.out.slice(0, 300));
    const note = run(["feedback", "add", "kind=idea", "title=flag check"], tmp).json;
    const rs = run(["feedback", "resolve", note.id, "--status", "wontfix"], tmp);
    named("feedback resolve --status wontfix stores the value", rs.json?.status === "wontfix", rs.out.slice(0, 300));
    const md = join(io, "backlog.md"); // this launcher's own folder: an earlier launcher's file cannot pass the check
    const sm = run(["feedback", "summary", "--md", md], tmp);
    named("feedback summary --md FILE writes the file", sm.json?.ok === true && existsSync(md), sm.out.slice(0, 300));
    run(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "text", id: "t1", text: "Hi", at: 0, duration: 1, attach_to: "c1" }]), "--revision", String(rev()), "-p", io], tmp);
    const rm = run(["rm", "c1", "--keep-attached", "--revision", String(rev()), "-p", io], tmp);
    named("rm --keep-attached keeps the attached clip", rm.json?.ok === true && clipIds().includes("t1") && !clipIds().includes("c1"), [rm.out.slice(0, 200), clipIds()]);
    // a result bigger than the pipe buffer, read late: the process must not exit before the pipe is drained
    const slow = await new Promise<{ len: number; ok: boolean }>((done) => {
      const p = spawn(L.cli[0], [...L.cli.slice(1), "info", "--json", "-p", io], { cwd: tmp, env: env(), stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      p.stdout!.on("data", (d: Buffer) => chunks.push(d));
      p.stdout!.pause();
      setTimeout(() => p.stdout!.resume(), 1500);
      p.on("close", () => { const t = Buffer.concat(chunks).toString("utf8"); let ok = false; try { ok = JSON.parse(t).ok === true; } catch { /* cut */ } done({ len: t.length, ok }); });
    });
    named("a result larger than the pipe buffer arrives whole", slow.ok, slow.len);
  }
}

// the binary copied on its own, with nothing beside it. On Windows Skia lays out text with the ICU data in icudtl.dat beside the exe, which the
// binary cannot carry: a copy without it refuses every command (a text clip, and info, which draws nothing) with one JSON error that names the
// file, and saves nothing; mcp keeps stdout for the protocol and names it on stderr. Elsewhere Skia needs no file beside the binary
{
  const lone = join(tmp, "lone"), P = join(tmp, "lone-proj");
  mkdirSync(lone);
  const exe = join(lone, basename(binary));
  copyFileSync(binary, exe);
  cli([binary], ["init", P, "--preset", "square"], tmp);
  const runLone = (args: string[]) => {
    const r = spawnSync(exe, [...args, "-p", P], { cwd: tmp, env: env(), encoding: "utf8", timeout: 30_000 });
    let json: any = null; try { json = JSON.parse(r.stdout); } catch { /* checked below */ }
    return { status: r.status, json, out: r.stdout.slice(0, 300), err: r.stderr.slice(-300) };
  };
  const a = runLone(["apply", "--ops", JSON.stringify([{ op: "add_clip", track: "text", id: "t1", text: "ệ", at: 0, duration: 1 }]), "--revision", "0"]), i = runLone(["info"]);
  // stdin is empty, so a server that starts stops at once
  const m = spawnSync(exe, ["mcp"], { cwd: tmp, env: env(), encoding: "utf8", input: "", timeout: 30_000 });
  const mcp = { status: m.status, out: m.stdout.slice(0, 300), err: m.stderr.slice(-300) };
  const revision = JSON.parse(readFileSync(join(P, "project.json"), "utf8")).revision;
  const refused = (r: typeof a) => r.status === 1 && r.json?.ok === false && r.json.error?.code === "missing_dependency" && /icudtl\.dat/.test(r.json.error.hint ?? "");
  if (process.platform === "win32") check("[binary] alone without icudtl.dat: a text clip and info are both refused with exit 1 and one JSON error (missing_dependency) whose hint names icudtl.dat; mcp exits 1 with stdout empty, naming it on stderr; nothing saved",
    refused(a) && refused(i) && mcp.status === 1 && mcp.out === "" && /icudtl\.dat/.test(mcp.err) && revision === 0, { a, i, mcp, revision });
  else check("[binary] alone, nothing beside it: a text clip is applied, info answers and mcp starts", a.status === 0 && a.json?.ok === true && i.status === 0 && mcp.status === 0 && mcp.out === "" && revision === 1, { a, i, mcp, revision });
}

// a failed ffmpeg spawn: the loudness of a finished render is left unknown, the process does not die on an unhandled 'error' event
{
  console.log("ffmpeg spawn failure");
  const script = join(tmp, "spawn-fail.ts"), empty = join(tmp, "empty-path");
  mkdirSync(empty);
  writeFileSync(script, `import { loudness } from ${JSON.stringify(join(root, "src/analyze.ts"))};\nprocess.env.PATH = ${JSON.stringify(empty)};\nconsole.log(JSON.stringify(await loudness("x.wav")));\n`);
  const r = spawnSync("bun", ["--no-install", "--no-env-file", `--config=${join(root, "scripts/bunfig.empty.toml")}`, script], { cwd: tmp, env: { ...env(), PATH: process.env.PATH }, encoding: "utf8", timeout: 30000 });
  check("loudness with no ffmpeg on PATH resolves with unknown metrics", r.status === 0 && r.stdout.includes('"integrated_lufs":null'), [r.status, r.stdout.slice(0, 200), r.stderr.slice(-300)]);
}

// the test runner: a failing suite does not hide the later ones, the exit code is 1 and the failed suites are named at the end
{
  console.log("test runner");
  const dir = join(tmp, "runner-suites");
  mkdirSync(dir);
  const suite = (name: string, body: string) => { writeFileSync(join(dir, name), body); return join(dir, name); };
  const failA = suite("fail-a.ts", 'console.log("FAIL-A ran"); process.exit(3);\n'), passB = suite("pass-b.ts", 'console.log("PASS-B ran");\n'), failC = suite("fail-c.ts", 'console.log("FAIL-C ran"); process.exit(1);\n');
  const run = (...files: string[]) => spawnSync("bun", ["--no-install", join(root, "scripts/test.ts"), ...files], { cwd: tmp, env: { ...env(), PATH: process.env.PATH }, encoding: "utf8", timeout: 60000 });
  const bad = run(failA, passB, failC), good = run(passB);
  const tail = bad.stderr.slice(bad.stderr.lastIndexOf("suites failed"));
  check("test runner: a failing suite does not stop the later ones; exit 1; the failed suites are named, the passing one is not",
    bad.status === 1 && /FAIL-A ran[\s\S]*PASS-B ran[\s\S]*FAIL-C ran/.test(bad.stdout) && tail.includes("fail-a.ts (exit 3)") && tail.includes("fail-c.ts (exit 1)") && !tail.includes("pass-b.ts"),
    [bad.status, bad.stdout.slice(-200), bad.stderr.slice(-300)]);
  const flags = run(suite("flags.ts", "console.log(`FLAGS ${JSON.stringify(process.execArgv)}`);\n"));
  check("test runner: each suite is started with --no-install", flags.stdout.includes('FLAGS ["--no-install"]'), [flags.status, flags.stdout.slice(-200), flags.stderr.slice(-200)]);
  check("test runner: all suites passing exits 0", good.status === 0 && /all 1 suites passed/.test(good.stdout), [good.status, good.stdout.slice(-200), good.stderr.slice(-200)]);
}

// every bun command in a package.json script is `bun --no-install ...`: --no-install given to `bun run` does not reach the bun processes a script starts
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts as Record<string, string>;
const bareBun = Object.entries(scripts).flatMap(([n, line]) => line.split("&&").map((c) => c.trim().split(/\s+/)).filter((w) => w[0] === "bun" && w[1] !== "--no-install").map((w) => `${n}: ${w.slice(0, 3).join(" ")}`));
const scriptsOk = bareBun.length === 0;
check(`package.json scripts: every bun command passes --no-install${bareBun.length ? ` (missing in: ${[...new Set(bareBun.map((b) => b.split(":")[0]))].join(", ")})` : ""}`, scriptsOk, bareBun);

// the page the server serves is src/ui/page.gen.ts, built from src/ui by `bun run ui`. A stale file (a source or a model enum changed, or the file edited by hand) fails here.
// Bundler output can differ between Bun versions, so the file is the build of one reference version; it is run from another working dir to show the text does not depend on it.
{
  console.log("page bundle");
  const { PINNED_BUN } = await import("../scripts/build-ui.ts");
  const r = spawnSync("bun", ["--no-install", "--no-env-file", `--config=${join(root, "scripts/bunfig.empty.toml")}`, join(root, "scripts/build-ui.ts"), "--check"], { cwd: tmp, env: { ...env(), PATH: process.env.PATH }, encoding: "utf8", timeout: 120000 });
  check(`src/ui/page.gen.ts is what a fresh bun run ui builds (reference build: Bun ${PINNED_BUN}; this run: Bun ${Bun.version})`, r.status === 0, [r.status, r.stderr.slice(-400)]);
}

// a source tree without node_modules, and a registry on 127.0.0.1 that records every request: no launch may ask it for a package
{
  console.log("no registry request");
  const copy = join(tmp, "tree");
  mkdirSync(copy);
  for (const f of ["src", "scripts", "package.json", "bun.lock", "tsconfig.json", ".mcp.json"]) cpSync(join(root, f), join(copy, f), { recursive: true });
  const hits: string[] = [];
  const registry = createServer((q, s) => { hits.push(q.url ?? ""); s.statusCode = 404; s.end("{}"); });
  await new Promise<void>((r) => registry.listen(0, "127.0.0.1", r));
  const bare = join(tmp, "bare"); // working dir whose .npmrc names the registry
  mkdirSync(bare);
  writeFileSync(join(bare, ".npmrc"), `registry=http://127.0.0.1:${(registry.address() as any).port}/\n`);
  const e: Record<string, string> = { ...env(), BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache"), NO_PROXY: "127.0.0.1,localhost", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9" };
  delete e.BUN_INSTALL; delete e.XDG_CACHE_HOME;
  const launch = (cmd: string[], cwd = bare) => new Promise<void>((done) => {
    const p = spawn(cmd[0], cmd.slice(1), { cwd, env: e, stdio: "ignore" });
    const poll = setInterval(() => { if (hits.length) p.kill(); }, 50);
    const limit = setTimeout(() => p.kill(), 30000);
    p.on("exit", () => { clearInterval(poll); clearTimeout(limit); done(); });
  });
  for (const [name, cmd] of [["source CLI launcher", [...srcCli(copy), "fonts"]], [".mcp.json command", mcpOf(copy)]] as const) {
    hits.length = 0;
    await launch([...cmd]);
    check(`${name}: no registry request (${hits.join(" ") || "none"})`, hits.length === 0, hits);
  }
  // pins that the docs script runs from a tree without node_modules and that AGENTS.md is in sync with GUIDE. The registry assertion is a tripwire: src/docs.ts imports no package today, so it discriminates only if that changes; the --no-install pin is the static check above
  if (!scriptsOk) console.log("docs script: skipped (a package.json script lacks --no-install, so the run could install)");
  else {
    writeFileSync(join(copy, ".npmrc"), readFileSync(join(bare, ".npmrc")));
    writeFileSync(join(copy, "AGENTS.md"), "placeholder\n"); // the script must replace it
    hits.length = 0;
    await launch(["bun", "--no-install", "run", "docs"], copy);
    check(`docs script from a tree without node_modules: no registry request (tripwire) (${hits.join(" ") || "none"})`, hits.length === 0, hits);
    check("docs script from a tree without node_modules: AGENTS.md is in sync with GUIDE", readFileSync(join(copy, "AGENTS.md"), "utf8") === readFileSync(join(root, "AGENTS.md"), "utf8"));
  }
  registry.close();
}

console.log("test runner deadline");
// running: signal 0 reaches it and, on POSIX, it is not a zombie (a killed process its parent has not reaped yet)
const alive = (pid: number) => { try { process.kill(pid, 0); } catch { return false; }
  return process.platform === "win32" || !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z"); };
{ // a suite that hangs is cut at its deadline: it fails by name with the deadline, it and every process under it are killed, and the next suite still runs
  const d = join(tmp, "runner"), pids = join(d, "pids"), hang = join(d, "hang.ts"), ok = join(d, "ok.ts");
  mkdirSync(d, { recursive: true });
  writeFileSync(hang, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid);
setInterval(() => {}, 1000);
`);
  writeFileSync(ok, `console.log("ok suite ran");\n`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang, ok], { encoding: "utf8", timeout: 30_000 });
  const secs = (performance.now() - t0) / 1000;
  const listed = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  let left = listed.filter(alive);
  for (let i = 0; i < 60 && left.length; i++) { await new Promise((res) => setTimeout(res, 50)); left = listed.filter(alive); }
  for (const p of left) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite fails at its deadline, named with the deadline; it and its child are killed; the next suite still runs",
    r.status === 1 && secs < 20 && listed.length === 2 && !left.length && r.stderr.includes(hang) && r.stderr.includes("timed out after 2s") && r.stdout.includes("ok suite ran"),
    { status: r.status, signal: r.signal, secs, listed, left, err: r.stderr.slice(-400), out: r.stdout.slice(-200) });
  // a kill that is refused (not a process already gone) is reported by pid, not counted as done: a preload makes every SIGKILL after the suite's own one fail with EPERM
  // refuser(k): a preload under which every SIGKILL from the k-th one on (0: the first) throws EPERM
  const refuser = (k: number) => { const f = join(d, `refuse-${k}.ts`); writeFileSync(f, `const kill = process.kill.bind(process); let n = 0;
process.kill = ((pid: number, sig?: string | number) => { if (sig === "SIGKILL" && n++ >= ${k}) throw Object.assign(new Error("refused"), { code: "EPERM" }); return kill(pid, sig); }) as typeof process.kill;
`); return f; };
  const refuse = refuser(1);
  rmSync(pids, { force: true });
  const rr = spawnSync(process.execPath, ["--no-install", "--preload", refuse, resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 30_000 });
  const two = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  let suiteUp = two.length === 2 && alive(two[0]);
  for (let i = 0; i < 60 && suiteUp; i++) { await new Promise((res) => setTimeout(res, 50)); suiteUp = alive(two[0]); }
  const childUp = two.length === 2 && alive(two[1]);
  for (const p of two) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite whose child refuses the kill: the suite is killed, and the failure names the child that could not be killed instead of claiming it was",
    rr.status === 1 && two.length === 2 && !suiteUp && childUp && rr.stderr.includes(`could not be killed: ${two[1]} (EPERM)`) && !rr.stderr.includes("child processes were killed"),
    { status: rr.status, two, suiteUp, childUp, err: rr.stderr.slice(-400) });
  // the suite itself refuses the kill: it stays up and never closes, so the runner must not wait for it; it fails by pid and the next suite runs.
  // Output goes to files: a pipe would stay open as long as the refusing suite, which holds it
  // the next suite reports whether the refused one is still up while it runs (on Windows it may go when the runner exits)
  rmSync(pids, { force: true });
  const next = join(d, "next.ts");
  writeFileSync(next, `const pid = Number(require("node:fs").readFileSync(${JSON.stringify(pids)}, "utf8").split(" ")[0]);
const { spawnSync } = require("node:child_process"), alive = ${alive.toString()};
console.log("refused suite up: " + alive(pid));
`);
  const so = join(d, "stuck.out"), se = join(d, "stuck.err"), [fo, fe] = [openSync(so, "w"), openSync(se, "w")], t1 = performance.now();
  const rs = spawnSync(process.execPath, ["--no-install", "--preload", refuser(0), resolve(root, "scripts/test.ts"), "--timeout", "2", hang, next], { stdio: ["ignore", fo, fe], timeout: 30_000 });
  const secs1 = (performance.now() - t1) / 1000;
  closeSync(fo); closeSync(fe);
  const sOut = readFileSync(so, "utf8"), sErr = readFileSync(se, "utf8");
  const stuck = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
  for (const p of stuck) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite that refuses its own kill: the runner fails it at the deadline naming its pid, and the next suite runs while it is still up",
    rs.status === 1 && secs1 < 20 && stuck.length === 2 && sErr.includes(`could not be killed: ${stuck[0]} (EPERM)`) && sOut.includes("refused suite up: true"),
    { status: rs.status, signal: rs.signal, secs1, stuck, err: sErr.slice(-400), out: sOut.slice(-200) });
  // --timeout with no value, or a deadline a timer cannot hold (past 2^31-1 ms, which would fire at once), is a usage error and runs nothing
  const usage = [[ok, "--timeout"], ["--timeout", "1e10", ok], ["--timeout", "Infinity", ok], ["--timeout=", ok], ["--timeout=1e10", ok]].map((a) => spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), ...a], { encoding: "utf8", timeout: 30_000 }));
  check("--timeout with no value (--timeout, --timeout=), or past the timer limit (1e10 s, Infinity), is a usage error: exit 2 and no suite runs",
    usage.every((u) => u.status === 2 && !u.stdout.includes("ok suite ran") && u.stderr.includes("--timeout takes")), usage.map((u) => ({ status: u.status, out: u.stdout.slice(-120), err: u.stderr.slice(-160) })));
  // --timeout=N is the deadline, not a suite path
  const eq = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout=30", ok], { encoding: "utf8", timeout: 30_000 });
  check("--timeout=30 sets the deadline: the one suite given runs and passes", eq.status === 0 && eq.stdout.includes("ok suite ran") && /all 1 suites passed/.test(eq.stdout), { status: eq.status, out: eq.stdout.slice(-200), err: eq.stderr.slice(-200) });
  // On Windows a process that started before the suite but names the suite's pid as its parent is not the suite's child: ParentProcessId keeps an
  // exited parent's pid, which a later process may get (diag #87). A stand-in for the process table lists such a decoy, and the suite's real child,
  // under the suite, with their start times. POSIX re-parents an orphan and the table has no start times, so there every process listed under the
  // suite is its child and is killed, the decoy too.
  const win = process.platform === "win32", bin = join(d, "table-bin"), decoyF = join(d, "decoy"), modeF = join(d, "table-mode");
  fakeBin(bin, win ? "powershell" : "ps", `${ARGS}const [suite, child] = fs.readFileSync(${JSON.stringify(pids)}, "utf8").split(" ").map(Number), decoy = Number(fs.readFileSync(${JSON.stringify(decoyF)}, "utf8"));
const undated = fs.readFileSync(${JSON.stringify(modeF)}, "utf8") === "undated", now = Date.now();
console.log([[suite, 1, now - 10000], [child, suite, undated ? NaN : now], [decoy, suite, now - 3600000]].map(([p, pp, t]) => p + " " + pp + (${win} ? " " + t : "")).join("\\n") + (${win} ? "\\nend" : ""));`);
  const runDecoy = async (mode: "dated" | "undated") => {
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(decoyF, String(decoy.pid)); writeFileSync(modeF, mode);
    rmSync(pids, { force: true });
    const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
    const sc = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
    let up = sc.filter(alive);
    for (let i = 0; i < 60 && up.length > (mode === "undated" ? 1 : 0); i++) { await new Promise((res) => setTimeout(res, 50)); up = sc.filter(alive); }
    const decoyUp = alive(decoy.pid!);
    for (const p of [...sc, decoy.pid!]) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
    return { status: r.status, sc, up, decoyUp, err: r.stderr.slice(-400) };
  };
  const dated = await runDecoy("dated");
  check(win ? "a hung suite is killed with its real child, but not a process that started before it and names its pid as parent (a reused pid)"
    : "a hung suite is killed with every process listed under it (POSIX re-parents an orphan, so the decoy is a child there)",
    dated.status === 1 && dated.sc.length === 2 && !dated.up.length && dated.decoyUp === win && dated.err.includes("timed out after 2s") && dated.err.includes("it and its child processes were killed"), dated);
  if (win) { // only Windows reads start times: a process whose start cannot be read is not killed, and the failure names it
    const und = await runDecoy("undated");
    check("a process listed under a hung suite whose start cannot be read is left alone, and the failure names it as left running",
      und.status === 1 && und.up.length === 1 && und.up[0] === und.sc[1] && und.decoyUp && und.err.includes(`could not be dated, so were left running: ${und.sc[1]}`), und);
  }
  // a suite that ends by itself while the deadline's table lookup still runs: the runner reports only once that kill is done (as the last suite,
  // it must not exit before). The stand-in table answers 1.5 s late, after the suite has exited, and writes `looked` when done. On POSIX a row for
  // the suite's pid whose parent is the runner is the suite as ps read it, so its listed child is its child: that child is killed. A row for that pid
  // under another parent is another process that took the pid: nothing under it is touched, however old it looks (a wall clock stepped back makes a
  // new process look old). On Windows the exited suite's child is not dated against it, so it is left running and named
  const lateRun = async (other: boolean) => {
    const lateBin = join(d, "late-bin"), looked = join(d, "looked"), late = join(d, "late.ts");
    fakeBin(lateBin, win ? "powershell" : "ps", `${ARGS}await new Promise((r) => setTimeout(r, 1500));
const [suite, child, runner] = fs.readFileSync(${JSON.stringify(pids)}, "utf8").split(" ").map(Number), now = Date.now();
const other = fs.existsSync(${JSON.stringify(join(d, "other"))});
console.log([[suite, other ? 1 : runner, now - 10000], [child, suite, now]].map(([p, pp, t]) => p + " " + pp + (${win} ? " " + t : "")).join("\\n") + (${win} ? "\\nend" : ""));
fs.writeFileSync(${JSON.stringify(looked)}, "");
${win ? "setInterval(() => {}, 1000);" : ""}`);
    writeFileSync(late, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid + " " + process.ppid);
setTimeout(() => process.exit(0), 2500);
`);
    rmSync(pids, { force: true }); rmSync(looked, { force: true });
    if (other) writeFileSync(join(d, "other"), ""); else rmSync(join(d, "other"), { force: true });
    const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", late], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${lateBin}${delimiter}${process.env.PATH}` } });
    const doneFirst = existsSync(looked), sc = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number).slice(0, 2) : [];
    let childUp = sc.length === 2 && alive(sc[1]);
    for (let i = 0; i < 60 && childUp && !other && !win; i++) { await new Promise((res) => setTimeout(res, 50)); childUp = alive(sc[1]); }
    for (const p of sc) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
    return { status: r.status, doneFirst, sc, childUp, err: r.stderr.slice(-400) };
  };
  {
    const l = await lateRun(false);
    check(win ? "a suite that ends by itself during the deadline's table lookup: the runner reports once the lookup is done, says it ended by itself, and leaves its undated child running, named"
      : "a suite that ends by itself during the deadline's table lookup: the runner reports once the lookup is done, says it ended by itself, and kills the child the table listed under it",
      l.status === 1 && l.doneFirst && l.sc.length === 2 && l.err.includes("timed out after 2s") && l.err.includes("ended by itself")
        && (win ? l.childUp && l.err.includes(`could not be dated, so were left running: ${l.sc[1]}`) : !l.childUp && l.err.includes("listed under it were killed")), l);
  }
  if (!win) {
    const l = await lateRun(true);
    check("a suite that ends by itself during the lookup, its pid listed under another parent (another process took it) that looks older than the deadline: nothing under that pid is killed, and no kill is claimed",
      l.status === 1 && l.doneFirst && l.sc.length === 2 && l.childUp && l.err.includes("ended by itself") && !l.err.includes("were killed"), l);
  }
  // the real lookup (ps, or PowerShell on Windows): it lists this process under its parent, and on Windows with its start time; a start of 0 or 1970
  // for every process would pass the stand-in rows yet drop the reused-pid guard. The 10 s bound leaves room for a loaded or scanning runner
  const table = await procTable(), self = table?.rows.find(([p]) => p === process.pid), began = performance.timeOrigin;
  check(win ? "the runner's process table lists this process under its parent, with its real start time" : "the runner's process table lists this process under its parent",
    !!self && self[1] === process.ppid && (!win || (self[2] > began - 10_000 && self[2] <= Date.now())), { self, began, ppid: process.ppid });
  if (win) { // Windows reuses a pid once no handle to its process is left: the lookup holds one to every process it listed until release(), so a pid
    // it listed cannot name another process before the runner's kills. Its PowerShell (a child of this process) is still listed by a second lookup,
    // which adds its own; once released, that second one is gone from a third
    const mine = (t?: { rows: number[][] }) => t?.rows.filter(([, pp]) => pp === process.pid).map(([p]) => p) ?? [];
    const during = await procTable(), first = mine(table), second = mine(during).filter((p) => !first.includes(p));
    during?.release(); table?.release();
    let after = await procTable();
    for (let i = 0; i < 10 && mine(after).some((p) => second.includes(p)); i++) { after?.release(); await new Promise((res) => setTimeout(res, 50)); after = await procTable(); }
    after?.release();
    check("the Windows process table holds every process it listed until released: its lookup stays up while the table is used and ends on release",
      first.length > 0 && first.every((p) => mine(during).includes(p)) && second.length === 1 && !mine(after).some((p) => second.includes(p)), { first, during: mine(during), after: mine(after) });
  } else table?.release();
}
if (process.platform !== "win32") { // the process table cannot be read (a ps that never returns): the deadline still kills the suite, after the lookup's 20 s bound. POSIX only: Windows reads it with PowerShell
  const d = join(tmp, "runner-ps"), bin = join(d, "bin"), pids = join(d, "pids"), hang = join(d, "hang.ts");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\nexec sleep 3600\n", { mode: 0o755 });
  writeFileSync(hang, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pids)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--no-install", resolve(root, "scripts/test.ts"), "--timeout", "2", hang], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  const secs = (performance.now() - t0) / 1000, pid = existsSync(pids) ? Number(readFileSync(pids, "utf8")) : 0;
  let up = pid > 0 && alive(pid);
  for (let i = 0; i < 60 && up; i++) { await new Promise((res) => setTimeout(res, 50)); up = alive(pid); }
  if (up) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  check("a hung suite whose process table cannot be read (ps hangs) still fails at its deadline and is killed, within the lookup's bound, and says its child processes were not listed",
    r.status === 1 && secs < 40 && pid > 0 && !up && r.stderr.includes("timed out after 2s") && r.stderr.includes("could not be listed"), { status: r.status, signal: r.signal, secs, pid, up, err: r.stderr.slice(-400) });
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"}  (${tmp})`);
if (!failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
